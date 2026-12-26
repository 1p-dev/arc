import {
  computerWaitDeadline,
  computerWaitEndedText,
  setSessionWaitingForComputer,
} from "../../agents/session-input/computer-wait.js";
import type { QueuedSessionInput, SessionInputStreamGateDecision } from "../../agents/session-input/types.js";
import { AcpRuntimeError } from "../runtime/errors.js";
import type { AcpRuntime } from "../runtime/types.js";

/** A paired computer a session runs on that is not connected now, and how to hear it connect. */
export type AbsentComputer = {
  nodeId: string;
  computerName: string;
  waitForConnected: NonNullable<AcpRuntime["waitForComputerConnected"]>;
};

/** How long one wait lasts before the queue asks again, so a session moved to another computer is noticed. */
const RECHECK_MS = 5 * 60_000;

/**
 * What the input queue does with the first input of a session whose computer is away: it waits for the computer
 * (`agents/session-input/computer-wait.ts` has the limits). "Granted" only means "ask the gate again".
 *
 * A consume-on-claim input whose time is over goes on to its turn. The turn fails at once, and its own reporting tells
 * the session's lead (`agents/acp-restart-relay.ts`).
 */
export function decideAbsentComputerWait(params: {
  item: QueuedSessionInput;
  computer: AbsentComputer;
  /** Shows the wait on the session's row; the returned function takes it off. */
  showWaiting: (statusLine: string) => Promise<() => Promise<void>>;
  now?: () => number;
}): SessionInputStreamGateDecision {
  const { item, computer } = params;
  const now = params.now ?? Date.now;
  const deadline = computerWaitDeadline(item, now());
  const ended = (row: QueuedSessionInput) =>
    new AcpRuntimeError("ACP_TURN_FAILED", computerWaitEndedText(row, computer.computerName));
  if (item.payload.consumeOnClaim && deadline <= now()) {
    return { kind: "proceed" };
  }
  return {
    kind: "wait",
    computer: {
      name: computer.computerName,
      overdue: (row) => (computerWaitDeadline(row, now()) <= now() ? ended(row) : undefined),
    },
    wait: async (signal) => {
      const remainingMs = deadline - now();
      if (remainingMs > 0) {
        setSessionWaitingForComputer(item.sessionKey, true);
        const stopShowing = await params.showWaiting(`Waiting for ${computer.computerName} to connect`);
        try {
          const connected = await computer.waitForConnected(computer.nodeId, {
            timeoutMs: Math.min(remainingMs, RECHECK_MS),
            signal,
          });
          if (signal.aborted) {
            return { outcome: "aborted" };
          }
          if (connected || item.payload.consumeOnClaim || now() < deadline) {
            return { outcome: "granted" };
          }
        } finally {
          setSessionWaitingForComputer(item.sessionKey, false);
          await stopShowing();
        }
      }
      return { outcome: "timeout", error: ended(item) };
    },
  };
}
