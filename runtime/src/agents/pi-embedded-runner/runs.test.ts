import { afterEach, describe, expect, it, vi } from "vitest";
import { importFreshModule } from "../../../test/helpers/import-fresh.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "../turn-origin.js";
import {
  __testing,
  abortEmbeddedPiRun,
  abortEmbeddedPiRunFor,
  abortEmbeddedPiRunsExceptAgent,
  areEmbeddedRunOriginsEqual,
  clearActiveEmbeddedRun,
  getActiveEmbeddedRunSnapshot,
  isEmbeddedPiRunSteerEligible,
  listActiveEmbeddedRuns,
  onActiveEmbeddedRunStarted,
  queueEmbeddedPiMessage,
  setActiveEmbeddedRun,
  steerCustomEmbeddedPiMessage,
  updateActiveEmbeddedRunSnapshot,
  waitForActiveEmbeddedRuns,
} from "./runs.js";

type RunHandle = Parameters<typeof setActiveEmbeddedRun>[1];

function createRunHandle(
  overrides: {
    isCompacting?: boolean;
    isStreaming?: boolean;
    abort?: () => void;
    origin?: RunHandle["origin"];
    closedToSteering?: RunHandle["closedToSteering"];
  } = {},
): RunHandle {
  const abort = overrides.abort ?? (() => {});
  return {
    queueMessage: async () => {},
    steerCustom: () => ({}),
    isStreaming: () => overrides.isStreaming ?? true,
    isCompacting: () => overrides.isCompacting ?? false,
    abort,
    origin: overrides.origin,
    ...(overrides.closedToSteering ? { closedToSteering: overrides.closedToSteering } : {}),
  };
}

