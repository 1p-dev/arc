/**
 * A passthrough run's lifecycle must not put sessions.changed on operator sockets.
 *
 * After the publisher guard (5759d1acd) and the two transcript/lifecycle fan-out
 * guards in server.impl.ts (0ba7b4925), a capture on mai still showed exactly
 * TWO sessions.changed frames per passthrough call, both carrying the call's own
 * key. Two frames is a run lifecycle -- start and end -- and the emitter is the
 * lifecycle broadcast at the tail of the agent event handler in server-chat.ts,
 * which sits outside the isPassthroughRun gate that already silences the
 * agent/chat streams for these runs.
 *
 * This drives the REAL handler with a lifecycle start+end for a passthrough key
 * and an ordinary key in the same run and counts frames per key. The ordinary
 * key must broadcast before the passthrough zero is allowed to mean anything:
 * a fixture that never reached the emitter would make both zero and pass.
 *
 * Scope, stated plainly because a narrower test once read as a wider one: this
 * proves suppression at THIS emitter only. The emit-site-agnostic check -- what
 * a subscribed operator socket actually receives across every site -- is the
 * live ws capture, which is the measurement the operator sees. Against the
 * committed code this fails with passthrough=2, the number that capture saw.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { noteRunQueued, resetQueuedRunsForTest } from "../agents/pi-embedded-runner/queued-runs.js";
import { loadConfig } from "../config/config.js";
import { resetAgentRunContextForTest } from "../infra/agent-events.js";
import { resolveSentryVisibility } from "../infra/sentry-visibility.js";

const persistGatewaySessionLifecycleEventMock = vi.fn();

vi.mock("./session-lifecycle-state.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./session-lifecycle-state.js")>();
  return {
    ...actual,
    persistGatewaySessionLifecycleEvent: (...args: unknown[]) => persistGatewaySessionLifecycleEventMock(...args),
  };
});

vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  loadConfig: vi.fn(() => ({})),
}));

vi.mock("../agents/subagent-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/subagent-registry.js")>()),
  // The registry knows the helper's spawner; nothing else in this test spawns.
  resolveRequesterForChildSession: (key: string) =>
    key === "agent:general:subagent:a2a-helper" ? { requesterSessionKey: "agent:main:aa:lead" } : null,
}));
vi.mock("./session-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-utils.js")>()),
  // A team-chat helper's store entry names its spawner; nothing else here has an entry.
  loadSessionEntry: (key: string) =>
    key === "agent:general:subagent:a2a-teammate"
      ? { entry: { spawnedBy: "agent:main:aa:lead-two" } }
      : key === "agent:main:halted-worker"
        ? // A halt recorded at 900 on the run that began at 800.
          { entry: { haltedAt: 900, startedAt: 800 } }
        : { entry: undefined },
}));
vi.mock("../infra/sentry-visibility.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/sentry-visibility.js")>()),
  resolveSentryVisibility: vi.fn(() => ({ showOk: false, showAlerts: true, useIndicator: true })),
}));

import {
  createAgentEventHandler,
  createChatRunState,
  createSessionEventSubscriberRegistry,
  createToolEventRecipientRegistry,
} from "./server-chat.js";

const NORMAL_KEY = "agent:main:main";
// The key the `loadSessionEntry` mock above gives a halt.
const HALTED_KEY = "agent:main:halted-worker";
const PASSTHROUGH_KEY = "agent:passthrough:openai:probe";
// The operator's own passthrough chat: the `aa` scope, which only the chat UI
// mints. It is listed and opened, so its lifecycle is not noise.
const OPERATOR_KEY = "agent:passthrough:aa:614f32bc-40aa";

describe("agent-event handler: lifecycle sessions.changed fan-out", () => {
  beforeEach(() => {
    vi.mocked(loadConfig).mockReturnValue({});
    vi.mocked(resolveSentryVisibility).mockReturnValue({
      showOk: false,
      showAlerts: true,
      useIndicator: true,
    });
    persistGatewaySessionLifecycleEventMock.mockReset().mockResolvedValue(undefined);
    resetAgentRunContextForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("emits start+end for an ordinary run and for the operator's passthrough chat, zero for an internal one", () => {
    const broadcast = vi.fn();
    const broadcastToConnIds = vi.fn();
    const sessionEventSubscribers = createSessionEventSubscriberRegistry();
    // One operator socket subscribed to session events, as sessions.subscribe does.
    sessionEventSubscribers.subscribe("conn-operator");

    const handler = createAgentEventHandler({
      broadcast,
      broadcastToConnIds,
      nodeSendToSession: vi.fn(),
      agentRunSeq: new Map<string, number>(),
      chatRunState: createChatRunState(),
      resolveSessionKeyForRun: () => undefined,
      clearAgentRunContext: vi.fn(),
      toolEventRecipients: createToolEventRecipientRegistry(),
      sessionEventSubscribers,
    });

    // Identical drive for both keys: a full lifecycle, start then end. Only the
    // session key differs, and it is carried on the event itself so the handler
    // resolves it the same way for both.
    const drive = (runId: string, sessionKey: string) => {
      handler({ runId, seq: 1, stream: "lifecycle", ts: Date.now(), sessionKey, data: { phase: "start" } });
      handler({ runId, seq: 2, stream: "lifecycle", ts: Date.now(), sessionKey, data: { phase: "end" } });
    };
    drive("run-passthrough", PASSTHROUGH_KEY);
    drive("run-operator", OPERATOR_KEY);
    drive("run-normal", NORMAL_KEY);

    const sessionsChanged = broadcastToConnIds.mock.calls
      .filter(([event]) => event === "sessions.changed")
      .map(([, payload]) => (payload as { sessionKey?: string }).sessionKey);

    const normal = sessionsChanged.filter((key) => key === NORMAL_KEY).length;
    const passthrough = sessionsChanged.filter((key) => key === PASSTHROUGH_KEY).length;
    const operator = sessionsChanged.filter((key) => key === OPERATOR_KEY).length;

    // The ordinary run proves the lifecycle fan-out is live and the fixture
    // reaches it. Two frames: start and end.
    expect(normal, "ordinary run must broadcast its lifecycle").toBe(2);
    // The capture on mai saw exactly 2 of these per passthrough call. Zero.
    expect(passthrough, "an internal passthrough run must send no sessions.changed").toBe(0);
    // Same handler, same drive, same agent; only the scope segment differs. Two
    // frames, start and end, exactly as the ordinary run gets.
    expect(operator, "the operator's own passthrough chat must broadcast its lifecycle").toBe(2);
  });

  it("reads a late error from the run a halt cut as a stop in its frame, and any other error as failed", () => {
    const broadcastToConnIds = vi.fn();
    const sessionEventSubscribers = createSessionEventSubscriberRegistry();
    sessionEventSubscribers.subscribe("conn-operator");
    const handler = createAgentEventHandler({
      broadcast: vi.fn(),
      broadcastToConnIds,
      nodeSendToSession: vi.fn(),
      agentRunSeq: new Map<string, number>(),
      chatRunState: createChatRunState(),
      resolveSessionKeyForRun: () => undefined,
      clearAgentRunContext: vi.fn(),
      toolEventRecipients: createToolEventRecipientRegistry(),
      sessionEventSubscribers,
    });
    const errorFrameStatus = (runId: string, sessionKey: string) => {
      handler({
        runId,
        seq: 1,
        stream: "lifecycle",
        ts: 1_150,
        sessionKey,
        data: { phase: "error", endedAt: 1_100 },
      });
      const frame = broadcastToConnIds.mock.calls
        .filter(([event]) => event === "sessions.changed")
        .map(([, payload]) => payload as { sessionKey?: string; phase?: string; status?: string })
        .find((candidate) => candidate.sessionKey === sessionKey && candidate.phase === "error");
      return frame?.status;
    };

    // The halted row's own run began before the halt and ended after it.
    expect(errorFrameStatus("run-cut", HALTED_KEY)).toBe("killed");
    // No halt on the row: a real failure.
    expect(errorFrameStatus("run-real", NORMAL_KEY)).toBe("failed");
  });

  it("a spawned helper's start and end frames name the chat that spawned it", () => {
    const broadcastToConnIds = vi.fn();
    const sessionEventSubscribers = createSessionEventSubscriberRegistry();
    sessionEventSubscribers.subscribe("conn-operator");
    const handler = createAgentEventHandler({
      broadcast: vi.fn(),
      broadcastToConnIds,
      nodeSendToSession: vi.fn(),
      agentRunSeq: new Map<string, number>(),
      chatRunState: createChatRunState(),
      resolveSessionKeyForRun: () => undefined,
      clearAgentRunContext: vi.fn(),
      toolEventRecipients: createToolEventRecipientRegistry(),
      sessionEventSubscribers,
    });
    const helper = "agent:general:subagent:a2a-helper";
    handler({
      runId: "run-helper",
      seq: 1,
      stream: "lifecycle",
      ts: Date.now(),
      sessionKey: helper,
      data: { phase: "start" },
    });
    handler({
      runId: "run-helper",
      seq: 2,
      stream: "lifecycle",
      ts: Date.now(),
      sessionKey: helper,
      data: { phase: "end" },
    });
    const frames = broadcastToConnIds.mock.calls
      .filter(([event]) => event === "sessions.changed")
      .map(([, payload]) => payload as { sessionKey?: string; phase?: string; parentSessionKey?: string });
    expect(frames.map((frame) => [frame.phase, frame.parentSessionKey])).toEqual([
      ["start", "agent:main:aa:lead"],
      ["end", "agent:main:aa:lead"],
    ]);
    // A team-chat helper never enters the registry: its store entry's
    // spawner is the parent (mai probe 2026-09-16, round two).
    const teammate = "agent:general:subagent:a2a-teammate";
    handler({
      runId: "run-a2a",
      seq: 1,
      stream: "lifecycle",
      ts: Date.now(),
      sessionKey: teammate,
      data: { phase: "start" },
    });
    const a2aStart = broadcastToConnIds.mock.calls
      .filter(
        ([event, payload]) =>
          event === "sessions.changed" && (payload as { sessionKey?: string }).sessionKey === teammate,
      )
      .map(([, payload]) => (payload as { parentSessionKey?: string }).parentSessionKey);
    expect(a2aStart).toEqual(["agent:main:aa:lead-two"]);
  });

  // Protocol test 3: a turn that waited 82 s on `main` behind four other runs
  // read as idle once the 20 s accept marker lapsed.
  it("shows a turn waiting in a lane as queued, live and in every later frame while it waits", () => {
    const broadcastToConnIds = vi.fn();
    const sessionEventSubscribers = createSessionEventSubscriberRegistry();
    sessionEventSubscribers.subscribe("conn-operator");
    const handler = createAgentEventHandler({
      broadcast: vi.fn(),
      broadcastToConnIds,
      nodeSendToSession: vi.fn(),
      agentRunSeq: new Map<string, number>(),
      chatRunState: createChatRunState(),
      resolveSessionKeyForRun: () => undefined,
      clearAgentRunContext: vi.fn(),
      toolEventRecipients: createToolEventRecipientRegistry(),
      sessionEventSubscribers,
    });
    const frames = () =>
      broadcastToConnIds.mock.calls
        .filter(
          ([event, payload]) =>
            event === "sessions.changed" && (payload as { sessionKey?: string }).sessionKey === NORMAL_KEY,
        )
        .map(
          ([, payload]) => payload as { phase?: string; status?: string | null; sessionActivity?: { state?: string } },
        );

    handler({
      runId: "run-first",
      seq: 1,
      stream: "lifecycle",
      ts: Date.now(),
      sessionKey: NORMAL_KEY,
      data: { phase: "start" },
    });
    noteRunQueued({
      runId: "run-waiting",
      sessionKey: NORMAL_KEY,
      lane: "main",
      info: { queuedAhead: 3, activeCount: 4, current: () => ({ queuedAhead: 3, activeCount: 4 }) },
    });
    handler({
      runId: "run-waiting",
      seq: 1,
      stream: "lifecycle",
      ts: Date.now(),
      sessionKey: NORMAL_KEY,
      data: { phase: "queued", lane: "main", queuedAhead: 3, activeCount: 4 },
    });
    handler({
      runId: "run-first",
      seq: 2,
      stream: "lifecycle",
      ts: Date.now(),
      sessionKey: NORMAL_KEY,
      data: { phase: "end" },
    });
    try {
      expect(frames().map((frame) => [frame.phase, frame.status, frame.sessionActivity?.state])).toEqual([
        ["start", "running", "running"],
        ["queued", "running", "queued"],
        // The first turn ended, but the next one is still waiting: not done.
        ["end", "running", "queued"],
      ]);
    } finally {
      resetQueuedRunsForTest();
    }
  });
});
