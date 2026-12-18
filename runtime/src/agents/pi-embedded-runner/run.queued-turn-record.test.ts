/**
 * A run waiting in its session's lane is not yet the session's latest turn.
 *
 * Every entry that continues "the latest turn" (a lock grant, a restart's resume, a runtime notice) is judged by the
 * session's last-turn record: in memory for this process, and on the session's row (`lastTurnStart`) after a restart.
 * Those records must name the turn that holds the session lane, never a run still queued behind it:
 *
 * - An outside turn must not pass as inside because an inside message waits behind it.
 * - An inside turn must not lose its tools because an unstamped message waits behind it.
 * - After a restart, the row must name the turn the transcript shows, so the resume keeps that turn's origin.
 * - The queued run, once it starts, is still judged by its own message.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { makeAttemptResult } from "./run.overflow-compaction.fixture.js";
import {
  loadRunOverflowCompactionHarness,
  mockedEnqueueCommandInLane,
  mockedRunEmbeddedAttempt,
  overflowBaseRunParams,
  resetRunOverflowCompactionHarnessMocks,
} from "./run.overflow-compaction.harness.js";

type RunModule = typeof import("./run.js");
type TurnOriginModule = typeof import("../turn-origin.js");
type LastTurnModule = typeof import("./run/session-last-turn.js");
type GateModule = typeof import("../tools/policy/outside-turn-gate.js");
type ConfigModule = typeof import("../../config/config.js");
type StoreModule = typeof import("../../config/sessions/store.js");
type PathsModule = typeof import("../../config/sessions/paths.js");
type SessionsDbModule = typeof import("../../config/sessions/sessions-db.js");

let runEmbeddedPiAgent: RunModule["runEmbeddedPiAgent"];
let turnOrigin: TurnOriginModule;
let lastTurn: LastTurnModule;
let gate: GateModule;
let config: ConfigModule;
let store: StoreModule;
let paths: PathsModule;
let sessionsDb: SessionsDbModule;

const AGENT_ID = "main";
const SESSION_KEY = "agent:main:aa:5d0f4c3e-2b7a-4e61-9c8d-1a2b3c4d5e6f";
const SESSION_ID = "sess-queued-turn-record";
const PEER_SESSION_KEY = "agent:main:subagent:peer-7a1c";
const OWNER_TOOLS = ["exec", "lock", "journal", "timer"] as const;

/** A message relayed from another of the installation's sessions, carrying the operator's origin. */
const INSIDE_MESSAGE: InputProvenance = {
  kind: "inter_session",
  sourceSessionKey: PEER_SESSION_KEY,
  sourceTool: "teammate",
  origin: "operator",
};
/** The same relay with no origin stamp: outside, by the fail-closed rule for unstamped messages. */
const UNSTAMPED_MESSAGE: InputProvenance = {
  kind: "inter_session",
  sourceSessionKey: PEER_SESSION_KEY,
  sourceTool: "teammate",
};
/** A message from another installation (an A2A peer) that states no operator origin. */
const REMOTE_PEER_MESSAGE: InputProvenance = {
  kind: "remote_peer",
  sourceChannel: "a2a",
  sourceTool: "a2a",
};
const LOCK_GRANT = { inputSystemEntry: { type: "lock" as const, text: "The lock you asked for is yours now." } };
const RESTART_RESUME = {
  inputSystemEntry: { type: "gateway-restart" as const, text: "The gateway restarted while this turn was running." },
};

const PREV_STATE_DIR = process.env.PLAYER_ONE_STATE_DIR;
const PREV_CONFIG_PATH = process.env.PLAYER_ONE_CONFIG_PATH;
let tmpDir = "";
let sessionFile = "";

type AttemptParams = { runId: string; turnStartId?: string };

