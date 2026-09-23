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
 * FIVE OPERATIONS, AND THEY ARE THE PROTOCOL'S OWN SHAPE: send a message, send
 * one and stream what comes back, re-attach to a task whose stream was lost,
 * cancel a task, fetch a task's current state. Everything else A2A offers is a
 * variation on those.
 *
 * `resubscribe` IS HERE BECAUSE A LOST STREAM IS NOT A LOST ANSWER. The reply
 * is written to the host's own transcript before it is put on the wire, so a
 * stream that dropped, or a host turn that outlived the peer's deadline, leaves
 * the answer sitting somewhere reachable. Without this method the conversation
 * layer had nothing to reach it with, and `fetchTask` alone can only ever say
 * what STATE the task is in -- which is exactly the gap the review recorded as
 * "the reconnect story is not the one the design records".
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
import type { A2aWireAuthor, A2aWireChain, A2aWireEnvelopeRead } from "../wire/envelope.js";
import type { A2aWireReceipt } from "../wire/receipt.js";

/**
 * A file this instance is OFFERING, as a reference and never as bytes.
 *
 * A2A's file part can carry base64 inline and this deliberately cannot, because
 * `docs/files.md` requires transfer outside model context: an inline part would
 * put a megabyte through the SDK, the JSON-RPC envelope and the receiving
 * route's body cap, and the whole point of the content route is that the bytes
 * never travel that way.
 *
 * `length` IS A COUNT OF BYTES AND IS NOT CALLED `bytes`. A2A's inline case is
 * spelled `bytes` and holds base64 CONTENT, so a field of that name sitting
 * next to a uri is the mapping mistake `wire/file-metadata.ts` exists to make
 * impossible. It is what the receiver admits storage against, before it asks
 * for a byte.
 */
export type A2aOutboundFilePart = A2aOutboundTransferOffer | A2aOutboundPerFilePart;

/**
 * A SET of files on offer: the instance transfer component's offer, carried whole.
 *
 * One part per set, however many files it holds. Its shape on the wire is
 * `wire/transfer-offer.ts`'s, and nothing between the component that made the
 * offer and the one that accepts it reads a field of it but the manifest
 * address the part's `url` must name.
 */
export type A2aOutboundTransferOffer = {
  offer: { manifestUrl: string } & Record<string, unknown>;
};

/** The per-file reference of the first implementation. Deleted with the per-file path. */
export type A2aOutboundPerFilePart = {
  /** Absolute, on this instance's own content route. The projection is what proves that. */
  uri: string;
  /** Display only, and untrusted at the far end. */
  name: string;
  /** Display only, and untrusted at the far end. */
  mediaType: string;
  /** The LENGTH the receiver admits storage against. Never content. */
  length: number;
  /** Lower-case hex, whole file, pinned at send time. */
  sha256: string;
  /** A reader that does not know this refuses rather than fetching blind. */
  contentVersion: number;
};

/** A message this instance is sending. */
export type A2aOutboundMessage = {
  /** `initiating_request` or `run_output`. The other two never leave. */
  correlation: A2aCorrelation;
  text: string;
  /** Who said it, as this instance describes them. Rides the versioned envelope. */
  author: A2aWireAuthor;
  /**
   * The causal chain this message continues. Rides the versioned envelope.
   *
   * WITHOUT IT A REMOTE EXCHANGE IS UNBOUNDED. The inbound bound is enforced at
   * the route, but a chain that restarted at hop 1 on every message we send
   * bounds nothing: two instances answer each other for ever, each reading
   * "plenty left". The chain is durable on the conversation row
   * (`store/contexts.ts`), so it survives a restart mid-exchange, and the
   * sender advances it with `advanceA2aContextChain` -- which refuses at the
   * bound rather than wrapping. Absent means a human broke the chain, which is
   * the loop's natural end and what a first contact looks like.
   */
  chain?: A2aWireChain;
  /** Continue an existing task rather than starting one. */
  peerTaskId?: string;
  /**
   * Files this message offers. Absent and empty mean the same thing.
   *
   * A TRANSPORT THAT CANNOT CARRY ONE REFUSES THE SEND rather than dropping it.
   * A message that silently lost its attachment is the success `docs/files.md`
   * forbids a sender from reporting, and it is the shape a send would take by
   * default: every transport already takes the whole message and maps the parts
   * it knows. `assertA2aTransportCarriesFiles` is the one check, it fails
   * closed, and the capability is declared rather than assumed.
   */
  files?: A2aOutboundFilePart[];
  /**
   * What this instance is telling the other side about a file it RECEIVED.
   *
   * A DELIVERY FACT, NOT CONTENT, and that is the whole of its shape. The
   * ruling (`{a80}`, 2026-09-21) is that receipt rides the EXISTING conversation
   * exchange in the Easy envelope rather than a route of its own, and that it
   * is never inferred from an HTTP transfer finishing: the receiver sends one
   * only after the whole file hashed to what was pinned and was published.
   *
   * IT IS WHY A MESSAGE MAY CARRY NO TEXT. An empty `text` is otherwise
   * refused, because a message with nothing left in it must not open a
   * conversation or consume a hop -- and a receipt is exactly that message: it
   * opens no task, takes no turn, spends no per-grant budget and no causal hop.
   * The projection's rule is the pair of those two sentences: an empty outbound
   * message is admitted ONLY when the envelope carries a receipt.
   *
   * No free text ever, so a filesystem path cannot ride it: `wire/receipt.ts`
   * carries a token from a closed vocabulary and each chat renders its own
   * sentence.
   */
  receipt?: A2aWireReceipt;
  /**
   * An invitation to join one hosted chat, sent on the FIRST message of a new
   * conversation and on no other (`a2a/invites/join.ts`). Rides the versioned
   * envelope, never the text. Like a receipt it is why a message may carry no
   * words: a join is not a turn, so the host answers it without waking anybody.
   */
  join?: string;
  /**
   * Where the host may say "a reply is ready" once this send's stream has
   * ended (`conversation/reply-poke.ts`). Rides A2A's own
   * `configuration.taskPushNotificationConfig`, not the Easy envelope, and
   * carries no token: the address is the credential. Never logged.
   */
  replyPokeUrl?: string;
};

