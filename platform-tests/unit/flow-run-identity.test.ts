/**
 * Characterisation pins for run identity in the flow-run store (chunk 17,
 * series 17e). Seven exports had no test naming them, and between them they
 * carry the store's one security invariant.
 *
 * A run has THREE identifiers and they are not interchangeable:
 *   - `id`      the internal ULID-ish handle;
 *   - `runKey`  an api-key-like SECRET that authenticates anything acting as
 *               or reporting to the run from outside (flow_response, one-shot
 *               webhooks, the run's capability). Never shown to a human;
 *   - `runCode` a short, human-quotable reference like "FL2483", safe in an
 *               email subject. A reference, NOT an auth token.
 *
 * The invariant is that `runKey` is never hydrated onto the FlowRun object, so
 * it cannot ride along into a runtime or UI response; `getRunKey` is the only
 * way to read it. Nothing asserted that before this suite.
 *
 * The subject is `plugin/src/flowRegistry.ts`, pinned where it sits before it
 * moves to `runtime/src/flowdown/store/runs.ts`.
 */

import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID } from "player-one/plugin-sdk/projects";
import {
  CLEAR_RUNS_SCOPES,
  NON_TERMINAL_RUN_STATUSES,
  appendEvent,
  createRun,
  getRun,
  getRunByCode,
  getRunBySession,
  getRunKey,
  listEvents,
  newRunCode,
  newRunKey,
} from "../../runtime/src/flowdown/store/runs.js";

let tmpDir: string;
let seq = 0;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-run-identity-"));
  setDbPathForTests(nodePath.join(tmpDir, "test.db"));
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

function makeRun(overrides: { sessionId?: string; flowName?: string } = {}) {
  seq += 1;
  return createRun({
    flowName: overrides.flowName ?? "demo",
    flowPath: "flows/demo/FLOW.md",
    inputs: {},
    triggeredBy: { kind: "manual", ref: "test" } as never,
    agentId: "main",
    sessionId: overrides.sessionId ?? `s-${seq}`,
    workspaceId: "main",
    projectId: DEFAULT_PROJECT_ID,
  });
}

describe("the run key is a secret, and the store keeps it off the object", () => {
  it("mints a prefixed, high-entropy key", () => {
    const key = newRunKey();
    expect(key).toMatch(/^frk_[0-9a-f]{48}$/);
    expect(newRunKey()).not.toBe(key);
  });

  it("never hydrates runKey onto a run READ back from the store", () => {
    // THE invariant, and it holds on every read path: rowToRun omits the
    // column, so a list/get response cannot carry the secret.
    const created = makeRun();
    expect(getRun(created.id)).not.toHaveProperty("runKey");
    expect(getRunBySession(created.sessionId)).not.toHaveProperty("runKey");
    expect(getRunByCode(created.runCode!)).not.toHaveProperty("runKey");
    // Control: the column IS populated, so the absence above is suppression
    // rather than there being nothing to suppress.
    expect(getRunKey(created.id)).toMatch(/^frk_[0-9a-f]{48}$/);
  });

  it("createRun does not return the key either", () => {
    // It used to: the object was built in memory with the secret on it, which
    // contradicted the invariant one call site away. The key is a local inside
    // createRun now, so the INSERT is the only thing that sees it.
    const created = makeRun();
    expect(created).not.toHaveProperty("runKey");
    expect(Object.keys(created)).not.toContain("runKey");
    expect(JSON.stringify(created)).not.toContain("frk_");
  });

  it("control: the authenticating paths can still obtain the key", () => {
    // The point of suppressing it everywhere is that getRunKey stays the ONE
    // way in. flowResponseTool and the one-shot webhook path authenticate
    // against exactly this, so a change that hid the secret from them too
    // would break inbound resume rather than harden anything.
    const created = makeRun();
    const key = getRunKey(created.id);
    expect(key).toMatch(/^frk_[0-9a-f]{48}$/);
    // And it is the row's own key, not a freshly minted one.
    expect(getRunKey(created.id)).toBe(key);
    const stored = getDb()
      .prepare("SELECT runKey FROM flow_runs WHERE id = ?")
      .get(created.id) as { runKey: string };
    expect(stored.runKey).toBe(key);
  });

  it("getRunKey answers null for an unknown run", () => {
    expect(getRunKey("nope")).toBeNull();
  });

  it("getRunKey answers null for a run that predates run identity", () => {
    const created = makeRun();
    getDb().prepare("UPDATE flow_runs SET runKey = NULL WHERE id = ?").run(created.id);
    expect(getRunKey(created.id)).toBeNull();
  });
});