/** The session lane runs one task at a time, in order, as the real lane does; the global lane runs at once. */
function serialSessionLane(): { enqueuedOnSessionLane: (count: number) => Promise<void> } {
  let chain: Promise<unknown> = Promise.resolve();
  let calls = 0;
  const waiters: Array<{ count: number; resolve: () => void }> = [];
  mockedEnqueueCommandInLane.mockImplementation((lane: string, task: () => unknown) => {
    if (lane !== "session-lane") {
      return task();
    }
    calls += 1;
    for (const waiter of waiters.filter((entry) => entry.count <= calls)) {
      waiter.resolve();
    }
    const next = chain.then(() => task());
    chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  });
  return {
    enqueuedOnSessionLane: (count) =>
      calls >= count ? Promise.resolve() : new Promise<void>((resolve) => waiters.push({ count, resolve })),
  };
}

/** Each attempt in call order: what it observed as it ran, and a gate the test opens to let it end. */
function scriptAttempts(count: number) {
  const seen: Array<{ runId: string; turnStartId?: string; origin?: string; ownerTools: boolean[] }> = [];
  const entered: Array<Promise<void>> = [];
  const release: Array<() => void> = [];
  for (let index = 0; index < count; index += 1) {
    let markEntered!: () => void;
    entered.push(
      new Promise<void>((resolve) => {
        markEntered = resolve;
      }),
    );
    const gateOpen = new Promise<void>((resolve) => {
      release.push(resolve);
    });
    mockedRunEmbeddedAttempt.mockImplementationOnce(async (raw) => {
      const params = raw as AttemptParams;
      seen.push({
        runId: params.runId,
        turnStartId: params.turnStartId,
        origin: turnOrigin.readHeldRunTurnOrigin(params.runId)?.origin,
        ownerTools: OWNER_TOOLS.map(
          (toolName) => gate.checkOutsideTurnToolCall({ toolName, runId: params.runId, agentId: AGENT_ID }).allowed,
        ),
      });
      markEntered();
      await gateOpen;
      return makeAttemptResult();
    });
  }
  return { seen, entered, release };
}

function runOn(runId: string, extra: Record<string, unknown>) {
  return runEmbeddedPiAgent({
    ...overflowBaseRunParams,
    agentId: AGENT_ID,
    runId,
    sessionKey: SESSION_KEY,
    sessionId: SESSION_ID,
    sessionFile,
    ...extra,
  } as Parameters<RunModule["runEmbeddedPiAgent"]>[0]);
}

/** The transcript as the running turn leaves it: its own message, stamped with its turn-start id. */
function writeTranscriptOfRunningTurn(turnStartId: string): void {
  const line = {
    type: "message",
    id: "m-running",
    parentId: null,
    timestamp: new Date().toISOString(),
    message: {
      role: "user",
      content: [{ type: "text", text: "Work on the release notes." }],
      timestamp: Date.now(),
      playerOneTurnStart: turnStartId,
    },
  };
  fs.appendFileSync(sessionFile, `${JSON.stringify(line)}\n`, "utf8");
}

function simulateGatewayRestart(): void {
  turnOrigin.resetRunTurnOriginsForTest();
  lastTurn.resetSessionLastTurnsForTests();
  store.clearSessionStoreCacheForTest();
  sessionsDb.closeSessionsDb();
}

beforeAll(async () => {
  ({ runEmbeddedPiAgent } = await loadRunOverflowCompactionHarness());
  // The same module instances run.ts reads (the harness resets the module registry).
  turnOrigin = await import("../turn-origin.js");
  lastTurn = await import("./run/session-last-turn.js");
  gate = await import("../tools/policy/outside-turn-gate.js");
  config = await import("../../config/config.js");
  store = await import("../../config/sessions/store.js");
  paths = await import("../../config/sessions/paths.js");
  sessionsDb = await import("../../config/sessions/sessions-db.js");
});