export type A2aTransportRefusal =
  /** The grant is gone, pending or not ours. Checked before the request leaves. */
  | "grant_not_usable"
  /** The peer answered, and said no. */
  | "peer_refused"
  /** The peer could not be reached at all. */
  | "peer_unreachable"
  /** The peer speaks a dialect this build cannot read, and the fact mattered. */
  | "wire_version_unsupported"
  /**
   * The message offers a file and this transport cannot carry one.
   *
   * Its own member rather than a collapse onto `peer_refused`, because nothing
   * left this instance and the peer said nothing: a sender told its peer
   * refused would go looking at the other machine.
   */
  | "files_unsupported";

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
  | ({
      kind: "task_artifact";
      peerTaskId: string;
      peerContextId: string;
      seq?: number;
    } & A2aTaskArtifact);

/**
 * What the peer says one of its artifacts is.
 *
 * ALL OPTIONAL BUT THE ID, because a general A2A client may offer an artifact
 * with nothing Easy needs -- a data part, an inline blob, a name and no
 * location. A reader that wants to DOWNLOAD one requires `uri`, `length`,
 * `sha256` and a `contentVersion` it knows, and refuses rather than fetching
 * blind; absent is absent, never a default.
 *
 * `length` rather than `bytes`, for the reason `A2aOutboundFilePart` gives.
 */
export type A2aTaskArtifact = {
  artifactId: string;
  /** Section 03 resolves this. The transport never downloads. */
  uri?: string;
  name?: string;
  mediaType?: string;
  /** The LENGTH of the file behind the reference, in bytes. Never content. */
  length?: number;
  sha256?: string;
  contentVersion?: number;
  /**
   * A transfer set's offer, exactly as the peer sent it (`wire/transfer-offer.ts`).
   *
   * `unknown` ON PURPOSE: the instance transfer component's `accept()` is its
   * only validator, and nothing on the way there reads a field of it.
   */
  offer?: unknown;
};

export type A2aTaskSnapshot = {
  peerTaskId: string;
  peerContextId: string;
  state: A2aPublicTaskState;
  seq?: number;
  /**
   * What the peer says this task holds.
   *
   * A RETAINED TASK READ IS HOW A RECEIVER RECOVERS A TRANSFER WHOSE STREAM IT
   * LOST, so the snapshot has to carry them: without this field a restart
   * mid-download has the task id, the peer's state and no way back to the
   * reference it was fetching. Absent means the peer reported none, never that
   * it was not asked.
   */
  artifacts?: A2aTaskArtifact[];
};

export type A2aCancelResult =
  /** The peer accepted the request. Not the same as the task being cancelled. */
  | { status: "requested"; state?: A2aPublicTaskState }
  /** The peer answered with a state, which may be a completion that beat us. */
  | { status: "settled"; state: A2aPublicTaskState }
  /**
   * The request left and its answer was lost.
   *
   * The same first-class answer `A2aSendResult` has, for the same reason: a
   * cancel whose response never came back may or may not have reached the peer,
   * and reporting it as `peer_unreachable` says the opposite of what is known.
   * A caller reconciles against the task's state rather than retrying blind.
   */
  | { status: "uncertain"; detail: string }
  | { status: "refused"; reason: A2aTransportRefusal; detail?: string };

/**
 * What one task read learned.
 *
 * THREE ANSWERS, NEVER TWO. `absent` is the peer saying "there is no such
 * task", which a caller acts on by abandoning it; a lost connection is not that
 * fact, and flattening one into the other abandons live work on a network
 * blip. `unavailable` is the third state every honest reader needs: the value,
 * no value, and could not read.
 */
