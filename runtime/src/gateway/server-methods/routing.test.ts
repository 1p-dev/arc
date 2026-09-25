import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeRoutingStore,
  readRoutingTable,
  setRoutingDbPathForTests,
  writeRoutingTable,
} from "../../agents/routing/store.js";
import type { ModelRoutingConfig, RoutingDiagnostic } from "../../config/types.model-routing.js";
import { ErrorCodes } from "../protocol/index.js";
import { routingHandlers } from "./routing.js";

type RespondError = { code?: string; message?: string; details?: unknown };
type RespondCall = [boolean, unknown?, RespondError?];

function call(method: "routing.get" | "routing.set", params: Record<string, unknown>) {
  const respond = vi.fn();
  const handler = routingHandlers[method];
  return {
    respond,
    run: async () =>
      await handler({
        params,
        respond: respond as never,
        context: {} as never,
        client: null,
        req: { type: "req", id: "req-1", method },
        isWebchatConnect: () => false,
      }),
  };
}

function response(respond: ReturnType<typeof vi.fn>): RespondCall {
  return respond.mock.calls[0] as RespondCall;
}

describe("routing.get/set diagnostics", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "routing-rpc-"));
    setRoutingDbPathForTests(path.join(root, "routing.db"));
  });

  afterEach(() => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("returns diagnostics for an existing table", async () => {
    writeRoutingTable({
      rules: [
        {
          id: "compile",
          when: [{ provider: "task", value: "coding" }],
          use: { role: "coding" },
        },
      ],
    });

    const request = call("routing.get", {});
    await request.run();

    expect(response(request.respond)[0]).toBe(true);
    const payload = response(request.respond)[1] as { diagnostics?: RoutingDiagnostic[] };
    expect(payload.diagnostics).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "impossible_predicate_value", ruleId: "compile" })]),
    );
  });

  it("lists the default rules, with the operator rule that covers one", async () => {
    writeRoutingTable({
      rules: [{ id: "fold-pick", when: [{ provider: "surface", value: "fold" }], use: { models: ["a/b"] } }],
    });

    const request = call("routing.get", {});
    await request.run();

    const payload = response(request.respond)[1] as {
      defaultRules?: Array<{ id: string; need: string; overriddenBy?: string }>;
    };
    expect(payload.defaultRules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "surface:fold", need: "cheap", overriddenBy: "fold-pick" }),
        expect.objectContaining({ id: "scope:search-ranking", need: "fast" }),
      ]),
    );
    expect(payload.defaultRules?.find((rule) => rule.id === "scope:search-ranking")?.overriddenBy).toBeUndefined();
  });

  it("rejects definite semantic errors without mutating the stored table", async () => {
    const existing: ModelRoutingConfig = { default: { role: "agentic" } };
    writeRoutingTable(existing);
    const before = readRoutingTable();
    const proposed: ModelRoutingConfig = {
      rules: [
        {
          id: "compile",
          when: [{ provider: "task", value: "coding" }],
          use: { role: "coding" },
        },
      ],
      default: { role: "agentic" },
    };

    const request = call("routing.set", { table: proposed });
    await request.run();

    const [ok, payload, error] = response(request.respond);
    expect(ok).toBe(false);
    expect(error?.code).toBe(ErrorCodes.INVALID_REQUEST);
    expect((payload as { diagnostics?: RoutingDiagnostic[] }).diagnostics).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "impossible_predicate_value", ruleId: "compile" })]),
    );
    expect(((error?.details as { diagnostics?: RoutingDiagnostic[] })?.diagnostics ?? []).length).toBeGreaterThan(0);
    expect(readRoutingTable()).toEqual(before);
  });

  it("surfaces an unknown top-level rule role from routing.set", async () => {
    writeRoutingTable({ default: { role: "agentic" } });
    const before = readRoutingTable();
    const proposed: ModelRoutingConfig = {
      rules: [
        {
          id: "misspelt-role",
          role: "codng",
          when: [{ provider: "scope", value: "coding" }],
          use: { role: "coding" },
        },
      ],
    };

    const request = call("routing.set", { table: proposed });
    await request.run();

    const [ok, payload, error] = response(request.respond);
    expect(ok).toBe(false);
    expect(error?.code).toBe(ErrorCodes.INVALID_REQUEST);
    expect((payload as { diagnostics?: RoutingDiagnostic[] }).diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          severity: "error",
          code: "unknown_role",
          ruleId: "misspelt-role",
          ruleIndex: 0,
          message: expect.stringContaining('"codng"'),
        }),
      ]),
    );
    expect(readRoutingTable()).toEqual(before);
  });

  // Regression: an absolute write gate froze any table that already violated a
  // newly added check. `unknown_role` shipped in 1b08b28f3 and locked a live
  // table whose rules carried condition values ("voice"/"titles"/"jobs") in
  // `role` -- neither the offending rules nor the unrelated default chain could
  // be written again. The gate must refuse only what a write INTRODUCES.
  describe("non-regressive write gate", () => {
    // Seeded through the store, not the RPC -- exactly how such a table comes
    // to exist once a new error-severity diagnostic is introduced.
    const seedAlreadyInvalid = () =>
      writeRoutingTable({
        default: { models: ["anthropic/claude-opus-5"] },
        rules: [
          {
            id: "voice-grok",
            role: "voice",
            when: [{ provider: "surface", value: "voice" }],
            use: { models: ["xai/grok-4.3"] },
          },
          {
            id: "chat-titles",
            role: "titles",
            when: [{ provider: "scope", value: "auto-title" }],
            use: { models: ["anthropic/claude-haiku-4-5-20251001"] },
          },
          {
            id: "smart-jobs",
            role: "jobs",
            when: [{ provider: "task", value: "job" }],
            use: { models: ["anthropic/claude-opus-4-8"] },
          },
        ],
      });

    it("allows repairing one offending rule while the others stay invalid", async () => {
      seedAlreadyInvalid();
      const proposed = readRoutingTable();
      delete proposed.rules?.[1].role;

      const request = call("routing.set", { table: proposed });
      await request.run();

      expect(response(request.respond)[0]).toBe(true);
      const stored = readRoutingTable();
      expect(stored.rules?.[1].role).toBeUndefined();
      // The untouched rules keep their bad roles -- and keep reporting them.
      expect(stored.rules?.[0].role).toBe("voice");
      const payload = response(request.respond)[1] as { diagnostics?: RoutingDiagnostic[] };
      expect(payload.diagnostics).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: "unknown_role", ruleId: "voice-grok" })]),
      );
    });

    it("allows an unrelated edit to a table that is already invalid", async () => {
      seedAlreadyInvalid();
      const proposed = readRoutingTable();
      proposed.default = { models: ["openai-codex/gpt-5.6-terra", "xai/grok-4.5"] };

      const request = call("routing.set", { table: proposed });
      await request.run();

      expect(response(request.respond)[0]).toBe(true);
      expect(readRoutingTable().default).toEqual({
        models: ["openai-codex/gpt-5.6-terra", "xai/grok-4.5"],
      });
    });

    it("still refuses an error the write introduces", async () => {
      seedAlreadyInvalid();
      const before = readRoutingTable();
      const proposed = readRoutingTable();
      proposed.rules?.push({
        id: "new-broken",
        role: "titel",
        when: [{ provider: "scope", value: "coding" }],
        use: { models: ["anthropic/claude-opus-5"] },
      });

      const request = call("routing.set", { table: proposed });
      await request.run();

      const [ok, payload, error] = response(request.respond);
      expect(ok).toBe(false);
      expect(error?.code).toBe(ErrorCodes.INVALID_REQUEST);
      // Only the NEW error is charged against the write; the three
      // pre-existing ones are reported but do not block.
      const introduced = (payload as { introduced?: RoutingDiagnostic[] }).introduced ?? [];
      expect(introduced).toHaveLength(1);
      expect(introduced[0]).toMatchObject({ code: "unknown_role", ruleId: "new-broken" });
      expect(readRoutingTable()).toEqual(before);
    });

    it("names the valid roles instead of an action the caller cannot reach", async () => {
      seedAlreadyInvalid();

      const request = call("routing.get", {});
      await request.run();

      const payload = response(request.respond)[1] as {
        diagnostics?: RoutingDiagnostic[];
        roles?: string[];
      };
      expect(payload.roles).toContain("reasoning");
      const unknownRole = payload.diagnostics?.find((d) => d.code === "unknown_role");
      expect(unknownRole?.message).toContain("Valid roles:");
      expect(unknownRole?.message).not.toContain("routing.providers");
    });
  });

  it("persists valid first-match overlap and returns its warning", async () => {
    const proposed: ModelRoutingConfig = {
      rules: [
        {
          id: "all-jobs",
          when: [{ provider: "task", value: "job" }],
          use: { role: "agentic" },
        },
        {
          id: "flowdown-compile",
          when: [
            { provider: "agent", value: "flowdown-compiler" },
            { provider: "task", value: "job" },
            { provider: "scope", value: "coding" },
          ],
          use: { role: "coding" },
        },
      ],
    };

    const request = call("routing.set", { table: proposed });
    await request.run();

    const [ok, payload] = response(request.respond);
    expect(ok).toBe(true);
    expect((payload as { diagnostics?: RoutingDiagnostic[] }).diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          severity: "warning",
          code: "shadowed_rule",
          ruleId: "flowdown-compile",
          relatedRuleId: "all-jobs",
        }),
      ]),
    );
    expect(readRoutingTable().rules).toMatchObject(proposed.rules ?? []);
  });
});
