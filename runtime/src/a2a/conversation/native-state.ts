/**
 * What sections 03, 05 and 06 are told about an A2A conversation, and how.
 *
 * ONE NATIVE VOCABULARY, NO SDK TYPES. Everything here is Player One's own: a file
 * transfer, a job bridge or a flow reads a state and a reason, never a protocol
 * object. That is the boundary `docs/architecture.md` draws, and it is also what
 * lets chunk A be complete before a transport exists.
 *
 * TRUTHFUL, INCLUDING WHEN WE DO NOT KNOW. `uncertain` is a state of its own
 * because a send whose response was lost may or may not have been accepted, and
 * `docs/conversations.md` forbids declaring success from an HTTP write. A caller
 * that cannot tell the difference reconciles by asking the peer, never by
 * retrying blind.
 *
 * OBSERVERS ARE PASSIVE, AND THAT IS THE POINT. `sections/02-conversations.md`
 * asks 02 for a transfer-notice channel "that does not wake agents for every
 * transport fragment/receipt". Nothing in this module delivers session input;
 * the ONE path that wakes an agent is `ingress.ts`, and only for a return input.
 * A subscriber that needs the agent to act says so through its own typed system
 * entry, deliberately, once.
 *
 * A THROWING OBSERVER NEVER BREAKS A CONVERSATION. Notification is best-effort
 * and each subscriber is isolated: a section that fails to render a notice must
 * not be able to stop a message being delivered. That covers a handler that
 * REJECTS as well as one that throws, and neither is awaited -- fan-out runs on
 * the path that answers the peer, so a subscriber's own work never holds that
 * answer up. A subscriber doing something slow SYNCHRONOUSLY still does, and
 * nothing here can prevent that; its work belongs behind its own await.
 */

import { createSubsystemLogger, type SubsystemLogger } from "../../logging/subsystem.js";
import type { A2aTaskArtifact } from "../transport/types.js";
import type { A2aPublicTaskState } from "./task-state.js";

/**
 * Why an exchange could not happen, in one vocabulary three sections share.
 *
 * Deliberately overlaps `contract.ts`'s import-unavailable reasons rather than
 * renaming them: the roster, the management tool and the Connections page
 * already speak those tokens, and an exchange refused for the same cause should
 * say the same word.
 */
export type A2aExchangeRefusal =
  | "grant_revoked"
  | "grant_pending"
  | "no_transport"
  | "not_imported"
  | "unmapped"
  | "unknown_grant"
  | "unknown_publication"
  | "unknown_peer"
  /** The return path was handed a context this instance has no row for. */
  | "unknown_context"
  /** The conversation's chat has been deleted. A late message cannot recreate it. */
  | "chat_deleted"
  /**
   * The conversation's recorded destination cannot be read.
   *
   * The route is frozen when a conversation opens and is never rewritten, so
   * an unreadable one is a corrupt or half-written row rather than a chat with
   * nowhere to answer. Refused, because the alternative is a turn that runs and
   * answers into the dashboard while the person waiting is on a channel.
   */
  | "return_route_unreadable"
  /**
   * The conversation's local agent is not registered, or is not authorized for
   * its chat. The chat itself is intact, so this is refused and NOT terminal:
   * a registration that comes back makes the conversation usable again, and
   * ending it here would destroy a live conversation over a config reload.
   */
  | "unknown_target"
  /**
   * The peer sent more inline text than a turn may carry.
   *
   * A refusal the peer can act on by sending less or sending a file, and not a
   * failure of the conversation: the limit is `INLINE_USER_TURN_LIMIT_BYTES`,
   * which every local turn is held to as well.
   */
  | "message_too_large"
  /**
   * The projection left nothing of an outbound message, so none was sent.
   *
   * OUTBOUND ONLY, and a refusal rather than a silent drop: a message whose
   * whole content was local framing or was redacted away is a message the
   * sender believes they sent. A peer can never receive this cause -- nothing
   * left this instance for it to answer -- which is why it collapses on the
   * wire with everything else a peer may not learn.
   */
  | "nothing_to_send"
  /**
   * The message carried files and they could not be offered, so NOTHING was sent.
   *
   * OUTBOUND ONLY, like the one above. A message that crossed having quietly
   * lost its attachment is the success `docs/files.md` forbids a sender from
   * reporting, so the person is told and the words stay with them. The detail is
   * a transfer refusal token.
   */
  | "files_not_offered"
  /**
   * The agent is reachable and this WAY IN is not built.
   *
   * After the flip a direct chat carries a turn to an imported agent and the
   * answer comes back, so `no_transport` became a lie everywhere else: the
   * teammate tool and the `agent` method (channels, flows, cron, webhooks)
   * still have nowhere to send one, because everything after
   * `resolveAgentChatTarget` addresses a LOCAL target session and an imported
   * agent has none. A person told "this instance cannot reach it" would go
   * looking for a broken connection; the connection is fine.
   */
  | "direct_chat_only"
  /**
   * A conversation the PEER started, from the side that did not start it.
   *
   * The hosting instance can answer what a peer sends and cannot yet begin a
   * message of its own: that needs the requester's return origin, recorded on
   * the grant in the signed pairing request and disclosed in the approval. A
   * person typing into the hosted chat must be told so, because the two silent
   * alternatives are both worse -- a local turn nobody on the other side ever
   * sees, or those words reaching the peer inside the AGENT's next projected
   * reply, attributed to the agent.
   */
  | "no_return_channel"
  /**
   * The peer is approved and has spent what this grant may spend.
   *
   * A human approved a peer to talk to an agent, which is not the same as
   * approving it to spend the host's model budget, storage and open streams
   * without bound. Its own token rather than a collapse onto `unknown_context`:
   * the peer already holds a grant, so it is no existence oracle, and it is a
   * refusal the importer can show to its person and act on by waiting.
   */
  | "grant_budget_exceeded"
  | "peer_unreachable"
  | "peer_refused"
  | "wire_version_unsupported"
  /** The exchange ran past the causal-chain bound. Refused, never dropped. */
  | "hop_limit_exceeded";

