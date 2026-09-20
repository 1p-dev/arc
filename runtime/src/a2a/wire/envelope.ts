/**
 * Everything Easy-specific that crosses the wire, in one versioned envelope.
 *
 * WHY A VERSION AT ALL. Two Easy instances upgrade independently: the peer on
 * the other side of a grant is somebody else's machine and nobody rolls them
 * together. Every Easy-specific field therefore rides under one namespaced key
 * carrying its own version, and a reader that does not know that version says so
 * instead of guessing. A field read out of an envelope a build does not
 * understand is a guess about somebody else's meaning, and the two places it
 * would show up are an invented human name and a misrouted reply.
 *
 * ONE KEY, NOT A SCATTER. A2A's `Message.metadata` is a free bag and the
 * temptation is one top-level key per fact. That cannot be versioned as a whole,
 * so a half-understood envelope becomes possible. Everything Easy sends sits
 * under `easy.a2a`, and a reader either understands the whole of it or none.
 *
 * WHAT IS NOT ON THE WIRE. The peer's identity. `docs/conversations.md` is
 * explicit that a sender is vouched for by the AUTHENTICATED peer and namespaced
 * to that connection, so the envelope carries only what a person is called and
 * whether they are a person; the peer id and the grant are stamped on this side
 * from the authenticated request. A remote human label confers no local
 * permission because it never travels as one.
 *
 * TWO WAYS TO NOT UNDERSTAND. Attribution degrades: an unreadable envelope
 * becomes an honestly attributed remote message from the published agent, never
 * an invented human. Anything whose meaning changes behaviour refuses instead,
 * through `requireReadableEasyWireEnvelope`, because degrading a routing or
 * authority fact is the same as guessing it.
 */

import { readA2aHopChain } from "../conversation/hop-guard.js";

/** The single key Easy writes into an A2A metadata bag. */
export const A2A_EASY_METADATA_KEY = "easy.a2a";

/** What this build emits. */
export const A2A_EASY_WIRE_VERSION = 1;

/** The oldest envelope this build can read. Raised only with a migration. */
export const A2A_EASY_WIRE_MIN_READABLE_VERSION = 1;

/**
 * The agent-card extension that says "this endpoint speaks Easy's dialect".
 *
 * The version is in the URI, which is how A2A identifies an extension, so a peer
 * on a later dialect advertises a URI this build simply does not recognise and
 * the exchange falls back to plain A2A rather than to a half-shared vocabulary.
 */
export const A2A_EASY_CARD_EXTENSION_URI = "https://host.example.com/a2a/ext/conversation/v1";

/**
 * The causal chain, so a remote loop is bounded like a local one.
 *
 * Carried inside the versioned envelope rather than as a field of its own,
 * because a build that cannot read the envelope must not read a bound out of it
 * either: a half-understood hop count is worse than none, since it reads as
 * "plenty left".
 */
export type A2aWireChain = { id: string; hop: number };

/** Who actually said this, as the sending instance describes them. */
export type A2aWireAuthor = {
  kind: "human" | "agent";
  /** What to show. Never an identity and never a local principal. */
  displayName: string;
};

export type A2aWireEnvelope = {
  version: number;
  author: A2aWireAuthor;
  /** The peer's own context id, echoed so a mismatch is visible rather than silent. */
  contextId?: string;
  /** Absent when a human broke the chain, which is the loop's natural end. */
  chain?: A2aWireChain;
};

export type A2aWireEnvelopeRead =
  | { ok: true; envelope: A2aWireEnvelope }
  | {
      ok: false;
      /**
       * `absent`     nothing Easy-specific was sent; an ordinary A2A client
       * `malformed`  the key is there and cannot be read as an envelope
       * `unsupported_version` a version outside this build's readable range
       */
      reason: "absent" | "malformed" | "unsupported_version";
      observedVersion?: number;
    };

/**
 * How long a peer's label for a person or an agent may be.
 *
 * Generous for a real name and far short of a payload. The label is rendered in
 * a chat and, since the author reaches the model, read by one, so an unbounded
 * string is both a layout problem and a way to spend somebody else's context
 * window.
 */
export const A2A_DISPLAY_NAME_MAX_CHARS = 128;

/**
 * Characters a label may not contain.
 *
 * C0 and C1 controls, because a newline alone would break the one-line marker
 * the author is rendered into and let a label read as a second instruction.
 * And the bidirectional overrides, isolates and marks, because they reorder
 * what a reader sees without changing what the string is -- the classic way to
 * make one label render as another. Everything else is allowed, including the
 * zero-width joiner, which is part of ordinary names and emoji.
 */
const UNSAFE_DISPLAY_NAME = /[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;

/**
 * A peer's label, or null.
 *
 * REFUSED RATHER THAN REPAIRED. A label that is too long or carries a
 * reordering character is not a label with a problem, it is not this person's
 * name; stripping characters out of it would render a name nobody has under an
 * attribution that claims to be exact. Null is the answer the caller already
 * knows what to do with: `docs/conversations.md` says missing or unsupported
 * metadata falls back to an honestly attributed remote message and never to an
 * invented identity, and `resolveA2aWireAuthor` is that fallback.
 */
function readDisplayName(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed || UNSAFE_DISPLAY_NAME.test(trimmed)) {
    return null;
  }
  // Code points, not UTF-16 units, so an astral character counts once and a
  // name made of them is not held to half the length of a Latin one. Not
  // graphemes: this is a bound on how much a peer may send, and a joined
  // sequence costing several is the honest count for that question.
  return Array.from(trimmed).length > A2A_DISPLAY_NAME_MAX_CHARS ? null : trimmed;
}

