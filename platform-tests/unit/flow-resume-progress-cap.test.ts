/**
 * The resume no-progress cap (operator ruling, 2026-09-02 -- the follow-up the
 * restart-survival lane stopped for review).
 *
 * THE LOOP: resume -> the artifact makes no progress -> it re-suspends on a
 * fresh wait -> the dispatcher matches it -> resume, for ever. It needs no
 * restart and no corrupt row; every part of it is individually correct.
 *
 * THE RISK IN CAPPING IT is the opposite mistake, and it is the expensive one:
 * a conductor legitimately answering five asks in a row re-suspends on the SAME
 * step with the SAME completed set every time, and quarantining that kills a
 * live campaign. So the pins here are two-sided by construction -- every
 * true-positive case has a false-positive twin built from the same fixture with
 * one fact changed.
 *
 * WHAT IS DOUBLED: the process spawn, and nothing else. The runner's own
 * `spawnArtifactProcess` seam hands back a fake child whose exit the test
 * drives, so the transitions, the event log, the wait table, the settle path
 * and the cap itself all run real. The last case adds the real dispatcher on
 * top, because the cap lives on a path the dispatcher drives and a pin that
 * never crosses that join proves the function rather than the wiring.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import {
  setOrchestrationDbPathForTests as setDbPathForTests,
  closeOrchestrationDb as closeDb,
  getOrchestrationDb,
} from "../../runtime/src/player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID } from "player-one/plugin-sdk/projects";
import {
  appendRuntimeEvent,
  applyTransition,
  createRun,
  getActiveRuns,
  getRun,
  listEvents,
} from "../../runtime/src/flowdown/store/runs.js";
import {
  createWait,
  listOpenWaits,
  listWaitsForRun,
  markMatched,
} from "../../runtime/src/flowdown/runtime/run-waits.js";
import {
  createAsk,
  listAsks,
  markCompleted as markAskCompleted,
} from "../../runtime/src/flowdown/runtime/pending-asks.js";
import {
  assessResumeProgress,
  resumeProgressRecord,
  MAX_NO_PROGRESS_RESUMES,
  NO_PROGRESS_TERMINAL_REASON,
} from "../../runtime/src/flowdown/runtime/resume-progress.js";
import {
  configureFlowConnectionRuntime,
  resumeArtifactRun,
  setFlowArtifactRuntimeDependenciesForTests,
} from "../../runtime/src/flowdown/runtime/artifact-runner.js";
import { registerFlowRuntimeGateway } from "../../runtime/src/gateway/player-one-registrations/flowRuntimeGateway.js";
import { setState } from "../../runtime/src/gateway/player-one-registrations/runtime/runState.js";
import {
  startDispatcher,
  stopDispatcher,
} from "../../runtime/src/gateway/player-one-registrations/runtime/dispatcher.js";
import { getInternalBus, publishEvent } from "../../runtime/src/flowdown/runtime/event-bus.js";
import { localLinuxFlowRuntimeOverrides } from "../helpers/flow-runtime-linux.js";
import type { FlowRun } from "../../runtime/src/flowdown/lib/types.js";

const DISPATCHER_STARTED = "__dispatcherV4Started";

/**
 * The artifact process, doubled at the runner's own dependency seam. Real
 * enough for the close handler: streams to attach to, a pid, a kill, and an
 * exit the test decides the timing of.
 */
class FakeArtifactProcess extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdin = new PassThrough();
  pid = 4242;
  killed = false;
  kill(): boolean {
    this.killed = true;
    return true;
  }
  /** What an artifact that yielded on a fresh await does: exit 0. */
  exitCleanly(): void {
    this.emit("close", 0, null);
  }
}

let tmpDir: string;
let tmpDb: string;
let previousAppDataRoot: string | undefined;
let spawns: FakeArtifactProcess[];

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-progress-cap-"));
  tmpDb = nodePath.join(tmpDir, "test.db");
  previousAppDataRoot = process.env.FLOWDOWN_APP_DATA_ROOT;
  process.env.FLOWDOWN_APP_DATA_ROOT = nodePath.join(tmpDir, "app-data");
  setDbPathForTests(tmpDb);
  spawns = [];
  setFlowArtifactRuntimeDependenciesForTests({
    ...localLinuxFlowRuntimeOverrides(),
    spawnArtifactProcess: () => {
      const child = new FakeArtifactProcess();
      spawns.push(child);
      return child as never;
    },
  });
  registerFlowRuntimeGateway(makeApi() as never);
});