describe("pi-embedded runner run registry", () => {
  afterEach(() => {
    __testing.resetActiveEmbeddedRuns();
    vi.restoreAllMocks();
  });

  it("aborts only compacting runs in compacting mode", () => {
    const abortCompacting = vi.fn();
    const abortNormal = vi.fn();

    setActiveEmbeddedRun("session-compacting", createRunHandle({ isCompacting: true, abort: abortCompacting }));

    setActiveEmbeddedRun("session-normal", createRunHandle({ abort: abortNormal }));

    const aborted = abortEmbeddedPiRun(undefined, { mode: "compacting" });
    expect(aborted).toBe(true);
    expect(abortCompacting).toHaveBeenCalledTimes(1);
    expect(abortNormal).not.toHaveBeenCalled();
  });

  it("aborts every active run in all mode", () => {
    const abortA = vi.fn();
    const abortB = vi.fn();

    setActiveEmbeddedRun("session-a", createRunHandle({ isCompacting: true, abort: abortA }));

    setActiveEmbeddedRun("session-b", createRunHandle({ abort: abortB }));

    const aborted = abortEmbeddedPiRun(undefined, { mode: "all" });
    expect(aborted).toBe(true);
    expect(abortA).toHaveBeenCalledTimes(1);
    expect(abortB).toHaveBeenCalledTimes(1);
  });

  it("tracks agent ownership and aborts every run except the configured main agent", () => {
    const abortMain = vi.fn();
    const abortWorker = vi.fn();
    const abortUnknown = vi.fn();
    setActiveEmbeddedRun("session-main", createRunHandle({ abort: abortMain }), "agent:owner:webchat:main", "owner");
    setActiveEmbeddedRun(
      "session-worker",
      createRunHandle({ abort: abortWorker }),
      "agent:worker:subagent:one",
      "worker",
    );
    setActiveEmbeddedRun("session-unknown", createRunHandle({ abort: abortUnknown }));

    expect(listActiveEmbeddedRuns()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sessionId: "session-main", agentId: "owner" }),
        expect.objectContaining({ sessionId: "session-worker", agentId: "worker" }),
      ]),
    );
    expect(abortEmbeddedPiRunsExceptAgent("owner")).toEqual(["session-worker", "session-unknown"]);
    expect(abortMain).not.toHaveBeenCalled();
    expect(abortWorker).toHaveBeenCalledTimes(1);
    expect(abortUnknown).toHaveBeenCalledTimes(1);
  });

  it("notifies subscribers when the live run handle becomes available", () => {
    const subscriber = vi.fn();
    const unsubscribe = onActiveEmbeddedRunStarted(subscriber);

    setActiveEmbeddedRun("session-started", createRunHandle(), "agent:worker:subagent:started", "worker");

    expect(subscriber).toHaveBeenCalledWith({
      sessionId: "session-started",
      sessionKey: "agent:worker:subagent:started",
      agentId: "worker",
    });
    unsubscribe();
  });

  it("waits for active runs to drain", async () => {
    vi.useFakeTimers();
    try {
      const handle = createRunHandle();
      setActiveEmbeddedRun("session-a", handle);
      setTimeout(() => {
        clearActiveEmbeddedRun("session-a", handle);
      }, 500);

      const waitPromise = waitForActiveEmbeddedRuns(1_000, { pollMs: 100 });
      await vi.advanceTimersByTimeAsync(500);
      const result = await waitPromise;

      expect(result.drained).toBe(true);
    } finally {
      await vi.runOnlyPendingTimersAsync();
      vi.useRealTimers();
    }
  });

  it("returns drained=false when timeout elapses", async () => {
    vi.useFakeTimers();
    try {
      setActiveEmbeddedRun("session-a", createRunHandle());

      const waitPromise = waitForActiveEmbeddedRuns(1_000, { pollMs: 100 });
      await vi.advanceTimersByTimeAsync(1_000);
      const result = await waitPromise;
      expect(result.drained).toBe(false);
    } finally {
      await vi.runOnlyPendingTimersAsync();
      vi.useRealTimers();
    }
  });

  it("shares active run state across distinct module instances", async () => {
    const runsA = await importFreshModule<typeof import("./runs.js")>(import.meta.url, "./runs.js?scope=shared-a");
    const runsB = await importFreshModule<typeof import("./runs.js")>(import.meta.url, "./runs.js?scope=shared-b");
    const handle = createRunHandle();

    runsA.__testing.resetActiveEmbeddedRuns();
    runsB.__testing.resetActiveEmbeddedRuns();

    try {
      runsA.setActiveEmbeddedRun("session-shared", handle);
      expect(runsB.isEmbeddedPiRunActive("session-shared")).toBe(true);

      runsB.clearActiveEmbeddedRun("session-shared", handle);
      expect(runsA.isEmbeddedPiRunActive("session-shared")).toBe(false);
    } finally {
      runsA.__testing.resetActiveEmbeddedRuns();
      runsB.__testing.resetActiveEmbeddedRuns();
    }
  });

  it("tracks and clears per-session transcript snapshots for active runs", () => {
    const handle = createRunHandle();

    setActiveEmbeddedRun("session-snapshot", handle);
    updateActiveEmbeddedRunSnapshot("session-snapshot", {
      transcriptLeafId: "assistant-1",
      messages: [{ role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 }],
      inFlightPrompt: "keep going",
    });
    expect(getActiveEmbeddedRunSnapshot("session-snapshot")).toEqual({
      transcriptLeafId: "assistant-1",
      messages: [{ role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 }],
      inFlightPrompt: "keep going",
    });

    clearActiveEmbeddedRun("session-snapshot", handle);
    expect(getActiveEmbeddedRunSnapshot("session-snapshot")).toBeUndefined();
  });

  it("allows cut-through steering only for the exact active channel origin", () => {
    const origin = {
      provider: "telegram",
      accountId: "default",
      to: "telegram:123",
      threadId: 7,
    };
    setActiveEmbeddedRun("session-origin", createRunHandle({ origin }));

    expect(
      isEmbeddedPiRunSteerEligible("session-origin", {
        provider: "Telegram",
        accountId: "default",
        to: "telegram:123",
        threadId: "7",
      }),
    ).toBe(true);
    expect(isEmbeddedPiRunSteerEligible("session-origin", { ...origin, to: "telegram:456" })).toBe(false);
    expect(isEmbeddedPiRunSteerEligible("session-origin", { ...origin, provider: "slack" })).toBe(false);
  });

  it("reports the exact reason when a custom steer is rejected", () => {
    const origin = {
      provider: "telegram",
      accountId: "default",
      to: "telegram:123",
    };
    const onRejected = vi.fn();
    setActiveEmbeddedRun("session-rejected-steer", createRunHandle({ origin }));

    expect(
      steerCustomEmbeddedPiMessage(
        "session-rejected-steer",
        { customType: "test", content: "change direction" },
        {
          origin: { ...origin, to: "telegram:456" },
          onRejected,
        },
      ),
    ).toBeNull();
    expect(onRejected).toHaveBeenCalledWith("origin_mismatch");
  });

  it("lets no message join the owner's own turn in a chat another instance opened", () => {
    // That run holds the owner's tools for its one turn (`owner-turn`), so a
    // guest's words must never reach it mid-turn. Refused as an authority
    // refusal, so the steer is not armed for it and becomes a turn of its own.
    setActiveEmbeddedRun(
      "session-owner-turn",
      createRunHandle({ closedToSteering: "owner-turn" }),
      "agent:general:a2a:0123",
    );
    const onRejected = vi.fn();
    expect(
      steerCustomEmbeddedPiMessage(
        "session-owner-turn",
        { customType: "test", content: "a guest's message" },
        { sessionKey: "agent:general:a2a:0123", onRejected },
      ),
    ).toBeNull();
    expect(onRejected).toHaveBeenCalledWith("origin_mismatch");
    expect(queueEmbeddedPiMessage("session-owner-turn", "a guest's message")).toBe(false);

    // THE CONTROL: the same chat's ordinary run takes it.
    setActiveEmbeddedRun("session-guest-turn", createRunHandle(), "agent:general:a2a:0123");
    expect(
      steerCustomEmbeddedPiMessage(
        "session-guest-turn",
        { customType: "test", content: "a guest's message" },
        { sessionKey: "agent:general:a2a:0123" },
      ),
    ).not.toBeNull();
  });

  it("lets no message join a scheduled task's run in an existing chat", () => {
    // The 2026-10-16 shakedown: a teammate's reply steered into a current-chat
    // cron run, which answered the job and then worked on the reply until the
    // job's 60 s timeout cut it off and recorded the job as failed.
    const chatKey = "agent:main:aa:43a9ee85-a7f2-4a0b-bb1d-f10007a2db21";
    setActiveEmbeddedRun("session-scheduled", createRunHandle({ closedToSteering: "scheduled-task" }), chatKey);
    const onRejected = vi.fn();
    expect(
      steerCustomEmbeddedPiMessage(
        "session-scheduled",
        { customType: "test", content: "a teammate's reply" },
        { sessionKey: chatKey, onRejected },
      ),
    ).toBeNull();
    expect(onRejected).toHaveBeenCalledWith("origin_mismatch");
    expect(queueEmbeddedPiMessage("session-scheduled", "the operator's message")).toBe(false);
  });

  it("allows an authorized browser RPC to steer the exact canonical session", () => {
    const activeOrigin = {
      provider: "telegram",
      accountId: "default",
      to: "telegram:123",
    };
    const handle = createRunHandle({ origin: activeOrigin });
    setActiveEmbeddedRun("session-browser-steer", handle, "agent:main:telegram:group:-1000000001");

    expect(
      steerCustomEmbeddedPiMessage(
        "session-browser-steer",
        { customType: "test", content: "change direction" },
        {
          origin: { provider: "webchat" },
          sessionKey: "agent:main:telegram:group:-1000000001",
        },
      ),
    ).not.toBeNull();

    const onRejected = vi.fn();
    expect(
      steerCustomEmbeddedPiMessage(
        "session-browser-steer",
        { customType: "test", content: "wrong session" },
        {
          origin: { provider: "webchat" },
          sessionKey: "agent:other:main",
          onRejected,
        },
      ),
    ).toBeNull();
    expect(onRejected).toHaveBeenCalledWith("origin_mismatch");
  });

  it("fails closed when active-run origin metadata is missing", () => {
    setActiveEmbeddedRun("session-originless", createRunHandle());
    expect(
      isEmbeddedPiRunSteerEligible("session-originless", {
        provider: "telegram",
        to: "telegram:123",
      }),
    ).toBe(false);
    expect(areEmbeddedRunOriginsEqual(undefined, undefined)).toBe(false);
  });
});