/**
 * The state of one exchange: one message going one way.
 *
 * `delivered` means this instance has durable evidence -- the receiving queue
 * accepted it, or the peer acknowledged it. `accepted` is the weaker claim that
 * the peer took the request.
 */
export type A2aExchangeState =
  | { status: "pending" }
  | { status: "accepted"; peerTaskId?: string; taskState?: A2aPublicTaskState }
  | { status: "delivered"; deliveryId?: string }
  | { status: "duplicate"; deliveryId?: string }
  | { status: "uncertain"; detail: string; peerTaskId?: string }
  | { status: "refused"; reason: A2aExchangeRefusal; detail?: string }
  | { status: "failed"; reason: A2aExchangeRefusal; attempts: number; detail?: string };

/** Everything a subscriber needs to place an exchange without a second lookup. */
export type A2aExchangeStateUpdate = {
  grantId: string;
  contextKey: string;
  /** The local chat this conversation belongs to, when there is one. */
  localSessionKey?: string;
  /** The idempotency key of the message this state is about. */
  correlationKey: string;
  state: A2aExchangeState;
  atMs: number;
};

export type A2aTaskStateUpdate = {
  grantId: string;
  contextKey: string;
  taskKey: string;
  localSessionKey?: string;
  state: A2aPublicTaskState;
  /** True once we have asked the peer to cancel, whatever it has answered. */
  cancelRequested: boolean;
  /**
   * How many conversational messages this instance sent the peer for this task.
   *
   * Zero on a `completed` task is a LEGITIMATE outcome -- an agent may end a
   * turn with a tool call and no text -- so it is a count and not an error. It
   * is reported because it was also the signature of a defect that hid for a
   * day: the projection answered null for every transcript row, every task
   * settled `completed`, and no other observable said a word. "Completed,
   * nothing sent" should be visible without counting hop chains.
   */
  projectedMessages?: number;
  atMs: number;
};

/**
 * An artifact the peer offered.
 *
 * Section 03 owns everything after this: authorisation, download, integrity,
 * storage admission and the attachment it produces. This is the notification
 * that one exists, and it carries no bytes and no local path.
 *
 * THE OFFER'S OWN FIELDS ARE THE TRANSPORT'S, not a second copy of them.
 * `A2aTaskArtifact` is what the streamed frame and the polled task both produce,
 * and a notice that restated those fields would be free to drift from the two
 * readers that fill it -- which is precisely how a receiver ends up admitting
 * storage against a length that came from somewhere else.
 */
