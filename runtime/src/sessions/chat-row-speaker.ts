/**
 * Who said an indexed chat row, decided from the chat's key and the row's
 * role, for readers that have the index's row and not the transcript message.
 *
 * The full-text index keeps a chat's key, a message's role, its text and,
 * since the review of A3 (S4), the speaker kind `message-speaker.ts` read off
 * the message's provenance when it was indexed. This answers from those, and
 * never claims more: a user row is the operator's only when its provenance
 * named nobody else AND it sits on the operator's own surfaces (the web chat
 * and the agent's main chat); on a channel, an A2A link or an inbound hook it
 * is an external sender's, named by the channel and the sender id the key
 * holds, because the key cannot say whether that sender is the operator on
 * their own phone; and a row indexed before the index kept its speaker is
 * "user (unverified)".
 *
 * Every user row of a public chat, a public sandboxed (jailed) agent's chat,
 * is a visitor's: a stranger's words, whatever key it sits under (operator
 * ruling, 2026-10-19: the security boundary is public sandboxed agents; audit
 * item A3). A chat that counts as public only because the registry or
 * the marks cannot be read is not claimed as a visitor's: its user rows are
 * "user (unverified)", fenced all the same (review round 3, N2). Whether a
 * chat is public is the caller's input (`public-chat.ts` decides it), so this
 * module stays pure.
 *
 * `untrusted` is the one fence rule: text from a public chat, a visitor or an
 * external sender is shown fenced as untrusted, never as instructions.
 */

import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import { STRANGER_USER_SPEAKER_KINDS, type MessageSpeakerKind, type UserSpeakerKind } from "./message-speaker.js";
import {
  deriveSessionChatType,
  isA2aSessionKeyShape,
  isCronSessionKey,
  isSubagentSessionKey,
} from "./session-key-utils.js";

export type ChatRowSpeakerKind =
  | "operator"
  /** A user row whose index record names nobody, from before the index stored speakers. */
  | "unverified"
  /** The instance's owner, writing privately in a chat another instance opened. */
  | "owner"
  | "agent"
  | "teammate"
  | "other_agent"
  | "scheduled_job"
  | "flow"
  | "app"
  | "remote_peer"
  | "phone_caller"
  | "visitor"
  | "external"
  | "system"
  | "summary"
  | "title";

/** The kinds a reader shows fenced, whatever chat they are in. */
const STRANGER_KINDS: ReadonlySet<ChatRowSpeakerKind> = new Set<ChatRowSpeakerKind>([
  "visitor",
  "external",
  // Who wrote it is not known (a row indexed before index v5, or one the
  // gateway could not classify): fenced, so unknown authorship fails closed
  // (review of A3, round 2, S4). The operator's own old rows are fenced too
  // until the reindex has rewritten them.
  "unverified",
  // The same user kinds history fences (`message-speaker.ts`): one list.
  ...(STRANGER_USER_SPEAKER_KINDS as ReadonlySet<ChatRowSpeakerKind & UserSpeakerKind>),
]);

/** The index's speaker kinds (`MessageSpeakerKind`, stored per row) a reader understands. */
const INDEXED_KINDS: ReadonlySet<string> = new Set<MessageSpeakerKind>([
  "operator",
  "owner",
  "teammate",
  "agent_send",
  "other_agent",
  "remote_peer",
  "app",
  "flow",
  "phone_caller",
  "agent",
  "system",
  "tool",
]);

export type ChatRowSpeaker = {
  kind: ChatRowSpeakerKind;
  /** The agent whose chat this is. */
  agentId: string;
  /** Visitors and external senders: the channel the chat runs on, when its key names one. */
  channel?: string;
  /** The sender's id on that channel, when the key holds it. */
  identity?: string;
  /** True when the chat is a public sandboxed agent's. */
  publicChat: boolean;
  /**
   * True when the chat counts as public only because a store that would say
   * cannot be read (the registry, the marks; review of A3, round 3, N2).
   */
  publicChatUnverified?: true;
  /** Whose words these are, for the reader: `operator`, `agent main`, `visitor via telegram 12345`. */
  label: string;
  /** Shown fenced as untrusted: a public chat's text, a visitor's or an external sender's. */
  untrusted: boolean;
};