// A-1126-08: an inside message is refused by a run that holds an outside origin, so it takes a turn of its own; the
// converse of `outsideMessage`. A run whose origin this process does not hold still takes it.
describe("an inside message and the run's held origin", () => {
  afterEach(() => {
    __testing.resetActiveEmbeddedRuns();
    resetRunTurnOriginsForTest();
  });

  it("is refused by a run that holds an outside origin", () => {
    setActiveEmbeddedRun("sid-outside", { ...createRunHandle(), runId: "run-contact" }, "agent:main:aa:mai", "main");
    const release = holdRunTurnOrigin("run-contact", { origin: "contact", passedOn: true }, "agent:main:aa:mai");
    const onRejected = vi.fn();
    expect(
      steerCustomEmbeddedPiMessage(
        "sid-outside",
        { customType: "player-one.mid_turn_message", content: "deploy", display: false },
        { insideMessage: true, onRejected },
      ),
    ).toBeNull();
    expect(onRejected).toHaveBeenCalledWith("origin_mismatch");
    release();
  });

  it("joins a run that holds an inside origin, or one whose origin is not held here", () => {
    setActiveEmbeddedRun("sid-inside", { ...createRunHandle(), runId: "run-operator" }, "agent:main:aa:mai", "main");
    const release = holdRunTurnOrigin("run-operator", { origin: "operator", passedOn: false }, "agent:main:aa:mai");
    const message = { customType: "player-one.mid_turn_message", content: "and tests", display: false };
    expect(steerCustomEmbeddedPiMessage("sid-inside", message, { insideMessage: true })).not.toBeNull();
    release();
    setActiveEmbeddedRun("sid-unheld", { ...createRunHandle(), runId: "run-unheld" }, "agent:main:aa:other", "main");
    expect(steerCustomEmbeddedPiMessage("sid-unheld", message, { insideMessage: true })).not.toBeNull();
  });
});

