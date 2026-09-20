/**
 * The four things Easy needs from an A2A transport, and nothing the SDK knows.
 *
 * WHY AN INTERFACE OF OUR OWN. `@a2a-js/sdk` is chunk B's, and every type it
 * exports would otherwise reach the store, the dispatch branch, the projection
 * and eventually a tool or the UI. `docs/architecture.md` forbids that
 * explicitly ("the UI consumes Easy's normal format; no A2A parsers in UI
 * components"), and the practical half of it is that chunk A can be proven
 * against a deterministic in-process transport today, with no network, no
 * dependency and no SDK version pinned into a unit test.
 *
 * FOUR OPERATIONS, AND THEY ARE THE PROTOCOL'S OWN SHAPE: send a message, send
 * one and stream what comes back, cancel a task, fetch a task's current state.
 * Everything else A2A offers is a variation on those.
 *
 * ORDERING AND DEDUP ARE THE CALLER'S. The transport reports what it saw, with
 * the peer's own ids and a monotone sequence where one exists; the conversation
 * layer decides what that means. A transport that deduplicated would be a second
 * copy of a guarantee `a2a_tasks.last_seq` and the session-input queue already
 * give.
 *
 * NOTHING HERE WAKES AN AGENT. An inbound event is data. Only the ingress
 * (`conversation/ingress.ts`) turns one into a turn, and only for the single
 * correlation kind that is conversational.
 */

import type { A2aCorrelation } from "../conversation/correlation.js";
import type { A2aPublicTaskState } from "../conversation/task-state.js";
import type { A2aWireAuthor, A2aWireEnvelopeRead } from "../wire/envelope.js";

/** A message this instance is sending. */
export type A2aOutboundMessage = {
  /** `initiating_request` or `run_output`. The other two never leave. */
  correlation: A2aCorrelation;
  text: string;
  /** Who said it, as this instance describes them. Rides the versioned envelope. */
  author: A2aWireAuthor;
  /** Continue an existing task rather than starting one. */
  peerTaskId?: string;
};

export type A2aTransportRefusal =
  /** The grant is gone, pending or not ours. Checked before the request leaves. */
  | "grant_not_usable"
  /** The peer answered, and said no. */
  | "peer_refused"
  /** The peer could not be reached at all. */
  | "peer_unreachable"
  /** The peer speaks a dialect this build cannot read, and the fact mattered. */
  | "wire_version_unsupported";

/**
 * What one send did.
 *
 * `uncertain` is a first-class answer, not an error dressed up: a request that
 * left and whose response was lost may or may not have been accepted, and
 * `docs/conversations.md` forbids declaring success from an HTTP write. A caller
 * reconciles it against the peer's task state rather than retrying blind.
 */
export type A2aSendResult =
  | {
      status: "accepted";
      /** The peer's id for what we just sent, when it gave one. */
      peerMessageId?: string;
      peerTaskId?: string;
      taskState?: A2aPublicTaskState;
    }
  | { status: "uncertain"; detail: string; peerTaskId?: string }
  | { status: "refused"; reason: A2aTransportRefusal; detail?: string };

/**
 * One thing that arrived from the peer.
 *
 * ONLY `message` IS CONVERSATIONAL, and a task whose terminal status carries one
 * reports it as a `message` beside the status. A status or artifact update is a
 * transport event: `docs/conversations.md` says streaming fragments and protocol
 * receipts are not additional conversational messages, and this union is how
 * that is decided by a discriminant rather than by inspection.
 *
 * A READER OF THIS UNION ENDS IN A REFUSAL, never in a default. The `kind` comes
 * from a peer, so a build that meets a kind it does not know has met something it
 * cannot classify, and the one safe thing to do with an unclassified event is
 * nothing. A `default:` that falls through to the message arm would hand a peer a
 * way to reach the queue with whatever it liked.
 */
export type A2aInboundEvent =
  | {
      kind: "message";
      /** The peer's own message id. Used with the grant to deduplicate. */
      peerMessageId: string;
      peerContextId: string;
      peerTaskId?: string;
      text: string;
      /** The Easy envelope as read, degraded or refused. Never a guess. */
      envelope: A2aWireEnvelopeRead;
      seq?: number;
    }
  | {
      kind: "task_status";
      peerTaskId: string;
      peerContextId: string;
      state: A2aPublicTaskState;
      seq?: number;
      /** Some terminal statuses carry a final message; it is delivered as its own event. */
      detail?: string;
    }
  | {
      kind: "task_artifact";
      peerTaskId: string;
      peerContextId: string;
      artifactId: string;
      /** Section 03 resolves this. The transport never downloads. */
      uri?: string;
      name?: string;
      bytes?: number;
      seq?: number;
    };

export type A2aTaskSnapshot = {
  peerTaskId: string;
  peerContextId: string;
  state: A2aPublicTaskState;
  seq?: number;
};

export type A2aCancelResult =
  /** The peer accepted the request. Not the same as the task being cancelled. */
  | { status: "requested"; state?: A2aPublicTaskState }
  /** The peer answered with a state, which may be a completion that beat us. */
  | { status: "settled"; state: A2aPublicTaskState }
  | { status: "refused"; reason: A2aTransportRefusal; detail?: string };

/**
 * The transport chunk B implements with `@a2a-js/sdk`, and a test implements in
 * process.
 *
 * Every method takes the correlation, so a transport can never act outside the
 * grant it was handed; there is no method that takes a bare peer id or URL.
 */
export type A2aTransport = {
  /** One message, blocking on the peer's answer. */
  send(message: A2aOutboundMessage): Promise<A2aSendResult>;
  /**
   * One message, with the peer's events streamed back as they arrive.
   *
   * `onEvent` is called in the order the peer sent them and may be called after
   * the promise settles only if the transport says so in its own contract; the
   * conversation layer does not rely on it.
   */
  stream(message: A2aOutboundMessage, onEvent: (event: A2aInboundEvent) => void): Promise<A2aSendResult>;
  /** Ask the peer to cancel. A request, never a terminal success. */
  cancel(params: { correlation: A2aCorrelation; peerTaskId: string }): Promise<A2aCancelResult>;
  /** What the peer currently says about a task, or null when it has no such task. */
  fetchTask(params: { correlation: A2aCorrelation; peerTaskId: string }): Promise<A2aTaskSnapshot | null>;
};

/**
 * The transport bound in this process, or null.
 *
 * ONE BINDING, RESOLVED AT RUNTIME. `contract.ts`'s
 * `A2A_REMOTE_DISPATCH_AVAILABLE` is the compile-time fact that the feature
 * exists; this is the runtime fact that something is actually wired up, and the
 * dispatch branch reads it so a refusal says `no_transport` because there is
 * genuinely nothing to carry the work rather than because a constant said so.
 * Chunk B registers the SDK-backed one at boot; a test registers its own.
 */
let boundTransport: A2aTransport | null = null;

export function setA2aTransport(transport: A2aTransport | null): void {
  boundTransport = transport;
}

export function getA2aTransport(): A2aTransport | null {
  return boundTransport;
}