export type A2aArtifactNotice = {
  grantId: string;
  contextKey: string;
  taskKey: string;
  localSessionKey?: string;
  atMs: number;
  /**
   * The delivery key of the user turn the artifact's MESSAGE became, and only when one was delivered.
   *
   * A person's message carries its files as parts, and the chat is told about
   * them by entries that belong beneath that message. The message's row is
   * written when its turn starts, so whoever writes those entries needs to know
   * which row to wait for, and whether one is coming at all: files with no
   * words deliver no turn, and an artifact on a reply stream has no message of
   * its own here. Absent in both of those cases, and then nothing waits.
   */
  deliveredMessageKey?: string;
} & A2aTaskArtifact;

/**
 * A handler may be `async`, so its failures arrive as a rejected promise.
 *
 * Declaring the return type as `void` never stopped anyone writing one: an
 * `async` function is assignable to a `() => void` signature, so a section
 * whose observer threw after its first `await` produced an unhandled rejection
 * with nothing naming which observer produced it -- the exact failure this
 * module's own header says it prevents, arriving through the one door the type
 * left open. `void | Promise<void>` makes the shape the code has to handle
 * visible in the shape callers are allowed to write.
 */
export type A2aObserverHandler<T> = (update: T) => void | Promise<void>;

export type A2aConversationObserver = {
  /** A name, so a failing observer can be attributed in a log. */
  id: string;
  onExchangeState?: A2aObserverHandler<A2aExchangeStateUpdate>;
  onTaskState?: A2aObserverHandler<A2aTaskStateUpdate>;
  onArtifact?: A2aObserverHandler<A2aArtifactNotice>;
};

const observers = new Map<string, A2aConversationObserver>();

/**
 * Subscribe. Returns the unsubscribe, which a caller keeps.
 *
 * Registering twice under one id replaces the first, which is what makes a hot
 * reload idempotent instead of accumulating listeners.
 */
export function registerA2aConversationObserver(observer: A2aConversationObserver): () => void {
  observers.set(observer.id, observer);
  return () => {
    if (observers.get(observer.id) === observer) {
      observers.delete(observer.id);
    }
  };
}

/** For a test, and for a boot that rebuilds the set. */
export function clearA2aConversationObservers(): void {
  observers.clear();
}

export type A2aObserverFailureLogger = (message: string) => void;

// Built on first use, never at module scope: nothing at import time does work
// that can fail, which is the boot rule in `dev-skills/router-coding`.
let subsystem: SubsystemLogger | null = null;
let logObserverFailure: A2aObserverFailureLogger | null = null;

/**
 * An observer's failure is caught here, so it gets a line.
 *
 * A swallowed error with no record is the shape a diagnosis cannot recover
 * from: the conversation carries on correctly and the section that failed to
 * render its notice looks like it was never told.
 */
export function setA2aObserverFailureLogger(logger: A2aObserverFailureLogger | null): void {
  logObserverFailure = logger;
}

function reportObserverFailure(message: string): void {
  if (logObserverFailure) {
    logObserverFailure(message);
    return;
  }
  subsystem ??= createSubsystemLogger("a2a");
  subsystem.warn(message);
}

function fanOut<T>(
  name: string,
  update: T,
  pick: (observer: A2aConversationObserver) => A2aObserverHandler<T> | undefined,
): void {
  // A snapshot, so an observer that registers or drops another one while it is
  // being called cannot change who this event reaches.
  const current = Array.from(observers.values());
  for (const observer of current) {
    const handler = pick(observer);
    if (!handler) {
      continue;
    }
    const failed = (error: unknown): void => {
      reportObserverFailure(
        `a2a conversation observer "${observer.id}" failed on ${name}: ${error instanceof Error ? error.message : String(error)}`,
      );
    };
    try {
      // Not awaited: fan-out runs on the path that answers the peer, and a
      // subscriber's own work is never allowed to hold that answer up. The
      // catch is attached all the same, because an unattributed unhandled
      // rejection is the one failure shape a later diagnosis cannot recover
      // from -- the conversation carries on correctly and the section that
      // failed looks like it was never told.
      void Promise.resolve(handler(update)).catch(failed);
    } catch (error) {
      failed(error);
    }
  }
}

export function notifyA2aExchangeState(update: A2aExchangeStateUpdate): void {
  fanOut("exchange state", update, (observer) => observer.onExchangeState);
}

export function notifyA2aTaskState(update: A2aTaskStateUpdate): void {
  fanOut("task state", update, (observer) => observer.onTaskState);
}

export function notifyA2aArtifact(notice: A2aArtifactNotice): void {
  fanOut("artifact", notice, (observer) => observer.onArtifact);
}