beforeEach(async () => {
  resetRunOverflowCompactionHarnessMocks();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "queued-turn-record-"));
  process.env.PLAYER_ONE_STATE_DIR = tmpDir;
  sessionsDb.setSessionsDbPathForTests(path.join(tmpDir, "sessions.db"));
  const cfg: PlayerOneConfig = { agents: { list: [{ id: AGENT_ID, default: true }] } };
  const cfgPath = path.join(tmpDir, "1p.json");
  fs.writeFileSync(cfgPath, JSON.stringify(cfg), "utf8");
  process.env.PLAYER_ONE_CONFIG_PATH = cfgPath;
  config.clearConfigCache();
  config.clearRuntimeConfigSnapshot();
  config.setRuntimeConfigSnapshot(cfg);
  const storePath = paths.resolveStorePath(undefined, { agentId: AGENT_ID });
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  sessionFile = path.join(path.dirname(storePath), `${SESSION_ID}.jsonl`);
  fs.writeFileSync(sessionFile, "", "utf8");
  await store.updateSessionStore(storePath, "test:seed-queued-turn-record", (entries) => {
    entries[SESSION_KEY] = { sessionId: SESSION_ID, updatedAt: Date.now(), sessionFile };
  });
  turnOrigin.resetRunTurnOriginsForTest();
  lastTurn.resetSessionLastTurnsForTests();
});

