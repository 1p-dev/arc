import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * An armed steer logs once when it is refused and once when it leaves, not once
 * per re-offer, and the line it leaves with names the last refusal.
 *
 * On 2026-10-18 one session on mai held a run that sat registered but not
 * streaming for minutes at a time. Its teammate replies were armed for that run
 * (steering-armed.ts), and every 50 ms sweep re-offered them through
 * `steerEmbeddedPiMessages`, which logged each refusal: 19,038 `[diagnostic]
 * steer batch failed: ... reason=not_streaming` lines in about six hours, all
 * that one session. With the re-offers quiet, the first refusal is the only
 * reason logged, and a steer armed between two runs is first refused
 * no_active_run; the not_streaming refusals that followed were the diagnosis,
 * so the closing line carries `lastRefusal=`. These drive the real steering
 * path, the real run registry and the real armed queue, with the diagnostic
 * logger recorded.
 */

const loggerMocks = vi.hoisted(() => ({ lines: [] as string[] }));

vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../logging/subsystem.js")>();
  const createSubsystemLogger = (subsystem: string): unknown => {
    const record = (message: string) => {
      loggerMocks.lines.push(`[${subsystem}] ${message}`);
    };
    return {
      subsystem,
      isEnabled: () => true,
      trace: record,
      debug: record,
      info: record,
      warn: record,
      error: record,
      fatal: record,
      raw: record,
      child: (name: string) => createSubsystemLogger(`${subsystem}:${name}`),
    };
  };
  return { ...actual, createSubsystemLogger };
});

const { resetDiagnosticStateForTest } = await import("../logging/diagnostic.js");
const { __testing, beginPendingSessionTurn, clearActiveEmbeddedRun, setActiveEmbeddedRun } =
  await import("./pi-embedded-runner/runs.js");
const { signalEmbeddedRunSteerabilityChange } = await import("./pi-embedded-runner/run-steerability-signal.js");
const { __testingArmedSteers, ARMED_STEER_MAX_WAIT_MS } = await import("./steering-armed.js");
const { __testingPendingSteers } = await import("./steering-pending.js");
const { steerIntoActiveRun } = await import("./steering.js");
type EmbeddedPiQueueHandle = import("./pi-embedded-runner/runs.js").EmbeddedPiQueueHandle;
type TeamChatRecord = import("../sessions/team-chat.js").TeamChatRecord;

const SESSION_ID = "session-armed-refusal-log";
const SESSION_KEY = "agent:general:subagent:armed-refusal-log";

const incoming: TeamChatRecord = {
  threadId: "thread-1",
  fromAgentId: "main",
  fromSessionKey: "agent:main:dashboard:parent",
  toAgentId: "general",
  toSessionKey: SESSION_KEY,
  deliveryMode: "wake",
  direction: "incoming",
};

function linesWith(text: string): string[] {
  return loggerMocks.lines.filter((line) => line.includes(text));
}

/** A registered run that is not streaming: the state mai's session sat in. */
function registerWarmingRun(delivered: string[]) {
  let streaming = false;
  const handle: EmbeddedPiQueueHandle = {
    queueMessage: async () => {},
    steerCustom: (message) => {
      delivered.push(message.content);
      return { ...message };
    },
    steerMessage: (message) => message,
    isStreaming: () => streaming,
    isCompacting: () => false,
    abort: () => {},
  };
  setActiveEmbeddedRun(SESSION_ID, handle, SESSION_KEY, "general");
  return {
    handle,
    startStreaming(): void {
      streaming = true;
      // What pi's `agent_start` does through the session subscription.
      signalEmbeddedRunSteerabilityChange(SESSION_ID);
    },
  };
}

function steerReply(text: string, onExpired?: () => void): boolean {
  return steerIntoActiveRun(SESSION_ID, text, {
    source: "inter_session",
    steerId: `steer-${text}`,
    // An inside agent's reply, stamped with its turn's origin as the team chat stamps it (`team-chat/runtime.ts`).
    inputProvenance: { kind: "inter_session", sourceSessionKey: incoming.fromSessionKey, origin: "operator" },
    teamChat: incoming,
    displayText: text,
    nextRun: { sessionKey: SESSION_KEY, ...(onExpired ? { onExpired } : {}) },
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  loggerMocks.lines.length = 0;
  resetDiagnosticStateForTest();
});

afterEach(() => {
  __testingArmedSteers.reset();
  __testingPendingSteers.reset();
  __testing.resetActiveEmbeddedRuns();
  resetDiagnosticStateForTest();
  vi.useRealTimers();
});

describe("an armed steer's log lines", () => {
  it("writes one refusal for a steer that waits a minute on a run that is not streaming, and one line when it enters", () => {
    const delivered: string[] = [];
    const run = registerWarmingRun(delivered);

    expect(steerReply("verdict")).toBe(true);
    expect(__testingArmedSteers.size()).toBe(1);
    vi.advanceTimersByTime(60_000);

    const refusals = linesWith("steer batch failed:");
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toContain("reason=not_streaming");
    expect(delivered).toEqual([]);

    run.startStreaming();
    vi.advanceTimersByTime(1);

    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("verdict");
    const entered = linesWith("armed steer entered a run:");
    expect(entered).toHaveLength(1);
    expect(entered[0]).toContain("steerId=steer-verdict");
    expect(entered[0]).toMatch(/offers=\d+ waitedMs=6000[01] lastRefusal=not_streaming$/u);
    expect(linesWith("steer batch failed:")).toHaveLength(1);
    clearActiveEmbeddedRun(SESSION_ID, run.handle, SESSION_KEY);
  });

  it("writes one refusal and one expiry for a steer no run ever takes", () => {
    const run = registerWarmingRun([]);
    const onExpired = vi.fn();

    expect(steerReply("stranded", onExpired)).toBe(true);
    vi.advanceTimersByTime(ARMED_STEER_MAX_WAIT_MS);

    expect(onExpired).toHaveBeenCalledTimes(1);
    expect(linesWith("steer batch failed:")).toHaveLength(1);
    const expired = linesWith("armed steer expired:");
    expect(expired).toHaveLength(1);
    expect(expired[0]).toContain("reason=max_wait");
    expect(expired[0]).toContain(`waitedMs=${ARMED_STEER_MAX_WAIT_MS}`);
    expect(expired[0]).toContain("lastRefusal=not_streaming");
    clearActiveEmbeddedRun(SESSION_ID, run.handle, SESSION_KEY);
  });

  it("names the later refusal when a steer armed between runs is then refused by a run that never streams", () => {
    // Between two turns: a turn is dispatched on the lane, no run registered yet.
    const releaseTurn = beginPendingSessionTurn(SESSION_KEY);
    const onExpired = vi.fn();

    expect(steerReply("between", onExpired)).toBe(true);
    const refusals = linesWith("steer batch failed:");
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toContain("reason=no_active_run");

    const run = registerWarmingRun([]);
    releaseTurn();
    vi.advanceTimersByTime(ARMED_STEER_MAX_WAIT_MS);

    expect(onExpired).toHaveBeenCalledTimes(1);
    expect(linesWith("steer batch failed:")).toHaveLength(1);
    const expired = linesWith("armed steer expired:");
    expect(expired).toHaveLength(1);
    expect(expired[0]).toContain("reason=max_wait");
    expect(expired[0]).toContain("lastRefusal=not_streaming");
    clearActiveEmbeddedRun(SESSION_ID, run.handle, SESSION_KEY);
  });
});
