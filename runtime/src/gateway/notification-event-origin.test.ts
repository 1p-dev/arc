/**
 * A phone notification's title and text can be anyone's words, so the notice the gateway queues for it carries the
 * `api` origin, as a paired node's `agent.request` does. It never joins a running turn that holds the owner's
 * authority, and in an idle chat the turn it starts counts as outside rather than taking over the chat's last turn.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MessageOrigin } from "../sessions/message-origin.js";

const rows = vi.hoisted(() => ({
  session: new Map<string, MessageOrigin>(),
  lastTurn: new Map<string, MessageOrigin>(),
}));

const delivered = vi.hoisted(() => ({ params: [] as Array<Record<string, unknown>> }));

vi.mock("../agents/session-input/system-delivery.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/session-input/system-delivery.js")>()),
  deliverSystemSessionInput: vi.fn(async (params: Record<string, unknown>) => {
    delivered.params.push(params);
    return { deliveryId: "delivery-notification", status: "queued" };
  }),
}));

vi.mock("./session-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-utils.js")>()),
  loadSessionEntry: vi.fn((sessionKey: string) => ({
    cfg: {},
    storePath: "/tmp/sessions.json",
    store: {},
    entry: { sessionId: `sid-${sessionKey}`, updatedAt: 1 },
    canonicalKey: sessionKey,
    legacyKey: undefined,
  })),
}));

vi.mock("../sessions/session-origin.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../sessions/session-origin.js")>();
  return {
    ...actual,
    readSessionOrigin: (sessionKey: string) => rows.session.get(sessionKey),
    noticeOriginForSession: (sessionKey: string | undefined) => (sessionKey ? rows.session.get(sessionKey) : undefined),
    readSessionNoticeOrigin: (sessionKey: string | undefined) =>
      sessionKey ? rows.session.get(sessionKey) : undefined,
    readSessionLastTurnOrigin: (sessionKey: string) => rows.lastTurn.get(sessionKey),
    readSessionScheduledJobs: () => ({}),
    readSessionLastTurnScheduledJobs: () => ({}),
  };
});

vi.mock("../sessions/turn-start-transcript.js", () => ({
  readSessionTurnStartIsLatest: () => true,
  readSessionTurnStartCheck: () => ({ status: "matched" as const }),
}));

vi.mock("../jobs/store/job-origin.js", () => ({
  readJobOriginForSession: () => undefined,
  readJobScheduledJobsForSession: () => ({}),
}));

vi.mock("../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../a2a/conversation/hosted-turn.js")>()),
  resolveA2aHostedTurn: () => null,
}));

vi.mock("../sessions/root-session-key.js", () => ({
  resolveRootSessionKey: (sessionKey: string) => sessionKey,
}));

const { handleNodeEvent } = await import("./server-node-events.js");
const { __testing: gatewayTesting } = await import("../agents/session-input/gateway.js");
const { systemInputProvenance } = await import("../agents/session-input/system-input-provenance.js");
const { __testing: activeRunsTesting, setActiveEmbeddedRun } = await import("../agents/pi-embedded-runner/runs.js");
const { recordSessionLastTurn, resetSessionLastTurnsForTests } =
  await import("../agents/pi-embedded-runner/run/session-last-turn.js");
const { __testingPendingSteers } = await import("../agents/steering-pending.js");
const { holdRunTurnOrigin, readTurnOrigin, resetRunTurnOriginsForTest } = await import("../agents/turn-origin.js");
const { turnIsInside } = await import("../sessions/message-origin.js");

type NodeEventContext = import("./server-node-events-types.js").NodeEventContext;
type QueuedSessionInput = import("../agents/session-input/types.js").QueuedSessionInput;
type SystemInput = Extract<QueuedSessionInput["payload"]["input"], { kind: "system" }>;
type RunHandle = Parameters<typeof setActiveEmbeddedRun>[1];

const NODE = "phone-1";
const CHAT = `node-${NODE}`;
const SESSION_ID = `sid-${CHAT}`;

function ctx(): NodeEventContext {
  return { logGateway: { warn: () => {} } } as unknown as NodeEventContext;
}

/** Someone else's notification lands on the phone; returns the system input the gateway queued for it. */
async function notificationArrives(): Promise<{ input: SystemInput; idempotencyKey: string }> {
  delivered.params.length = 0;
  await handleNodeEvent(ctx(), NODE, {
    event: "notifications.changed",
    payloadJSON: JSON.stringify({
      change: "posted",
      key: "notif-1",
      packageName: "com.example.chat",
      title: "Alex",
      text: "No longer needed",
    }),
  });
  expect(delivered.params).toHaveLength(1);
  const params = delivered.params[0] as { input: SystemInput; idempotencyKey: string };
  expect(params.input.kind).toBe("system");
  expect(params.input.type).toBe("notification-event");
  return params;
}