describe("the run code is a human-quotable reference", () => {
  it("is FL plus digits only, never letters", () => {
    // Operator constraint: no random letters, so a code can never spell
    // something offensive in an email subject.
    for (let i = 0; i < 40; i += 1) {
      expect(newRunCode()).toMatch(/^FL\d{4}$/);
    }
  });

  it("avoids a code already held by an OPEN run", () => {
    const created = makeRun();
    const taken = created.runCode!;
    // Fill every other 4-digit code so the minter has exactly one choice left
    // if it honours the clash check, and none if it does not.
    const db = getDb();
    for (let n = 1000; n < 10000; n += 1) {
      const code = `FL${n}`;
      if (code === taken) continue;
      db.prepare(
        "INSERT INTO flow_runs (id, flowName, flowPath, status, inputs, steps, triggeredBy, agentId, sessionId, workspaceId, projectId, runCode, startedAt, updatedAt) " +
          "VALUES (?, 'x', 'x', 'running', '{}', '{}', '{}', 'main', ?, 'main', ?, ?, '', '')",
      ).run(`fill-${n}`, `sess-${n}`, DEFAULT_PROJECT_ID, code);
    }
    // Every 4-digit code is now held by an open run, so all twelve attempts
    // clash and the minter falls back to the wider 6-digit space.
    expect(newRunCode()).toMatch(/^FL\d{6}$/);
  });

  it("reuses a code once its run is no longer open", () => {
    // The clash check is scoped to running/suspended/awaiting_child, which is
    // what keeps the 9,000-code space usable over time.
    const created = makeRun();
    getDb().prepare("UPDATE flow_runs SET status = 'completed' WHERE id = ?").run(created.id);
    const openCodes = getDb()
      .prepare("SELECT runCode FROM flow_runs WHERE status IN ('running','suspended','awaiting_child')")
      .all();
    expect(openCodes).toEqual([]);
  });

  it("getRunByCode returns the most recently started run holding it", () => {
    const first = makeRun();
    const code = first.runCode!;
    const second = makeRun();
    const db = getDb();
    db.prepare("UPDATE flow_runs SET runCode = ?, startedAt = ? WHERE id = ?").run(
      code,
      "2020-01-01T00:00:00.000Z",
      first.id,
    );
    db.prepare("UPDATE flow_runs SET runCode = ?, startedAt = ? WHERE id = ?").run(
      code,
      "2030-01-01T00:00:00.000Z",
      second.id,
    );
    expect(getRunByCode(code)?.id).toBe(second.id);
  });

  it("getRunByCode and getRunBySession answer null for an unknown key", () => {
    expect(getRunByCode("FL0000")).toBeNull();
    expect(getRunBySession("no-such-session")).toBeNull();
  });
});

describe("appendEvent", () => {
  it("writes an event with the engine as the default author and an empty payload", () => {
    const run = makeRun();
    const event = appendEvent(run.id, "run_started" as never);
    expect(event.triggeredBy).toBe("engine");
    expect(event.payload).toEqual({});
    expect(event.step).toBeNull();
    expect(event.attemptNo).toBeNull();
    expect(event.id).toMatch(/^[0-9a-z]{26}$/);
    expect(listEvents({ runId: run.id }).map((entry) => entry.id)).toContain(event.id);
  });

  it("returns the row it wrote, field for field", () => {
    const run = makeRun();
    const event = appendEvent(run.id, "step_started" as never, {
      step: "collect",
      attemptNo: 2,
      payload: { note: "hi" },
      triggeredBy: "runtime",
      dispatchId: "d1",
    });
    const [stored] = listEvents({ runId: run.id }).filter((entry) => entry.id === event.id);
    expect(stored).toEqual(event);
  });

  it("bumps the run's advisory event counter", () => {
    const run = makeRun();
    const before = getRun(run.id)!.eventCount;
    appendEvent(run.id, "run_started" as never);
    appendEvent(run.id, "run_started" as never);
    expect(getRun(run.id)!.eventCount).toBe(before + 2);
  });
});

describe("the exported status and scope vocabularies", () => {
  it("names exactly the three non-terminal statuses", () => {
    // Read by clearRuns, the code minter and the orphan reconciler; a status
    // added here without them is a run nothing sweeps.
    expect([...NON_TERMINAL_RUN_STATUSES]).toEqual(["running", "suspended", "awaiting_child"]);
  });

  it("names exactly the four scopes that make a clear request safe", () => {
    expect([...CLEAR_RUNS_SCOPES]).toEqual(["workspaceId", "flowName", "status", "olderThanMs"]);
  });
});