afterEach(() => {
  turnOrigin.resetRunTurnOriginsForTest();
  lastTurn.resetSessionLastTurnsForTests();
  store.clearSessionStoreCacheForTest();
  sessionsDb.closeSessionsDb();
  sessionsDb.setSessionsDbPathForTests(null);
  config.clearConfigCache();
  config.clearRuntimeConfigSnapshot();
  if (PREV_STATE_DIR === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = PREV_STATE_DIR;
  }
  if (PREV_CONFIG_PATH === undefined) {
    delete process.env.PLAYER_ONE_CONFIG_PATH;
  } else {
    process.env.PLAYER_ONE_CONFIG_PATH = PREV_CONFIG_PATH;
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("a run queued in its session lane is not the session's latest turn", () => {
  it("an outside turn does not pass as inside while an inside message waits behind it", async () => {
    const lane = serialSessionLane();
    const attempts = scriptAttempts(3);

    const outside = runOn("run-outside", { inputProvenance: REMOTE_PEER_MESSAGE });
    await attempts.entered[0];
    expect(attempts.seen[0]?.ownerTools).toEqual([false, false, false, false]);

    // An inside message arrives while the outside turn runs, and waits in the lane behind it.
    const queuedInside = runOn("run-queued-inside", { inputProvenance: INSIDE_MESSAGE, senderIsOwner: false });
    await lane.enqueuedOnSessionLane(2);
    // And, still in that window, the runtime continues the session's latest turn: a lock the outside turn asked for.
    const grant = runOn("run-lock-grant", LOCK_GRANT);
    await lane.enqueuedOnSessionLane(3);

    attempts.release[0]?.();
    await attempts.entered[1];
    attempts.release[1]?.();
    await attempts.entered[2];
    attempts.release[2]?.();
    await Promise.all([outside, queuedInside, grant]);

    // The grant continues the outside turn, so it gets none of the inside tools.
    const grantSeen = attempts.seen.find((entry) => entry.runId === "run-lock-grant");
    expect(grantSeen?.origin).not.toBe("operator");
    expect(grantSeen?.ownerTools).toEqual([false, false, false, false]);
    // The queued inside message, once it runs, is judged by its own stamp.
    const insideSeen = attempts.seen.find((entry) => entry.runId === "run-queued-inside");
    expect(insideSeen?.origin).toBe("operator");
    expect(insideSeen?.ownerTools).toEqual([true, true, true, true]);
  });

  it("an inside turn keeps its tools on a continuation while an unstamped message waits behind it", async () => {
    const lane = serialSessionLane();
    const attempts = scriptAttempts(3);

    const inside = runOn("run-inside", { inputProvenance: INSIDE_MESSAGE, senderIsOwner: false });
    await attempts.entered[0];
    expect(attempts.seen[0]?.ownerTools).toEqual([true, true, true, true]);

    const queuedUnstamped = runOn("run-queued-unstamped", { inputProvenance: UNSTAMPED_MESSAGE });
    await lane.enqueuedOnSessionLane(2);
    const grant = runOn("run-lock-grant", LOCK_GRANT);
    await lane.enqueuedOnSessionLane(3);

    attempts.release[0]?.();
    await attempts.entered[1];
    attempts.release[1]?.();
    await attempts.entered[2];
    attempts.release[2]?.();
    await Promise.all([inside, queuedUnstamped, grant]);

    const grantSeen = attempts.seen.find((entry) => entry.runId === "run-lock-grant");
    expect(grantSeen?.origin).toBe("operator");
    expect(grantSeen?.ownerTools).toEqual([true, true, true, true]);
    // The unstamped message stays outside when it runs: no fallback to the session's or the previous turn's origin.
    const unstampedSeen = attempts.seen.find((entry) => entry.runId === "run-queued-unstamped");
    expect(unstampedSeen?.origin).toBeUndefined();
    expect(unstampedSeen?.ownerTools).toEqual([false, false, false, false]);
  });

  it("after a restart, the running turn's resume keeps its origin when a message was queued behind it", async () => {
    const lane = serialSessionLane();
    const attempts = scriptAttempts(2);

    const inside = runOn("run-inside", { inputProvenance: INSIDE_MESSAGE, senderIsOwner: false });
    await attempts.entered[0];
    const runningTurnStart = attempts.seen[0]?.turnStartId;
    expect(runningTurnStart).toEqual(expect.any(String));
    writeTranscriptOfRunningTurn(runningTurnStart!);

    // A team-chat message arrives and waits behind the running turn; then the gateway stops with both in flight.
    const queued = runOn("run-queued-unstamped", { inputProvenance: UNSTAMPED_MESSAGE });
    await lane.enqueuedOnSessionLane(2);
    simulateGatewayRestart();

    // The restart's resume of the running turn keeps its origin and its tools.
    const resumed = turnOrigin.readTurnOrigin({ sessionKey: SESSION_KEY, ...RESTART_RESUME });
    expect(resumed.origin).toBe("operator");
    turnOrigin.holdRunTurnOrigin("run-resume", resumed, SESSION_KEY);
    for (const toolName of OWNER_TOOLS) {
      expect(gate.checkOutsideTurnToolCall({ toolName, runId: "run-resume", agentId: AGENT_ID })).toEqual({
        allowed: true,
      });
    }

    // The row names the running turn, which is the transcript's latest.
    const storePath = paths.resolveStorePath(undefined, { agentId: AGENT_ID });
    const row = store.loadSessionStore(storePath, "test:read-row", { skipCache: true })[SESSION_KEY];
    expect(row?.lastTurnStart?.turnStartId).toBe(runningTurnStart);

    attempts.release[0]?.();
    await attempts.entered[1];
    attempts.release[1]?.();
    await Promise.all([inside, queued]);
  });

  it("records nothing for a queued run that never starts", async () => {
    const attempts = scriptAttempts(1);
    let laneCalls = 0;
    mockedEnqueueCommandInLane.mockImplementation((lane: string, task: () => unknown) => {
      if (lane !== "session-lane") {
        return task();
      }
      laneCalls += 1;
      // The first run holds the lane; the second is cleared from the lane before it starts.
      return laneCalls === 1 ? task() : Promise.reject(new Error("lane cleared"));
    });

    const inside = runOn("run-inside", { inputProvenance: INSIDE_MESSAGE, senderIsOwner: false });
    await attempts.entered[0];
    await expect(runOn("run-cleared", { inputProvenance: UNSTAMPED_MESSAGE })).rejects.toThrow("lane cleared");

    const recorded = lastTurn.readSessionLastTurn([SESSION_KEY]);
    expect(recorded?.inputProvenance?.origin).toBe("operator");
    attempts.release[0]?.();
    await inside;
  });

  it("an inside run withdrawn after it took the session lane does not make the outside turn's continuation inside", async () => {
    const lane = serialSessionLane();
    const attempts = scriptAttempts(2);

    const outside = runOn("run-outside", { inputProvenance: REMOTE_PEER_MESSAGE });
    await attempts.entered[0];
    const withdraw = new AbortController();
    const queuedInside = runOn("run-queued-inside", {
      inputProvenance: INSIDE_MESSAGE,
      senderIsOwner: false,
      withdrawSignal: withdraw.signal,
    });
    await lane.enqueuedOnSessionLane(2);
    // Withdrawn while it waits: it reaches the session lane but goes no further, and touches no transcript.
    withdraw.abort();
    attempts.release[0]?.();
    await outside;
    await expect(queuedInside).rejects.toMatchObject({ name: "CommandLaneWithdrawnError" });

    // The outside turn is still the session's latest, so its lock grant stays outside.
    const grant = runOn("run-lock-grant", LOCK_GRANT);
    await attempts.entered[1];
    attempts.release[1]?.();
    await grant;
    expect(attempts.seen.map((entry) => entry.runId)).toEqual(["run-outside", "run-lock-grant"]);
    expect(attempts.seen[1]?.origin).not.toBe("operator");
    expect(attempts.seen[1]?.ownerTools).toEqual([false, false, false, false]);
    expect(lastTurn.readSessionLastTurn([SESSION_KEY])?.inputProvenance?.origin).not.toBe("operator");
  });

  it("a run waiting on the global lane when the gateway restarts leaves the row naming the last real turn", async () => {
    const attempts = scriptAttempts(1);
    let globalCalls = 0;
    let reachedGlobalWait!: () => void;
    const waitingOnGlobal = new Promise<void>((resolve) => {
      reachedGlobalWait = resolve;
    });
    mockedEnqueueCommandInLane.mockImplementation((lane: string, task: () => unknown) => {
      if (lane === "session-lane") {
        return task();
      }
      globalCalls += 1;
      if (globalCalls === 1) {
        return task();
      }
      // The second run has the session lane but waits for the global lane (a busy installation); it never gets it.
      reachedGlobalWait();
      return new Promise(() => undefined);
    });

    const inside = runOn("run-inside", { inputProvenance: INSIDE_MESSAGE, senderIsOwner: false });
    await attempts.entered[0];
    const realTurnStart = attempts.seen[0]?.turnStartId;
    writeTranscriptOfRunningTurn(realTurnStart!);
    attempts.release[0]?.();
    await inside;

    void runOn("run-waiting-global", { inputProvenance: UNSTAMPED_MESSAGE });
    await waitingOnGlobal;
    expect(lastTurn.readSessionLastTurn([SESSION_KEY])?.inputProvenance?.origin).toBe("operator");
    simulateGatewayRestart();

    const storePath = paths.resolveStorePath(undefined, { agentId: AGENT_ID });
    const row = store.loadSessionStore(storePath, "test:read-row", { skipCache: true })[SESSION_KEY];
    expect(row?.lastTurnStart?.turnStartId).toBe(realTurnStart);
    const resumed = turnOrigin.readTurnOrigin({ sessionKey: SESSION_KEY, ...RESTART_RESUME });
    expect(resumed.origin).toBe("operator");
  });

  it("a stale lock grant that is skipped leaves the row naming the last real turn, so a restart still verifies", async () => {
    serialSessionLane();
    const attempts = scriptAttempts(1);

    const inside = runOn("run-inside", { inputProvenance: INSIDE_MESSAGE, senderIsOwner: false });
    await attempts.entered[0];
    const realTurnStart = attempts.seen[0]?.turnStartId;
    expect(realTurnStart).toEqual(expect.any(String));
    writeTranscriptOfRunningTurn(realTurnStart!);
    attempts.release[0]?.();
    await inside;

    // A grant for a claim that is no longer held: the run is skipped before it touches the session.
    const skipped = await runOn("run-stale-grant", {
      inputSystemEntry: {
        type: "lock",
        text: "The lock you asked for is yours now.",
        data: { event: "granted", claimId: "claim-no-longer-held" },
      },
    });
    expect(skipped.payloads).toEqual([]);
    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(1);

    simulateGatewayRestart();
    const storePath = paths.resolveStorePath(undefined, { agentId: AGENT_ID });
    const row = store.loadSessionStore(storePath, "test:read-row", { skipCache: true })[SESSION_KEY];
    expect(row?.lastTurnStart?.turnStartId).toBe(realTurnStart);
    const resumed = turnOrigin.readTurnOrigin({ sessionKey: SESSION_KEY, ...RESTART_RESUME });
    expect(resumed.origin).toBe("operator");
  });
});