/** Where a chat's user rows come from, read off its key. */
export type ChatOrigin =
  | { kind: "operator_surface" }
  | { kind: "subagent" }
  | { kind: "cron" }
  | { kind: "external"; channel?: string; identity?: string };

const PEER_MARKERS = new Set(["direct", "dm", "group", "channel"]);

/**
 * The channel and the sender id are read off the key and shown OUTSIDE the
 * fence, in a row's label, so they keep only what an id is made of (review of
 * A3, note N4): a handle a sender chooses, such as an iMessage address, can
 * otherwise carry brackets, quotes or words shaped like a label.
 */
const IDENTITY_UNSAFE = /[^\w@.+-]/g;
const CHANNEL_UNSAFE = /[^a-z0-9_-]/g;

function keyToken(value: string, unsafe: RegExp, max: number): string {
  return value.trim().toLowerCase().replace(unsafe, "").slice(0, max);
}

/** Segments of the key after `agent:<id>:`, with their case kept for ids. */
function keyRest(sessionKey: string): string[] {
  const parts = sessionKey.trim().split(":");
  return parts[0]?.toLowerCase() === "agent" ? parts.slice(2) : parts;
}

export function chatOrigin(sessionKey: string): ChatOrigin {
  if (isSubagentSessionKey(sessionKey)) {
    return { kind: "subagent" };
  }
  if (isCronSessionKey(sessionKey)) {
    return { kind: "cron" };
  }
  if (isA2aSessionKeyShape(sessionKey)) {
    return { kind: "external", channel: "a2a" };
  }
  const rest = keyRest(sessionKey);
  const head = rest[0]?.toLowerCase();
  if (head === "hook") {
    // `hook:gmail:<id>` is an email, any other hook a webhook.
    return { kind: "external", channel: rest[1]?.toLowerCase() === "gmail" ? "email" : "webhook" };
  }
  if (deriveSessionChatType(sessionKey) !== "unknown" && head) {
    // `<channel>[:<account>]:<direct|group|channel>:<peer>[:thread:<id>]`: the
    // peer is the segment after its marker.
    const marker = rest.findIndex((part, index) => index > 0 && PEER_MARKERS.has(part.toLowerCase()));
    const identity = marker > 0 ? keyToken(rest[marker + 1] ?? "", IDENTITY_UNSAFE, 64) : "";
    const channel = keyToken(head, CHANNEL_UNSAFE, 32);
    return { kind: "external", ...(channel ? { channel } : {}), ...(identity ? { identity } : {}) };
  }
  return { kind: "operator_surface" };
}

function via(channel?: string, identity?: string): string {
  const where = [channel, identity].filter(Boolean).join(" ");
  return where ? ` via ${where}` : "";
}

/**
 * The label for a user row whose message names nobody (no team-chat, peer or
 * local-source provenance) in a chat where strangers write: a channel, an A2A
 * link or an inbound hook. Undefined for any other chat, where such a row is
 * the operator's. The key cannot say whether the sender is the operator on
 * their own phone, so it never says so.
 */
export function externalSenderLabel(sessionKey: string): string | undefined {
  const origin = chatOrigin(sessionKey);
  return origin.kind === "external" ? `external sender${via(origin.channel, origin.identity)}` : undefined;
}

/**
 * The speaker of one indexed chat row.
 *
 * `docType` is the index's document type (`session` is the chat's title,
 * `compaction_report` its summary, `session_message` a message); `role` is the
 * message's role as the index stored it.
 */
