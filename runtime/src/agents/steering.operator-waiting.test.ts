import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { enqueueCommandInLane, resetAllLanes } from "../process/command-queue.js";
import type { TeamChatRecord } from "../sessions/team-chat.js";
import { resolveSessionLane } from "./pi-embedded-runner/lanes.js";
import {
  __testing,
  type EmbeddedPiQueueHandle,
  type EmbeddedSteerRejectReason,
  setActiveEmbeddedRun,
} from "./pi-embedded-runner/runs.js";
import { __testingArmedSteers } from "./steering-armed.js";
import { __testingPendingSteers } from "./steering-pending.js";
import { steerIntoActiveRun } from "./steering.js";

/**
 * #224b, the 12:08 case (mai, 24 Nov 2026): the operator's first message came
 * 1.4 s after a turn started and before it streamed, so its steer was refused
 * and it queued as a run of its own. Five later messages were then steered into
 * the running turn and answered first; the first waited 105 s and ran last.
 *
 * While the operator's own message waits in a chat's lane, nothing is steered
 * into the running turn ahead of it: a teammate's message, a notice, or the
 * operator's own later message. Each falls back to its place behind it. These
 * drive the real steering path, run registry, armed queue and command queue.
 */

const SESSION_ID = "session-operator-waiting";
const SESSION_KEY = "agent:main:main";

const teammate: TeamChatRecord = {
  threadId: "thread-1",
  fromAgentId: "arc-manager",
  fromSessionKey: "agent:arc-manager:main",
  toAgentId: "main",
  toSessionKey: SESSION_KEY,
  deliveryMode: "wake",
  direction: "incoming",
};

let delivered: string[];
let endRunning: (() => void) | undefined;
let endOperator: (() => void) | undefined;
let operatorStarted: boolean;

function registerStreamingRun(): void {
  const handle: EmbeddedPiQueueHandle = {
    queueMessage: async () => {},
    steerCustom: (message) => {
      delivered.push(String(message.content));
      return { ...message };
    },
    steerMessage: (message) => message,
    isStreaming: () => true,
    isCompacting: () => false,
    abort: () => {},
  };
  setActiveEmbeddedRun(SESSION_ID, handle, SESSION_KEY, "main");
}

/** The chat's lane: the running turn, then a waiting run, marked operator or not, as the runner marks it. */
function queueInChat(opts: { operator: boolean }): void {
  const lane = resolveSessionLane(SESSION_KEY);
  void enqueueCommandInLane(lane, () => new Promise<void>((resolve) => (endRunning = resolve)));
  void enqueueCommandInLane(
    lane,
    () =>
      new Promise<void>((resolve) => {
        operatorStarted = true;
        endOperator = resolve;
      }),
    { operator: opts.operator },
  );
}

function steer(
  text: string,
  source: "user" | "inter_session",
  opts: { nextRun?: boolean; onArmed?: () => void } = {},
): { pushed: boolean; refused: EmbeddedSteerRejectReason[] } {
  const refused: EmbeddedSteerRejectReason[] = [];
  const pushed = steerIntoActiveRun(SESSION_ID, text, {
    source,
    sessionKey: SESSION_KEY,
    displayText: text,
    ...(source === "inter_session" ? { teamChat: teammate } : {}),
    // Each stamped as production stamps it, inside: the operator's own message and a teammate's from an inside turn
    // (#208: a steer with no inside stamp is outside, and queues as a turn of its own).
    inputProvenance:
      source === "inter_session"
        ? {
            kind: "inter_session",
            sourceSessionKey: teammate.fromSessionKey,
            sourceTool: "teammate",
            origin: "operator",
          }
        : { kind: "external_user", origin: "operator" },
    onRejected: (reason) => refused.push(reason),
    ...(opts.nextRun ? { nextRun: { sessionKey: SESSION_KEY, onArmed: opts.onArmed } } : {}),
  });
  return { pushed, refused };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

beforeEach(() => {
  resetAllLanes();
  delivered = [];
  operatorStarted = false;
  endOperator = undefined;
  registerStreamingRun();
});

afterEach(async () => {
  endRunning?.();
  await settle();
  endOperator?.();
  await settle();
  __testingArmedSteers.reset();
  __testingPendingSteers.reset();
  __testing.resetActiveEmbeddedRuns();
  resetAllLanes();
});

describe("a steer while the operator's message waits in the chat (#224b)", () => {
  it("steers nothing into the running turn ahead of it: not a teammate's message, nor the operator's later one", async () => {
    queueInChat({ operator: true });
    await settle();
    expect(steer("a teammate's reply", "inter_session")).toEqual({ pushed: false, refused: ["operator_waiting"] });
    expect(steer("the operator's second message", "user")).toEqual({ pushed: false, refused: ["operator_waiting"] });
    expect(delivered).toEqual([]);
  });

  it("holds a steer that may wait for the next run, which is the operator's", async () => {
    queueInChat({ operator: true });
    await settle();
    let armed = false;
    expect(steer("a teammate's reply", "inter_session", { nextRun: true, onArmed: () => (armed = true) })).toEqual({
      pushed: true,
      refused: ["operator_waiting"],
    });
    expect(armed).toBe(true);
    expect(delivered).toEqual([]);
  });

  it("steers as before once the operator's run has started", async () => {
    queueInChat({ operator: true });
    await settle();
    endRunning?.();
    await settle();
    expect(operatorStarted).toBe(true);
    expect(steer("a teammate's reply", "inter_session").pushed).toBe(true);
    expect(delivered).toHaveLength(1);
  });

  it("steers as before when only an agent's run waits in the chat", async () => {
    queueInChat({ operator: false });
    await settle();
    expect(steer("a teammate's reply", "inter_session")).toEqual({ pushed: true, refused: [] });
  });
});
