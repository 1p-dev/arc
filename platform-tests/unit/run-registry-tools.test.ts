/**
 * Plugin-migration chunk 22 series 3: characterisation of the two run-registry
 * tools before they move (`oc_active_runs`, `oc_subagent_runs`). Both are
 * read-only views over small state-dir JSON files; the pins cover the parse
 * tolerance (a malformed or missing file answers empty, never throws), the
 * filters, the ordering, the age arithmetic and the diagnosis fields the
 * descriptions promise (distinct-instance note, likelyStuck).
 *
 * The state dir is doubled at the canon resolver the seam re-exports
 * (`statePath = playerOneStatePath`), so the same double bites after the move.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ stateDir: "" }));

vi.mock("../../runtime/src/canon/paths.js", async (importOriginal) => {
  const p = await import("node:path");
  return {
    ...(await importOriginal<typeof import("../../runtime/src/canon/paths.js")>()),
    resolvePlayerOneStateDir: () => state.stateDir,
    playerOneStatePath: (...segments: string[]) => p.join(state.stateDir, ...segments),
  };
});

import { createActiveRunsTool } from "../../runtime/src/agents/tools/active-runs.js";
import { createSubagentRunsTool } from "../../runtime/src/agents/tools/subagent-runs.js";

function payload(result: { content: Array<{ type: string; text: string }> }): any {
  expect(result.content).toHaveLength(1);
  expect(result.content[0]!.type).toBe("text");
  return JSON.parse(result.content[0]!.text);
}

beforeEach(() => {
  state.stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "lane22-runreg-"));
});

afterEach(() => {
  fs.rmSync(state.stateDir, { recursive: true, force: true });
});

describe("oc_active_runs", () => {
  const tool = () => createActiveRunsTool();

  it("keeps its surface", () => {
    const t = tool();
    expect(t.name).toBe("oc_active_runs");
    expect(t.label).toBe("Active runs");
    expect(Object.keys(t.parameters.properties)).toEqual(["sessionKey"]);
  });

  it("a missing or malformed registry answers empty, never throws", async () => {
    expect(payload(await tool().execute("t", {}))).toMatchObject({ count: 0, distinctInstances: 0, runs: [] });
    fs.writeFileSync(path.join(state.stateDir, "active-runs.json"), "{not json");
    expect(payload(await tool().execute("t", {}))).toMatchObject({ count: 0, runs: [] });
    fs.writeFileSync(path.join(state.stateDir, "active-runs.json"), JSON.stringify({ runs: [] }));
    expect(payload(await tool().execute("t", {}))).toMatchObject({ count: 0, runs: [] });
  });

  it("filters by sessionKey, sorts by start time, computes ageMs and drops half-shaped rows", async () => {
    const now = Date.now();
    fs.writeFileSync(
      path.join(state.stateDir, "active-runs.json"),
      JSON.stringify([
        { sessionKey: "agent:main:aa:k1", runId: "r2", instanceId: "i1", startedAt: now - 1_000 },
        { sessionKey: "agent:main:aa:k1", runId: "r1", instanceId: "i1", startedAt: now - 60_000 },
        { sessionKey: "agent:other:aa:k2", runId: "r3", instanceId: "i1", startedAt: now - 5_000 },
        { runId: "half-shaped-no-session" },
      ]),
    );
    const all = payload(await tool().execute("t", {}));
    expect(all.count).toBe(3);
    expect(all.runs.map((r: any) => r.runId)).toEqual(["r1", "r3", "r2"]);
    expect(all.runs[0].ageMs).toBeGreaterThanOrEqual(60_000);
    expect(all.note).toBeUndefined();

    const one = payload(await tool().execute("t", { sessionKey: " agent:other:aa:k2 " }));
    expect(one.count).toBe(1);
    expect(one.runs[0].runId).toBe("r3");
  });

  it("more than one gateway instance raises the restart note", async () => {
    fs.writeFileSync(
      path.join(state.stateDir, "active-runs.json"),
      JSON.stringify([
        { sessionKey: "a", runId: "r1", instanceId: "old", startedAt: 1 },
        { sessionKey: "b", runId: "r2", instanceId: "new", startedAt: 2 },
      ]),
    );
    const out = payload(await tool().execute("t", {}));
    expect(out.distinctInstances).toBe(2);
    expect(out.note).toContain("restart left abandoned runs");
  });
});

describe("oc_subagent_runs", () => {
  const tool = () => createSubagentRunsTool();
  const registry = () => path.join(state.stateDir, "subagents", "runs.json");

  function writeRegistry(runs: Record<string, unknown>): void {
    fs.mkdirSync(path.dirname(registry()), { recursive: true });
    fs.writeFileSync(registry(), JSON.stringify({ version: 1, runs }));
  }

  it("keeps its surface", () => {
    const t = tool();
    expect(t.name).toBe("oc_subagent_runs");
    expect(t.label).toBe("Subagent runs");
    expect(Object.keys(t.parameters.properties)).toEqual(["requesterSessionKey", "includeEnded"]);
  });

  it("a missing registry answers empty, never throws", async () => {
    expect(payload(await tool().execute("t", {}))).toMatchObject({ count: 0, likelyStuck: 0, runs: [] });
  });

  it("defaults to active records, includes ended on request, filters by requester and flags the stuck", async () => {
    const now = Date.now();
    writeRegistry({
      fresh: { runId: "fresh", requesterSessionKey: "agent:main:cron:j1", childSessionKey: "c1", startedAt: now - 10_000 },
      stuck: { runId: "stuck", requesterSessionKey: "agent:main:cron:j1", childSessionKey: "c2", createdAt: now - 2 * 3_600_000 },
      done: { runId: "done", requesterSessionKey: "agent:main:cron:j1", childSessionKey: "c3", startedAt: now - 30_000, endedAt: now - 1_000 },
      elsewhere: { runId: "elsewhere", requesterSessionKey: "agent:other:aa:k", startedAt: now - 5_000 },
    });

    const active = payload(await tool().execute("t", {}));
    expect(active.count).toBe(3);
    // Oldest (largest age) first; the never-started record falls back to createdAt.
    expect(active.runs.map((r: any) => r.runId)).toEqual(["stuck", "fresh", "elsewhere"]);
    expect(active.likelyStuck).toBe(1);
    expect(active.runs[0]).toMatchObject({ ended: false, likelyStuck: true });
    expect(active.note).toContain("never-ended records");

    const scoped = payload(await tool().execute("t", { requesterSessionKey: "agent:main:cron:j1", includeEnded: true }));
    expect(scoped.count).toBe(3);
    expect(scoped.runs.map((r: any) => r.runId)).toContain("done");
    expect(scoped.runs.find((r: any) => r.runId === "done")).toMatchObject({ ended: true, likelyStuck: false });

    const healthy = payload(await tool().execute("t", { requesterSessionKey: "agent:other:aa:k" }));
    expect(healthy.likelyStuck).toBe(0);
    expect(healthy.note).toBeUndefined();
  });
});