export type A2aTaskFetchResult =
  | { status: "found"; task: A2aTaskSnapshot }
  | { status: "absent" }
  | {
      status: "unavailable";
      /** `uncertain` when even the failure could not be classified. */
      reason: A2aTransportRefusal | "uncertain";
      detail: string;
    };

/**
 * The transport chunk B implements with `@a2a-js/sdk`, and a test implements in
 * process.
 *
 * Every method takes the correlation, so a transport can never act outside the
 * grant it was handed; there is no method that takes a bare peer id or URL.
 */
export type A2aTransport = {
  /**
   * Whether `send` and `stream` put `A2aOutboundMessage.files` on the wire.
   *
   * DECLARED, AND ABSENT MEANS NO. A transport is a handful of lines in a test
   * as often as it is the SDK-backed one, and a double written for a
   * conversation case has no reason to know that a file part now exists -- so
   * the safe reading of "it did not say" is "it cannot", and a send that offers
   * a file is refused before it reaches one. The alternative, inferring the
   * capability, is how an attachment gets dropped by a transport that was
   * simply written earlier than the feature.
   */
  carriesFiles?: true;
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
  /**
   * Re-attach to a task whose stream was lost, and take whatever it says.
   *
   * SENDS NOTHING, so it can never duplicate a turn: it names a task the peer
   * already has and asks it to say again what it has said. The events come back
   * through the same `onEvent` a stream uses and are fed to the same ingress,
   * whose deduplication is what makes "exactly once, never twice" true -- a
   * reply's message id is the host's transcript entry id, stable for the life
   * of the conversation, so a row that arrives twice is appended once.
   *
   * The same three answers a send has, and for the same reasons: the peer took
   * the request, the request left and its answer was lost, or the peer said no.
   */
  resubscribe(
    params: { correlation: A2aCorrelation; peerTaskId: string },
    onEvent: (event: A2aInboundEvent) => void,
  ): Promise<A2aSendResult>;
  /** Ask the peer to cancel. A request, never a terminal success. */
  cancel(params: { correlation: A2aCorrelation; peerTaskId: string }): Promise<A2aCancelResult>;
  /**
   * What the peer currently says about a task.
   *
   * Answers rather than throws: a transport failure is one of the three things
   * this can learn, and the caller that reconciles a task has to tell it from
   * the peer having no such task.
   */
  fetchTask(params: { correlation: A2aCorrelation; peerTaskId: string }): Promise<A2aTaskFetchResult>;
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

/**
 * The refusal a send owes when it offers a file nothing can carry, or null.
 *
 * ONE CHECK, CALLED BEFORE THE TRANSPORT. Put inside a transport it would have
 * to be written again in every implementation, which is the same as not having
 * it; put at the one send site it runs whichever transport is bound, including
 * one written before files existed. A message with no files never sees it.
 */
/**
 * When an outbound message may cross with nothing to read, which is once.
 *
 * THE RULE, IN THE ONE PLACE IT IS DECIDED. A message with no text left in it
 * must not open a conversation, take a turn or consume a hop: `docs/files.md`
 * and `docs/conversations.md` both come down to "an empty message is still a
 * message, and it tells a peer that something happened here". The single
 * exception is a RECEIPT, which is a delivery fact about a file that has
 * already crossed -- it opens no task, spends no budget and wakes nothing, and
 * it is exactly the message that has nothing else in it.
 *
 * ASKED BY THE SENDER, NOT BY THE TRANSPORT. Every send site owes the same
 * question and a transport cannot answer it: a double written for a
 * conversation case has no reason to know that a receipt exists, which is the
 * reasoning `assertA2aTransportCarriesFiles` gives just below.
 *
 * `conversation/outbound.ts` reaches the same answer from the other end -- it
 * refuses `nothing_to_send` when the projection leaves no text -- and it can
 * never disagree, because that path has no way to carry a receipt at all. The
 * day it gains one it asks this instead of counting the projected parts.
 */
export function a2aOutboundMessageIsEmpty(
  message: Pick<A2aOutboundMessage, "text" | "receipt" | "files" | "join">,
): boolean {
  // FILES ARE CONTENT. A person may attach files and say nothing, and that message crosses with no
  // text part at all: words are never invented for anybody. A join is a fact like a receipt.
  return (
    message.text.trim().length === 0 &&
    message.receipt === undefined &&
    message.join === undefined &&
    !message.files?.length
  );
}

export function assertA2aTransportCarriesFiles(
  transport: Pick<A2aTransport, "carriesFiles">,
  message: Pick<A2aOutboundMessage, "files">,
): (A2aSendResult & { status: "refused" }) | null {
  if (!message.files?.length || transport.carriesFiles) {
    return null;
  }
  return {
    status: "refused",
    reason: "files_unsupported",
    detail: `this transport cannot carry ${message.files.length === 1 ? "a file reference" : "file references"}, so the message was not sent`,
  };
}
