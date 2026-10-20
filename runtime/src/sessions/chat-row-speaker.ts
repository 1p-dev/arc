/**
 * Who said an indexed chat row, decided from the chat's key and the row's
 * role, for readers that have the index's row and not the transcript message.
 *
 * The full-text index keeps a chat's key, a message's role and its text, not
 * the message's provenance, so `message-speaker.ts` (which reads provenance)
 * cannot answer for a search hit. This answers from what the row does carry,
 * and never claims more than that: a user row is the operator's only on the
 * operator's own surfaces (the web chat and the agent's main chat), and on a
 * channel, an A2A link or an inbound hook it is an external sender's, named by
 * the channel and the sender id the key holds, because the key cannot say
 * whether that sender is the operator on their own phone.
 *
 * Every user row of a public chat, a public sandboxed (jailed) agent's chat,
 * is a visitor's: a stranger's words, whatever key it sits under (operator
 * ruling, 2026-10-19, engram/inbox/2026-10-19-security-boundary-is-public-sandboxed-agents.md;
 * audit item A3). Whether a chat is public is the caller's input
 * (`public-chat.ts` decides it), so this module stays pure.
 *
 * `untrusted` is the one fence rule: text from a public chat, a visitor or an
 * external sender is shown fenced as untrusted, never as instructions.
 */

import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import {
  deriveSessionChatType,
  isA2aSessionKeyShape,
  isCronSessionKey,
  isSubagentSessionKey,
} from "./session-key-utils.js";

export type ChatRowSpeakerKind =
  | "operator"
  | "agent"
  | "other_agent"
  | "scheduled_job"
  | "visitor"
  | "external"
  | "system"
  | "summary"
  | "title";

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
    const identity = marker > 0 ? (rest[marker + 1]?.trim() ?? "") : "";
    return { kind: "external", channel: head, ...(identity ? { identity } : {}) };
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
}): ChatRowSpeaker {
  const agentId = resolveAgentIdFromSessionKey(params.sessionKey);
  const publicChat = params.publicChat;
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
    label,
    untrusted:
      publicChat ||
      kind === "visitor" ||
      kind === "external" ||
      ((kind === "title" || kind === "summary") && strangersChat),
  });
  if (params.docType === "session") {
    return make("title", "chat title");
  }
  if (params.docType === "compaction_report") {
    return make("summary", "compaction summary");
  }
  const role = (params.role ?? "").trim().toLowerCase();
  if (role === "assistant") {
    return make("agent", `agent ${agentId}`);
  }
  if (role === "system") {
    return make("system", "system");
  }
  if (publicChat) {
    const where: { channel?: string; identity?: string } = origin.kind === "external" ? origin : {};
    return make("visitor", `visitor${via(where.channel, where.identity)}`, where);
  }
  switch (origin.kind) {
    case "subagent":
      return make("other_agent", "another agent");
    case "cron":
      return make("scheduled_job", "scheduled job");
    case "external":
      return make("external", externalSenderLabel(params.sessionKey) ?? "external sender", origin);
    case "operator_surface":
      return make("operator", "operator");
  }
}