afterEach(() => {
  stopDispatcher();
  delete (globalThis as Record<string, unknown>)[DISPATCHER_STARTED];
  getInternalBus().removeAllListeners("runtime_v4.event");
  closeDb();
  setDbPathForTests(null);
  setFlowArtifactRuntimeDependenciesForTests(null);
  configureFlowConnectionRuntime(undefined);
  if (previousAppDataRoot == null) delete process.env.FLOWDOWN_APP_DATA_ROOT;
  else process.env.FLOWDOWN_APP_DATA_ROOT = previousAppDataRoot;
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

function makeApi() {
  const handlers = new Map<string, unknown>();
  return {
    registerGatewayMethod(name: string, handler: unknown) {
      handlers.set(name, handler);
    },
    runtime: {
      // The runtime registration reads this slot on the way in; nothing in
      // these pins reaches a connection.
      connections: undefined,
      subagent: {
        run: async () => ({ runId: "agent_run_1" }),
        waitForRun: async () => ({ status: "ok" }),
        getSessionMessages: async () => ({ messages: [] }),
      },
    },
    on() {},
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  };
}

// ---------------------------------------------------------------------------
// The fixture: one suspended spawned-artifact run, woken over and over.
// ---------------------------------------------------------------------------

function newSuspendedRun(name: string): FlowRun {
  const run = createRun({
    flowName: `progress-cap-${name}`,
    flowPath: nodePath.join(tmpDir, `${name}.flow.md`),
    inputs: {},
    triggeredBy: { kind: "manual", ref: "pin" },
    agentId: "main",
    sessionId: `sess_${name}`,
    workspaceId: "ws_pin",
    projectId: DEFAULT_PROJECT_ID,
    artifactSnapshot: { command: process.execPath, args: ["-e", ""], cwd: tmpDir },
  });
  return run;
}

async function suspend(runId: string): Promise<void> {
  await applyTransition(runId, (c) => ({ runAfter: { ...c, status: "suspended" }, events: [] }));
}

let seq = 0;

/** The run's own alarm: the wake a spinning flow gives itself. */
function timerWake() {
  seq++;
  return {
    matchedAwait: { kind: "timer" as const },
    event: {
      id: `evt_timer_${seq}`,
      type: "timer.fired",
      source: "internal:timer",
      payload: { at: new Date().toISOString() },
      when: new Date().toISOString(),
    },
  };
}

/** A human answered: what every wake of a sequential-asks conductor is. */
function askAnsweredWake(correlationId: string) {
  seq++;
  return {
    matchedAwait: { kind: "correlation" as const, id: correlationId },
    event: {
      id: `evt_ask_${seq}`,
      type: "ask.completed",
      source: "internal:mediator",
      correlationId,
      payload: { result: { answer: `yes ${seq}` } },
      when: new Date().toISOString(),
    },
  };
}

async function settled(runId: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const status = getRun(runId)?.status;
    if (status !== "running") return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`run ${runId} never settled`);
}

/**
 * One full turn of the live lifecycle: the dispatcher consumes the open wait,
 * the runner resumes, the artifact does `work` and re-arms a fresh await, then
 * exits 0 and the runner settles it back to `suspended`.
 *
 * Returns false when no process was spawned -- which, once the cap has fired,
 * is the whole point.
 */
async function driveWake(
  runId: string,
  wake: { matchedAwait: { kind: string; id?: string }; event: Record<string, unknown> },
  consumedWaitId: string,
  work?: () => void,
): Promise<{ spawned: boolean; waitId: string }> {
  const before = spawns.length;
  markMatched(consumedWaitId, String(wake.event.id));
  await resumeArtifactRun({ runId, resumeEvent: wake } as never);
  if (spawns.length === before) return { spawned: false, waitId: consumedWaitId };
  work?.();
  // The artifact's own `rt.await` before it exits.
  const next = createWait({
    runId,
    invocationId: `inv_${spawns.length}`,
    matcher: { kind: "timer", at: new Date(Date.now() + 3_600_000).toISOString() },
  });
  spawns[spawns.length - 1]!.exitCleanly();
  await settled(runId);
  return { spawned: true, waitId: next.waitId };
}

/** The wait an artifact is holding when it is first suspended. */
function armFirstWait(runId: string, matcher: { kind: "timer" | "correlation"; id?: string }): string {
  return createWait({
    runId,
    invocationId: "inv_0",
    matcher:
      matcher.kind === "correlation"
        ? { kind: "correlation", id: matcher.id! }
        : { kind: "timer", at: new Date().toISOString() },
  }).waitId;
}

/** The record the runner writes, replayed without the spawn. */
function recordResume(runId: string, wake: Parameters<typeof driveWake>[1]) {
  const run = getRun(runId)!;
  const assessment = assessResumeProgress(run, wake as never);
  appendRuntimeEvent(runId, "artifact_resumed", {
    progress: resumeProgressRecord(assessment),
  });
  return assessment;
}

function resumeRecords(runId: string) {
  return listEvents({ runId, kinds: ["artifact_resumed"] }).map(
    (e) => (e.payload as { progress?: Record<string, unknown> }).progress ?? {},
  );
}

function quarantineEvent(runId: string) {
  return listEvents({ runId, kinds: ["run_interrupted"] }).find(
    (e) => (e.payload as { interruption?: string } | null)?.interruption === "quarantined",
  );
}

// ---------------------------------------------------------------------------
// FALSE POSITIVE: the legitimate sequential-asks conductor
// ---------------------------------------------------------------------------

describe("a conductor answering asks in sequence is never capped", () => {
  it("HEADLINE: ten times the cap of answered asks on ONE step, and the run is still live", async () => {
    // The exact shape the ruling names: same `currentStep` (null, as it is for
    // every spawned artifact), same completed set, a fresh wait every cycle --
    // and an answer each time. 200 wakes is an order of magnitude past the cap
    // of 20; a definition of progress that missed the answer would have
    // quarantined this run on its twenty-first.
    const run = newSuspendedRun("conductor-volume");
    await suspend(run.id);

    const streaks: number[] = [];
    for (let i = 0; i < MAX_NO_PROGRESS_RESUMES * 10; i++) {
      const assessment = recordResume(run.id, askAnsweredWake(`ask_${i}`));
      expect(assessment.exhausted).toBe(false);
      streaks.push(assessment.streak);
    }

    expect(Math.max(...streaks)).toBe(0);
    expect(getRun(run.id)?.status).toBe("suspended");
    expect(getRun(run.id)?.terminalReason).toBeUndefined();
    // Every wake after the first was kept alive by the answer alone: nothing
    // else about the run moved at any point.
    const records = resumeRecords(run.id);
    expect(records[0]?.reasons).toEqual(["first_resume"]);
    expect(records[199]?.reasons).toEqual(["external_wake"]);
    expect(new Set(records.map((r) => r.step))).toEqual(new Set([null]));
    expect(new Set(records.map((r) => r.done))).toEqual(new Set([""]));
    expect(new Set(records.map((r) => r.state))).toEqual(new Set([""]));
  });

  it("DISCRIMINATOR: the same fixture with the answers taken away DOES quarantine", async () => {
    // The control that the pin above is not passing for an incidental reason.
    // One fact changes -- the wake is the run's own timer rather than an answer
    // -- and the identical loop is closed at the cap.
    const run = newSuspendedRun("conductor-control");
    await suspend(run.id);

    let exhaustedAt = -1;
    for (let i = 0; i < MAX_NO_PROGRESS_RESUMES * 2; i++) {
      const assessment = recordResume(run.id, timerWake());
      if (assessment.exhausted) {
        exhaustedAt = i;
        break;
      }
    }
    // The first resume is never evidence (nothing to compare against), so the
    // cap is reached one wake later than the raw count.
    expect(exhaustedAt).toBe(MAX_NO_PROGRESS_RESUMES + 1);
  });

  it("drives the real resume path for answered asks and settles suspended each time", async () => {
    // The volume pin above replays the runner's own two calls; this one is the
    // runner, five turns of it, with only the spawn doubled.
    const run = newSuspendedRun("conductor-live");
    await suspend(run.id);
    let waitId = armFirstWait(run.id, { kind: "correlation", id: "ask_0" });

    for (let i = 0; i < 5; i++) {
      const turn = await driveWake(run.id, askAnsweredWake(`ask_${i}`), waitId);
      expect(turn.spawned).toBe(true);
      waitId = turn.waitId;
      expect(getRun(run.id)?.status).toBe("suspended");
    }
    expect(spawns).toHaveLength(5);
    const records = resumeRecords(run.id);
    expect(records).toHaveLength(5);
    expect(records.slice(1).every((r) => r.progressed === true)).toBe(true);
    expect(quarantineEvent(run.id)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// TRUE POSITIVE: the run that spins
// ---------------------------------------------------------------------------

describe("a run that resumes without progressing is given up on at the cap", () => {
  it("HEADLINE: spawns exactly the cap, then quarantines terminally with its waits orphaned", async () => {
    const run = newSuspendedRun("spinner");
    await suspend(run.id);
    let waitId = armFirstWait(run.id, { kind: "timer" });
    // A second, never-matched subscription -- the ask this flow is nominally
    // waiting on. It is what makes the orphaning assertion below mean
    // something: the wait the dispatcher consumed to get here is already
    // `matched`, so a quarantine that orphaned nothing would look identical.
    const abandoned = createWait({
      runId: run.id,
      invocationId: "inv_ask",
      matcher: { kind: "correlation", id: "corr_never_answered" },
    });

    // Nothing is outstanding: no question stands on this run, so the term that
    // protects a reminder loop (P6) is legitimately silent here.
    expect(listAsks({ ownerRunId: run.id })).toHaveLength(0);

    // The artifact wakes on its own timer, writes nothing, re-arms, exits.
    let spawned = 0;
    for (let i = 0; i < MAX_NO_PROGRESS_RESUMES + 5; i++) {
      const turn = await driveWake(run.id, timerWake(), waitId);
      if (!turn.spawned) break;
      spawned++;
      waitId = turn.waitId;
    }

    // The first wake had nothing to compare against, so the run spends the cap
    // AFTER it: 21 spawns, and the 22nd wake is refused.
    expect(spawned).toBe(MAX_NO_PROGRESS_RESUMES + 1);
    expect(spawns).toHaveLength(MAX_NO_PROGRESS_RESUMES + 1);

    const after = getRun(run.id);
    expect(after?.status).toBe("failed");
    expect(after?.terminalReason).toBe(NO_PROGRESS_TERMINAL_REASON);
    expect(quarantineEvent(run.id)?.payload).toMatchObject({
      reason: NO_PROGRESS_TERMINAL_REASON,
      interruption: "quarantined",
      resumable: false,
      needsOperator: true,
      cap: MAX_NO_PROGRESS_RESUMES,
      lastWake: "timer.fired",
    });

    // BOTH doors. Terminal keeps every automatic path out (getActiveRuns is
    // where boot rehydration starts), and the orphaned waits keep the
    // dispatcher out, which is the door this loop was coming through.
    expect(getActiveRuns().map((r) => r.id)).not.toContain(run.id);
    expect(listOpenWaits({ runId: run.id })).toHaveLength(0);
    expect(listWaitsForRun(run.id).find((w) => w.waitId === abandoned.waitId)?.status).toBe(
      "orphaned",
    );
  });

  it("stays quarantined: a later wake spawns nothing and changes nothing", async () => {
    const run = newSuspendedRun("spinner-closed");
    await suspend(run.id);
    let waitId = armFirstWait(run.id, { kind: "timer" });
    for (let i = 0; i < MAX_NO_PROGRESS_RESUMES + 5; i++) {
      const turn = await driveWake(run.id, timerWake(), waitId);
      if (!turn.spawned) break;
      waitId = turn.waitId;
    }
    const spawnsAtQuarantine = spawns.length;
    const completedAt = getRun(run.id)?.completedAt;

    // A wake that arrives after the verdict: the run is terminal, so the runner
    // refuses it outright rather than re-quarantining a dead run.
    await expect(resumeArtifactRun({ runId: run.id, resumeEvent: timerWake() } as never)).rejects.toThrow(
      /terminal/i,
    );
    expect(spawns).toHaveLength(spawnsAtQuarantine);
    expect(getRun(run.id)?.completedAt).toBe(completedAt);
    expect(listEvents({ runId: run.id, kinds: ["run_interrupted"] })).toHaveLength(1);
  });

  it("counts consecutively and only trips on the wake that itself made no progress", () => {
    const run = newSuspendedRun("streak");
    const streaks: number[] = [];
    for (let i = 0; i < MAX_NO_PROGRESS_RESUMES; i++) {
      streaks.push(recordResume(run.id, timerWake()).streak);
    }
    // 0 for the first (nothing to compare), then 1..19.
    expect(streaks[0]).toBe(0);
    expect(streaks[1]).toBe(1);
    expect(streaks[MAX_NO_PROGRESS_RESUMES - 1]).toBe(MAX_NO_PROGRESS_RESUMES - 1);

    // The boundary, from both sides.
    const atCap = recordResume(run.id, timerWake());
    expect(atCap.streak).toBe(MAX_NO_PROGRESS_RESUMES);
    expect(atCap.exhausted).toBe(false);
    const past = assessResumeProgress(getRun(run.id)!, timerWake() as never);
    expect(past.priorNoProgressResumes).toBe(MAX_NO_PROGRESS_RESUMES);
    expect(past.exhausted).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// RESET: five terms, each of which alone means the run is alive
// ---------------------------------------------------------------------------

describe("any evidence of progress resets the count", () => {
  /** Take a run to the edge: one more no-progress wake would quarantine it. */
  function atTheEdge(name: string): FlowRun {
    const run = newSuspendedRun(name);
    for (let i = 0; i <= MAX_NO_PROGRESS_RESUMES; i++) recordResume(run.id, timerWake());
    const edge = assessResumeProgress(getRun(run.id)!, timerWake() as never);
    expect(edge.exhausted).toBe(true); // the control: without the term, it dies
    return getRun(run.id)!;
  }

  it("P5 an external wake (an ask answered) resets it", () => {
    const run = atTheEdge("reset-ask");
    const assessment = assessResumeProgress(run, askAnsweredWake("ask_late") as never);
    expect(assessment.exhausted).toBe(false);
    expect(assessment.reasons).toContain("external_wake");
    expect(assessment.streak).toBe(0);
  });

  it("P5 an inbound message resets it, and an await timeout does not", () => {
    const run = atTheEdge("reset-inbound");
    const inbound = {
      matchedAwait: { kind: "channel_message" as const },
      event: { id: "evt_in", type: "channel.message", payload: { text: "hello" } },
    };
    expect(assessResumeProgress(run, inbound as never).exhausted).toBe(false);

    const ownTimeout = {
      matchedAwait: { kind: "correlation" as const, id: "c1" },
      event: { id: "evt_to", type: "await.timeout", payload: { reason: "await_timeout" } },
    };
    // The run's own deadline elapsing is not news from the world: it is the
    // other half of the alarm the run set for itself.
    expect(assessResumeProgress(run, ownTimeout as never).exhausted).toBe(true);
  });

  it("P6 a standing question keeps a reminder loop alive, and answering it hands the run back", () => {
    // "Ask the customer, then remind them every two days until they answer" is
    // the commonest legitimate flow there is, and every one of its reminder
    // wakes is a timer that changes nothing the platform can see. It is already
    // bounded -- by the ask's own hard deadline -- so this cap must not be the
    // thing that ends it.
    const run = atTheEdge("reset-open-ask");
    const ask = createAsk({
      kind: "human",
      ownerRunId: run.id,
      target: { channel: "email", address: "customer@example.com" },
      goal: "please confirm",
      schema: { type: "object" },
      idleTimeoutMs: 2 * 86_400_000,
      hardTimeoutMs: 14 * 86_400_000,
    });
    const reminding = assessResumeProgress(getRun(run.id)!, timerWake() as never);
    expect(reminding.exhausted).toBe(false);
    expect(reminding.reasons).toEqual(["open_ask"]);

    // ...and once the question is closed, the run is an ordinary citizen again:
    // the same timer wake, with nothing outstanding, is out of allowance.
    markAskCompleted(ask.correlationId, { answer: "yes" });
    recordResume(run.id, timerWake());
    expect(assessResumeProgress(getRun(run.id)!, timerWake() as never).exhausted).toBe(true);
  });

  it("P3 a durable state write resets it, and rewriting the same value does not", () => {
    const run = atTheEdge("reset-state");
    setState(run.id, "__rt.step", "await_payment");
    const moved = assessResumeProgress(getRun(run.id)!, timerWake() as never);
    expect(moved.exhausted).toBe(false);
    expect(moved.reasons).toContain("run_state");

    // Bank the new state, then re-save the identical cursor: a state machine
    // that re-writes where it already was has not moved, and the timestamp
    // moving is not the point.
    recordResume(run.id, timerWake());
    setState(run.id, "__rt.step", "await_payment");
    const rewritten = assessResumeProgress(getRun(run.id)!, timerWake() as never);
    expect(rewritten.reasons).not.toContain("run_state");
  });

  it("P4 work recorded in the run's own log resets it, and talking does not", () => {
    const talker = atTheEdge("reset-talk");
    appendRuntimeEvent(talker.id, "runtime_log", { level: "info", message: "still nothing to do" });
    appendRuntimeEvent(talker.id, "runtime_status_updated", { statusText: "waiting" });
    // A spinning artifact narrates every cycle, usually the same sentence.
    expect(assessResumeProgress(getRun(talker.id)!, timerWake() as never).exhausted).toBe(true);

    const worker = atTheEdge("reset-work");
    appendRuntimeEvent(worker.id, "tool_invoked", { tool: "http_get" });
    const worked = assessResumeProgress(getRun(worker.id)!, timerWake() as never);
    expect(worked.exhausted).toBe(false);
    expect(worked.reasons).toContain("work_event");
  });

  it("P1/P2 a step cursor or a completed step resets it", async () => {
    const stepped = atTheEdge("reset-step");
    await applyTransition(stepped.id, (c) => ({
      runAfter: { ...c, currentStep: "collect_receipts" },
      events: [],
    }));
    const movedStep = assessResumeProgress(getRun(stepped.id)!, timerWake() as never);
    expect(movedStep.exhausted).toBe(false);
    expect(movedStep.reasons).toContain("current_step");

    const done = atTheEdge("reset-done");
    await applyTransition(done.id, (c) => ({
      runAfter: {
        ...c,
        steps: { collect_receipts: { name: "collect_receipts", status: "completed", attempts: 1 } },
      },
      events: [],
    }));
    const movedDone = assessResumeProgress(getRun(done.id)!, timerWake() as never);
    expect(movedDone.exhausted).toBe(false);
    expect(movedDone.reasons).toContain("completed_steps");
  });

  it("after a reset the run gets the whole allowance again, not the remainder", () => {
    const run = newSuspendedRun("reset-allowance");
    for (let i = 0; i < MAX_NO_PROGRESS_RESUMES; i++) recordResume(run.id, timerWake());
    // One answered ask, mid-spin.
    expect(recordResume(run.id, askAnsweredWake("ask_mid")).streak).toBe(0);
    // ...and the count starts again from there.
    for (let i = 0; i < MAX_NO_PROGRESS_RESUMES; i++) {
      expect(recordResume(run.id, timerWake()).exhausted).toBe(false);
    }
    expect(assessResumeProgress(getRun(run.id)!, timerWake() as never).exhausted).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Edges that would make the guard wrong rather than merely absent
// ---------------------------------------------------------------------------

describe("what the cap must never do", () => {
  it("never quarantines a run on its first resume", async () => {
    const run = newSuspendedRun("first");
    await suspend(run.id);
    const waitId = armFirstWait(run.id, { kind: "timer" });
    expect((await driveWake(run.id, timerWake(), waitId)).spawned).toBe(true);
    expect(getRun(run.id)?.status).toBe("suspended");
    expect(resumeRecords(run.id)[0]?.reasons).toEqual(["first_resume"]);
  });

  it("gives a run that was in flight before the guard shipped a clean start", () => {
    // Records written by the old code carry no verdict. Counting them as
    // no-progress would quarantine long-running campaigns on the first wake
    // after a deploy -- the one failure that would be both catastrophic and
    // entirely self-inflicted.
    const run = newSuspendedRun("legacy");
    for (let i = 0; i < MAX_NO_PROGRESS_RESUMES * 2; i++) {
      appendRuntimeEvent(run.id, "artifact_resumed", { command: "node", pid: 1 });
    }
    const assessment = assessResumeProgress(getRun(run.id)!, timerWake() as never);
    expect(assessment.priorNoProgressResumes).toBe(0);
    expect(assessment.exhausted).toBe(false);
  });

  it("stands aside rather than guessing when it cannot read the run's history", () => {
    // The guard is on the path every wake of every flow takes. A read that
    // throws must not strand a run whose wait the dispatcher has already
    // consumed, and must certainly not be grounds for giving up on one.
    const run = newSuspendedRun("blind");
    for (let i = 0; i <= MAX_NO_PROGRESS_RESUMES; i++) recordResume(run.id, timerWake());
    expect(assessResumeProgress(getRun(run.id)!, timerWake() as never).exhausted).toBe(true);

    const frozen = getRun(run.id)!;
    getOrchestrationDb().exec("DROP TABLE flow_events");
    const blind = assessResumeProgress(frozen, timerWake() as never);
    expect(blind.exhausted).toBe(false);
    expect(blind.progressed).toBe(true);
    expect(blind.reasons).toEqual(["assessment_unavailable"]);
  });

  it("does not count a wake that was HELD because the artifact was still alive", async () => {
    const run = newSuspendedRun("held");
    await suspend(run.id);
    createWait({
      runId: run.id,
      invocationId: "inv_0",
      matcher: { kind: "timer", at: new Date().toISOString() },
    });
    // Start one resume and leave its process alive.
    await resumeArtifactRun({ runId: run.id, resumeEvent: timerWake() } as never);
    expect(spawns).toHaveLength(1);

    // Twenty more wakes land while it runs. Each is HELD (#458), not resumed.
    for (let i = 0; i < MAX_NO_PROGRESS_RESUMES; i++) {
      await resumeArtifactRun({ runId: run.id, resumeEvent: timerWake() } as never);
    }
    expect(spawns).toHaveLength(1);
    expect(resumeRecords(run.id)).toHaveLength(1);
    expect(getRun(run.id)?.terminalReason).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// The join: the dispatcher is what drives this path in production
// ---------------------------------------------------------------------------

describe("the cap sits on the path the dispatcher actually drives", () => {
  it("records its verdict on the resume the dispatcher asked for", async () => {
    const run = newSuspendedRun("dispatched");
    await suspend(run.id);
    createWait({
      runId: run.id,
      invocationId: "inv_0",
      matcher: { kind: "correlation", id: "corr_1" },
    });
    startDispatcher(makeApi() as never);

    publishEvent({
      type: "ask.completed",
      source: "internal:mediator",
      correlationId: "corr_1",
      payload: { result: { answer: "yes" } },
    });

    for (let i = 0; i < 200 && spawns.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    expect(spawns).toHaveLength(1);
    // The record the counter is derived from is written by the REAL resume
    // path, not by this suite's replay of it.
    const record = resumeRecords(run.id)[0];
    expect(record).toMatchObject({ progressed: true, wake: "ask.completed", streak: 0 });
    expect(typeof record?.at).toBe("number");
  });
});
