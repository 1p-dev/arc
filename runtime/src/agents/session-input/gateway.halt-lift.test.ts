import { afterEach, describe, expect, it, vi } from "vitest";
import { __testing as runTesting, setActiveEmbeddedRun } from "../pi-embedded-runner/runs.js";
import { __testingPendingSteers } from "../steering-pending.js";
import { __testing as gatewayTesting } from "./gateway.js";
import type { QueuedSessionInput } from "./types.js";

const liftSessionHalt = vi.hoisted(() => vi.fn(async () => true));

vi.mock("../../gateway/session-lifecycle-state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/session-lifecycle-state.js")>()),
  liftSessionHalt,
}));

/**
 * Arc lane F review, re-check 2: a halted session woken by something else, a
 * callback say, is running when its manager's message arrives, and the message
 * is steered into that turn. It resumes the session as a message that starts
 * its turn does; whether it may (the manager's own, and not itself halted) is
 * the lift's to decide.
 */

const LEAD = "agent:main:subagent:lead";
const WORKER = "agent:main:subagent:worker";

function queuedInput(input: QueuedSessionInput["payload"]["input"]): QueuedSessionInput {
  return {
    deliveryId: "delivery-1",
    sessionKey: WORKER,
    idempotencyKey: "message-1",
    inputKind: "user",
    payload: { version: 1, input },
    attempts: 0,
    availableAt: 0,
    createdAt: 0,
    updatedAt: 0,
  };
}

const fromLead = queuedInput({
  kind: "user",
  text: "Carry on with the page.",
  // Its sender's turn's origin, as the team chat stamps it (`team-chat/runtime.ts`).
  inputProvenance: { kind: "inter_session", sourceSessionKey: LEAD, sourceTool: "teammate", origin: "operator" },
  teamChat: {
    record: {
      threadId: "thread-1",
      fromAgentId: "main",
      fromSessionKey: LEAD,
      toAgentId: "main",
      toSessionKey: WORKER,
      deliveryMode: "wake",
      direction: "incoming",
    },
  },
});

function runningTurn() {
  setActiveEmbeddedRun(`sid-${WORKER}`, {
    queueMessage: async () => {},
    steerCustom: vi.fn((message) => ({ role: "custom", ...message })),
    steerMessage: vi.fn((message) => message),
    isStreaming: () => true,
    isCompacting: () => false,
    abort: () => {},
  });
}

const steer = (item: QueuedSessionInput) =>
  gatewayTesting.steerQueuedSessionInputIntoActiveRun({
    sessionId: `sid-${WORKER}`,
    sessionKey: WORKER,
    item,
    callbacks: { onDrained: vi.fn(), onLost: vi.fn() },
  });

afterEach(() => {
  runTesting.resetActiveEmbeddedRuns();
  __testingPendingSteers.reset();
  liftSessionHalt.mockClear();
});

describe("a message steered into a running turn and a halt", () => {
  it("asks to lift the halt for the session that sent it", () => {
    runningTurn();
    expect(steer(fromLead)).toBe(true);
    expect(liftSessionHalt).toHaveBeenCalledExactlyOnceWith({
      sessionKey: WORKER,
      from: { sessionKey: LEAD },
      queuedAt: fromLead.createdAt,
    });
  });

  it("asks nothing when the message was not steered", () => {
    expect(steer(fromLead)).toBe(false);
    expect(liftSessionHalt).not.toHaveBeenCalled();
  });

  it("asks nothing for an input that names no sender session", () => {
    runningTurn();
    // Stamped inside, as every steering producer stamps it: an unstamped one is outside and would not join this turn.
    expect(
      steer(
        queuedInput({
          kind: "user",
          text: "a reminder",
          inputProvenance: { kind: "external_user", origin: "operator" },
        }),
      ),
    ).toBe(true);
    expect(liftSessionHalt).not.toHaveBeenCalled();
  });
});