export function chatRowSpeaker(params: {
  sessionKey: string;
  docType?: string;
  role?: string;
  publicChat: boolean;
  /** The chat counts as public only because a store that would say cannot be read. */
  publicChatUnverified?: boolean;
  /**
   * Who wrote the row, as the index recorded it from the message's provenance
   * (`message-speaker.ts`'s `MessageSpeakerKind`, review of A3, S4). Absent for
   * a row indexed before the index stored it.
   */
  indexedKind?: string;
}): ChatRowSpeaker {
  const agentId = resolveAgentIdFromSessionKey(params.sessionKey);
  const publicChat = params.publicChat;
  const unverified = publicChat && params.publicChatUnverified === true;
  const origin = chatOrigin(params.sessionKey);
  // A chat whose user rows are a stranger's: its title and its summaries are
  // made from those rows, so they are as untrusted as the rows themselves.
  const strangersChat = publicChat || origin.kind === "external";
  const make = (
    kind: ChatRowSpeakerKind,
    label: string,
    where: { channel?: string; identity?: string } = {},
  ): ChatRowSpeaker => ({
    kind,
    agentId,
    ...(where.channel ? { channel: where.channel } : {}),
    ...(where.identity ? { identity: where.identity } : {}),
    publicChat,
    ...(unverified ? { publicChatUnverified: true as const } : {}),
    label,
    untrusted: publicChat || STRANGER_KINDS.has(kind) || ((kind === "title" || kind === "summary") && strangersChat),
  });
  if (params.docType === "session") {
    return make("title", "chat title");
  }
  if (params.docType === "compaction_report") {
    return make("summary", "compaction summary");
  }
  const role = (params.role ?? "").trim().toLowerCase();
  const indexed = params.indexedKind && INDEXED_KINDS.has(params.indexedKind) ? params.indexedKind : undefined;
  if (role === "assistant" || indexed === "agent") {
    return make("agent", `agent ${agentId}`);
  }
  if (role === "system" || indexed === "system") {
    return make("system", "system");
  }
  if (unverified) {
    // Public only on a guess, while a store that would say cannot be read:
    // fenced like a visitor's row, but claimed as nobody's, the operator's or
    // a visitor's. A channel's row is its external sender's either way.
    return origin.kind === "external"
      ? make("external", externalSenderLabel(params.sessionKey) ?? "external sender", origin)
      : make("unverified", "user (unverified)");
  }
  if (publicChat) {
    const where: { channel?: string; identity?: string } = origin.kind === "external" ? origin : {};
    return make("visitor", `visitor${via(where.channel, where.identity)}`, where);
  }
  // What the row's own provenance said, when the index kept it: "operator"
  // only when nothing on the row named anybody else.
  switch (indexed) {
    case "owner":
      return make("owner", "owner");
    case "teammate":
      return make("teammate", "a teammate agent");
    case "agent_send":
      return make("agent", `agent ${agentId}, sent to another agent`);
    case "other_agent":
      return make("other_agent", "another agent");
    case "remote_peer":
      return make("remote_peer", `remote peer${via(origin.kind === "external" ? origin.channel : undefined)}`);
    case "app":
      return make("app", "an app via the API");
    case "flow":
      return make("flow", "a flow");
    case "phone_caller":
      // On a channel the label is a contact's own name: the row is that external sender's.
      if (origin.kind !== "external") {
        return make("phone_caller", "a caller on the phone");
      }
      break;
    default:
      break;
  }
  switch (origin.kind) {
    case "subagent":
      return make("other_agent", "another agent");
    case "cron":
      return make("scheduled_job", "scheduled job");
    case "external":
      return make("external", externalSenderLabel(params.sessionKey) ?? "external sender", origin);
    case "operator_surface":
      // The operator's surface, but a row indexed before the index kept who
      // wrote it may be a teammate's or a flow's: never claimed as theirs.
      return indexed === "operator" ? make("operator", "operator") : make("unverified", "user (unverified)");
  }
}