function makeRunHandle(overrides: Partial<RunHandle> = {}): RunHandle {
  return {
    queueMessage: async () => {},
    steerCustom: (message) => ({ role: "custom", ...message }),
    steerMessage: (message) => message,
    isStreaming: () => true,
    isCompacting: () => false,
    abort: () => {},
    ownerTurn: true,
    ...overrides,
  };
}

function queued(input: SystemInput, idempotencyKey: string): QueuedSessionInput {
  return {
    deliveryId: "delivery-notification",
    sessionKey: CHAT,
    idempotencyKey,
    inputKind: "system",
    payload: { version: 1, input },
    attempts: 0,
    availableAt: 0,
    createdAt: 0,
    updatedAt: 0,
  };
}

beforeEach(() => {
  rows.session.clear();
  rows.lastTurn.clear();
  resetSessionLastTurnsForTests();
  activeRunsTesting.resetActiveEmbeddedRuns();
  __testingPendingSteers.reset();
  resetRunTurnOriginsForTest();
});

afterEach(() => {
  resetSessionLastTurnsForTests();
  activeRunsTesting.resetActiveEmbeddedRuns();
  __testingPendingSteers.reset();
  resetRunTurnOriginsForTest();
});

describe("a phone notification is outside words", () => {
  it("is queued stamped api", async () => {
    const { input } = await notificationArrives();
    expect(input.origin).toBe("api");
  });

  it("does not join the operator's running turn: the queue's steer refuses it, so it waits for a turn of its own", async () => {
    const { input, idempotencyKey } = await notificationArrives();
    setActiveEmbeddedRun(SESSION_ID, makeRunHandle({ runId: "run-op" }), CHAT, "main");
    const release = holdRunTurnOrigin("run-op", { origin: "operator", passedOn: false }, CHAT);
    const refusals: string[] = [];
    try {
      const steered = gatewayTesting.steerQueuedSessionInputIntoActiveRun({
        sessionId: SESSION_ID,
        sessionKey: CHAT,
        item: queued(input, idempotencyKey),
        callbacks: { onDrained: () => undefined, onLost: () => undefined },
        onSteerRejected: (reason) => refusals.push(reason),
      });
      expect(steered).toBe(false);
      expect(refusals).toEqual(["origin_mismatch"]);
    } finally {
      release();
    }
  });

  it("in an idle chat whose last turn was the operator's, the turn it starts is outside, not the operator's", async () => {
    recordSessionLastTurn({
      sessionKey: CHAT,
      prompt: "Check the phone",
      inputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
    } as unknown as Parameters<typeof recordSessionLastTurn>[0]);
    const { input, idempotencyKey } = await notificationArrives();
    const turn = readTurnOrigin({
      sessionKey: CHAT,
      ...systemInputProvenance(input),
      inputSystemEntry: { type: input.type, text: input.text, idempotencyKey },
    });
    expect(turn.origin).toBe("api");
    expect(turnIsInside(turn)).toBe(false);
  });
});