function readAuthor(value: unknown): A2aWireAuthor | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const row = value as Record<string, unknown>;
  if (row.kind !== "human" && row.kind !== "agent") {
    return null;
  }
  const displayName = readDisplayName(row.displayName);
  if (!displayName) {
    return null;
  }
  return { kind: row.kind, displayName };
}

/**
 * Read Easy's envelope out of an A2A metadata bag.
 *
 * Never throws and never partially succeeds: a caller gets a whole envelope or a
 * reason it did not.
 */
export function readEasyWireEnvelope(metadata: unknown): A2aWireEnvelopeRead {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    return { ok: false, reason: "absent" };
  }
  const raw = (metadata as Record<string, unknown>)[A2A_EASY_METADATA_KEY];
  if (raw === undefined || raw === null) {
    return { ok: false, reason: "absent" };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "malformed" };
  }
  const row = raw as Record<string, unknown>;
  const version = typeof row.v === "number" && Number.isInteger(row.v) ? row.v : null;
  if (version === null) {
    return { ok: false, reason: "malformed" };
  }
  if (version < A2A_EASY_WIRE_MIN_READABLE_VERSION || version > A2A_EASY_WIRE_VERSION) {
    return { ok: false, reason: "unsupported_version", observedVersion: version };
  }
  const author = readAuthor(row.author);
  if (!author) {
    return { ok: false, reason: "malformed", observedVersion: version };
  }
  const contextId = typeof row.contextId === "string" && row.contextId.trim() ? row.contextId.trim() : undefined;
  // Through the runtime's own normaliser, so a peer cannot post a chain shape
  // this build would read differently from the local path that made one.
  const chain = readA2aHopChain(row.chain);
  return {
    ok: true,
    envelope: { version, author, ...(contextId ? { contextId } : {}), ...(chain ? { chain } : {}) },
  };
}

/** The bag this build writes. */
export function writeEasyWireEnvelope(envelope: Omit<A2aWireEnvelope, "version">): Record<string, unknown> {
  return {
    [A2A_EASY_METADATA_KEY]: {
      v: A2A_EASY_WIRE_VERSION,
      author: envelope.author,
      ...(envelope.contextId ? { contextId: envelope.contextId } : {}),
      ...(envelope.chain ? { chain: envelope.chain } : {}),
    },
  };
}

/**
 * Who to attribute a message to, whatever the envelope turned out to be.
 *
 * The degrade path, and the only one attribution takes: an absent, malformed or
 * too-new envelope is an honest message from the published agent. It is never an
 * invented human, and it is never the local operator.
 */
export function resolveA2aWireAuthor(read: A2aWireEnvelopeRead, publishedAgentName: string): A2aWireAuthor {
  return read.ok ? read.envelope.author : { kind: "agent", displayName: publishedAgentName };
}

/**
 * Every token a wire refusal can carry.
 *
 * A machine token beside the sentence, for the same reason every other refusal
 * in this feature has one: a peer, a page or a log reader has to branch on the
 * cause, and a sentence is not something to branch on. `wire_version_unsupported`
 * is also a member of `conversation/native-state.ts`'s exchange-refusal
 * vocabulary, so the two surfaces say one word for one cause.
 */
export const A2A_WIRE_REFUSAL_REASONS = [
  "wire_envelope_absent",
  "wire_envelope_malformed",
  "wire_version_unsupported",
] as const;

export type A2aWireRefusalReason = (typeof A2A_WIRE_REFUSAL_REASONS)[number];

/**
 * The envelope, or a refusal.
 *
 * For a caller whose behaviour depends on understanding it. Attribution degrades;
 * a fact that decides where something goes or what it may do does not, and an
 * instance too old to read a newer peer says exactly that rather than acting on
 * half of it.
 */
export function requireReadableEasyWireEnvelope(
  read: A2aWireEnvelopeRead,
): { ok: true; envelope: A2aWireEnvelope } | { ok: false; reason: A2aWireRefusalReason; detail: string } {
  if (read.ok) {
    return read;
  }
  if (read.reason === "unsupported_version") {
    return {
      ok: false,
      reason: "wire_version_unsupported",
      detail: `this instance reads Easy A2A envelope versions ${A2A_EASY_WIRE_MIN_READABLE_VERSION} to ${A2A_EASY_WIRE_VERSION}; the peer sent ${read.observedVersion}`,
    };
  }
  return read.reason === "absent"
    ? { ok: false, reason: "wire_envelope_absent", detail: "the peer sent no Easy A2A envelope" }
    : { ok: false, reason: "wire_envelope_malformed", detail: "the peer's Easy A2A envelope could not be read" };
}