// T-0133da574a66: the operator's message that may not join a turn stops it as Stop does, with a reason the runner
// reads, so the turn ends as interrupted rather than failed.
describe("abortEmbeddedPiRunFor", () => {
  afterEach(() => {
    __testing.resetActiveEmbeddedRuns();
  });

  it("stops the run with the reason given, after telling the caller which run is about to stop", () => {
    const order: string[] = [];
    const abort = vi.fn((reason?: unknown) => order.push(`abort:${String((reason as Error).message)}`));
    setActiveEmbeddedRun("s-for", { ...createRunHandle({ abort }), runId: "run-for" }, "agent:main:for");
    const reason = new Error("aborted: superseded");

    const stopped = abortEmbeddedPiRunFor("s-for", reason, (stopping) => order.push(`before:${stopping.runId}`));

    expect(stopped).toEqual({ runId: "run-for", sessionKey: "agent:main:for" });
    expect(abort).toHaveBeenCalledWith(reason);
    expect(order).toEqual(["before:run-for", "abort:aborted: superseded"]);
  });

  it("stops nothing, and calls nothing, when the session has no run going", () => {
    const beforeAbort = vi.fn();
    expect(abortEmbeddedPiRunFor("s-none", new Error("x"), beforeAbort)).toBeUndefined();
    expect(beforeAbort).not.toHaveBeenCalled();
  });
});
