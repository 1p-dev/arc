/**
 * Plugin-migration chunk 22 series 3: real coverage for `onboarding_complete`
 * before it moves (it arrived with none). The tool's whole point is atomicity:
 * marker written, bootstrap docs removed and identity applied as one step,
 * with a LIFO rollback that leaves NOTHING half-applied on any failure. The
 * pins cover the success shape, the exact identity fields handed to the
 * site-admin writer, the rollback (docs restored byte for byte, a marker that
 * did not exist before is unlinked again) and the state-merge rules.
 *
 * The identity writer is doubled at its gateway owner
 * (`agents/tools/site-admin.ts`), so the same double bites after the move.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const siteAdmin = vi.hoisted(() => ({
  calls: [] as Array<[string, Record<string, unknown>]>,
  fail: null as string | null,
  changed: [] as string[],
}));

vi.mock("../../easyclaw/src/agents/tools/site-admin.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../easyclaw/src/agents/tools/site-admin.js")>()),
  updateAgentFieldsSafely: async (agentId: string, updates: Record<string, unknown>) => {
    siteAdmin.calls.push([agentId, structuredClone(updates)]);
    if (siteAdmin.fail) throw new Error(siteAdmin.fail);
    return { changed: siteAdmin.changed };
  },
}));

import { createOnboardingCompleteTool } from "../../easyclaw/src/agents/tools/onboarding-complete.js";

let ws: string;

function payload(result: { content: Array<{ type: string; text: string }> }): any {
  return JSON.parse(result.content[0]!.text);
}

const stateFile = () => path.join(ws, ".openclaw", "workspace-state.json");

beforeEach(() => {
  ws = fs.mkdtempSync(path.join(os.tmpdir(), "lane22-onboard-"));
  siteAdmin.calls = [];
  siteAdmin.fail = null;
  siteAdmin.changed = [];
});

afterEach(() => {
  fs.rmSync(ws, { recursive: true, force: true });
});

describe("onboarding_complete", () => {
  it("keeps its surface and refuses without an agent id", async () => {
    const t = createOnboardingCompleteTool("", undefined, ws);
    expect(t.name).toBe("onboarding_complete");
    expect(Object.keys(t.parameters.properties)).toEqual(["name", "emoji"]);
    expect(payload(await t.execute("t", {}))).toEqual({ ok: false, reason: "no_agent_id" });
  });

  it("records completion, removes both docs, returns the session tail, and preserves prior state fields", async () => {
    fs.mkdirSync(path.dirname(stateFile()), { recursive: true });
    fs.writeFileSync(stateFile(), JSON.stringify({ version: 1, seededAt: "2026-01-01" }));
    fs.writeFileSync(path.join(ws, "BOOTSTRAP.md"), "# follow me");
    fs.writeFileSync(path.join(ws, "ONBOARDING.md"), "# or me");

    const t = createOnboardingCompleteTool("jailbot", "agent:jailbot:webchat:abc-123", ws);
    const out = payload(await t.execute("t", {}));
    expect(out).toMatchObject({
      ok: true,
      agentId: "jailbot",
      sessionKey: "agent:jailbot:webchat:abc-123",
      sessionId: "abc-123",
      deleted: ["BOOTSTRAP.md", "ONBOARDING.md"],
      identityChanged: [],
    });
    expect(fs.existsSync(path.join(ws, "BOOTSTRAP.md"))).toBe(false);
    expect(fs.existsSync(path.join(ws, "ONBOARDING.md"))).toBe(false);
    const written = JSON.parse(fs.readFileSync(stateFile(), "utf-8"));
    expect(written.seededAt).toBe("2026-01-01");
    expect(written.version).toBe(1);
    expect(typeof written.setupCompletedAt).toBe("string");
    // No identity params -> the config writer is never touched.
    expect(siteAdmin.calls).toEqual([]);
  });

  it("hands the identity writer exactly the name/emoji field set", async () => {
    siteAdmin.changed = ["name", "identity.name", "identity.emoji"];
    const t = createOnboardingCompleteTool("main", "agent:main:aa:k", ws);
    const out = payload(await t.execute("t", { name: "  Maple  ", emoji: "🍁" }));
    expect(out.ok).toBe(true);
    expect(out.identityChanged).toEqual(["name", "identity.name", "identity.emoji"]);
    expect(siteAdmin.calls).toEqual([
      ["main", { name: "Maple", "identity.name": "Maple", "identity.emoji": "🍁" }],
    ]);
  });

  it("rolls everything back when the identity write fails: docs byte-identical, fresh marker unlinked", async () => {
    fs.writeFileSync(path.join(ws, "BOOTSTRAP.md"), "# original bytes\n");
    siteAdmin.fail = "config write refused";

    const t = createOnboardingCompleteTool("main", "agent:main:aa:k", ws);
    const out = payload(await t.execute("t", { name: "Maple" }));
    expect(out.ok).toBe(false);
    expect(out.reason).toContain("finalize_failed");
    expect(out.reason).toContain("config write refused");
    // The doc is back with its exact bytes, and the marker this call created is gone.
    expect(fs.readFileSync(path.join(ws, "BOOTSTRAP.md"), "utf-8")).toBe("# original bytes\n");
    expect(fs.existsSync(stateFile())).toBe(false);
  });

  it("restores a pre-existing marker's exact bytes on rollback", async () => {
    fs.mkdirSync(path.dirname(stateFile()), { recursive: true });
    const prior = `${JSON.stringify({ version: 1, custom: "keep-me" }, null, 2)}\n`;
    fs.writeFileSync(stateFile(), prior);
    siteAdmin.fail = "nope";

    const t = createOnboardingCompleteTool("main", "agent:main:aa:k", ws);
    expect(payload(await t.execute("t", { emoji: "x" })).ok).toBe(false);
    expect(fs.readFileSync(stateFile(), "utf-8")).toBe(prior);
  });

  it("an unparseable prior marker starts fresh instead of failing", async () => {
    fs.mkdirSync(path.dirname(stateFile()), { recursive: true });
    fs.writeFileSync(stateFile(), "{broken");
    const t = createOnboardingCompleteTool("main", undefined, ws);
    const out = payload(await t.execute("t", {}));
    expect(out).toMatchObject({ ok: true, sessionKey: null, sessionId: null, deleted: [] });
    const written = JSON.parse(fs.readFileSync(stateFile(), "utf-8"));
    expect(written.version).toBe(1);
    expect(typeof written.setupCompletedAt).toBe("string");
  });
});
