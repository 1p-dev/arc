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
      expect.arrayContaining([
        expect.objectContaining({ code: "impossible_predicate_value", ruleId: "compile" }),
      ]),
    );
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
      expect.arrayContaining([
        expect.objectContaining({ code: "impossible_predicate_value", ruleId: "compile" }),
      ]),
    );
    expect(
      ((error?.details as { diagnostics?: RoutingDiagnostic[] })?.diagnostics ?? []).length,
    ).toBeGreaterThan(0);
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
