import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import { buildTeamChatModelMarker, normalizeTeamChatRecord, type TeamChatRecord } from "../../sessions/team-chat.js";

/**
 * Attribution for incoming teammate turns, applied to the provider copy only.
 *
 * The contract is `engram/events/2026/08/01.md` ("Team-chat attribution,
 * guidance cadence and live routing repair"): the persisted text stays clean
 * for the UI, and a provider-boundary copy is prefixed with
 * `[Team chat: message from agent "...", not the operator]` on EVERY incoming
 * teammate turn. Only incoming user-role teammate messages are annotated;
 * assistant history never is.
 *
 * "Every incoming teammate turn" is the half this used to miss. Marking only
 * the newest user message from the CURRENT run's record attributed a teammate
 * message on the request that delivered it and left it bare on every request
 * after -- the next provider call inside the same run included. An agent
 * reading its own context therefore saw the message that opened its session as
 * a plain, unattributed user turn, indistinguishable from operator speech,
 * while the message it had just received carried the header (shakedown
 * 0.3.188, finding F8). Attribution now comes from each message's own
 * persisted `teamChat` record, so it is identical live and replayed, which
 * also keeps the cached provider prefix byte-stable instead of moving it every
 * request.
 *
 * The run's own record stays the fallback for exactly one message: a run input
 * receives its `teamChat` stamp at persistence time, so the current turn's
 * copy in memory carries none.
 */

/**
 * AI-facing mid-turn steering headers (`agents/steering.ts`). A mid-turn record
 * carries its own attribution inside its content -- the inter-session variant
 * embeds the team-chat marker, the user variant deliberately says the operator
 * spoke -- so it is never a candidate here. Without this, the inter-session
 * envelope was given a second marker, and a user steer was mislabelled as
 * teammate speech. Mirrors the same list in `shared/chat-envelope.ts`.
 */
const MID_TURN_HEADER_PREFIXES = ["[Mid-turn message", "[Mid-turn runtime event"];

/**
 * Runtime-injected context records reach the provider as bare user messages.
 * `openclaw.reply_time_context` and `openclaw.inbound_context` are written as
 * `role: "custom"` records, and pi-coding-agent's `convertToLlm` rebuilds every
 * custom record as `{ role: "user", content, timestamp }` -- customType,
 * details and provenance are all gone by the time a stream wrapper sees one.
 * The reply-time record is appended at pi's steering seam immediately before
 * the provider call, so inside a team-chat turn it is the NEWEST user message
 * on every request, and the run-record fallback below landed on it: the model
 * was handed `[Team chat: message from agent "X", not the operator]` with
 * nothing under it but `[system] time: ...`, while the teammate's real turn
 * lost its marker on the same request. Five agents read that as a teammate
 * message delivered with an empty body (shakedown 0.3.193, N5), and nothing
 * was persisted, because the marker is provider-copy-only.
 *
 * Attribution needs something to attribute: a candidate whose whole
 * model-visible text is runtime context carries nobody's speech, so it is
 * never marked and never spends the run's one fallback.
 */
const AGENT_TIME_CONTEXT_BLOCK = /\[system\] time: [^\r\n]*?\[\/system\]/g;
const SENDER_METADATA_BLOCK = /Sender \(untrusted metadata\):\s*```json[\s\S]*?```/g;

const TEAM_CHAT_MARKER_LINE =
  /^\[Team chat: (?:message from agent "[^"\r\n]+"|message from another agent), not the operator\]$/;

/** Envelope segments scanned for an existing marker; a quoting body must not suppress attribution. */
const LEADING_ENVELOPE_SEGMENTS = 3;

function isSelfAttributedMidTurnText(text: string): boolean {
  return MID_TURN_HEADER_PREFIXES.some((prefix) => text.startsWith(prefix));
}

/** True when the text is only runtime context (or nothing) once its blocks are removed. */
function carriesNoAttributableSpeech(text: string): boolean {
  return text.replace(AGENT_TIME_CONTEXT_BLOCK, "").replace(SENDER_METADATA_BLOCK, "").trim().length === 0;
}

function hasLeadingTeamChatMarker(text: string): boolean {
  return text.split("\n\n", LEADING_ENVELOPE_SEGMENTS).some((segment) => TEAM_CHAT_MARKER_LINE.test(segment.trim()));
}

/** The message's own persisted incoming record, when it carries one. */
function ownIncomingTeamChatRecord(message: Record<string, unknown>): TeamChatRecord | undefined {
  const record = normalizeTeamChatRecord(message.teamChat);
  return record?.direction === "incoming" ? record : undefined;
}

type MessageText = { text: string; apply: (annotated: string) => AgentMessage };

/** The message's leading model-visible text, with the writer that puts it back. */
function readAnnotatableText(message: Record<string, unknown>): MessageText | undefined {
  const content = message.content;
  if (typeof content === "string") {
    return { text: content, apply: (annotated) => ({ ...message, content: annotated }) as AgentMessage };
  }
  if (!Array.isArray(content)) {
    return undefined;
  }
  const textIndex = content.findIndex(
    (block) =>
      block !== null &&
      typeof block === "object" &&
      !Array.isArray(block) &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string",
  );
  if (textIndex === -1) {
    return undefined;
  }
  const block = content[textIndex] as Record<string, unknown>;
  return {
    text: block.text as string,
    apply: (annotated) => {
      const nextContent = content.slice();
      nextContent[textIndex] = { ...block, text: annotated };
      return { ...message, content: nextContent } as AgentMessage;
    },
  };
}

/** Add teammate attribution to the provider copy without changing session state. */
export function annotateLatestIncomingTeamChatMessageForModel(
  messages: AgentMessage[],
  teamChat?: TeamChatRecord,
): AgentMessage[] {
  if (teamChat?.direction !== "incoming") {
    return messages;
  }
  let annotated: AgentMessage[] | undefined;
  let runRecordUsed = false;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as unknown as Record<string, unknown>;
    if (message.role !== "user") {
      continue;
    }
    const provenance = message.provenance as Record<string, unknown> | undefined;
    if (provenance?.kind === "internal_system") {
      continue;
    }
    const text = readAnnotatableText(message);
    if (!text || isSelfAttributedMidTurnText(text.text) || carriesNoAttributableSpeech(text.text)) {
      continue;
    }
    const own = ownIncomingTeamChatRecord(message);
    if (!own && runRecordUsed) {
      continue;
    }
    if (hasLeadingTeamChatMarker(text.text)) {
      continue;
    }
    const record = own ?? teamChat;
    if (!own) {
      runRecordUsed = true;
    }
    annotated ??= messages.slice();
    annotated[index] = text.apply(`${buildTeamChatModelMarker(record)}\n\n${text.text}`);
  }
  return annotated ?? messages;
}

/** Apply teammate attribution at the provider boundary, never to session state. */
export function wrapStreamFnAnnotateIncomingTeamChat(baseFn: StreamFn, teamChat?: TeamChatRecord): StreamFn {
  if (teamChat?.direction !== "incoming") {
    return baseFn;
  }
  return (model, context, options) => {
    const messages = (context as unknown as { messages?: unknown })?.messages;
    if (!Array.isArray(messages)) {
      return baseFn(model, context, options);
    }
    const annotated = annotateLatestIncomingTeamChatMessageForModel(messages as AgentMessage[], teamChat);
    if (annotated === messages) {
      return baseFn(model, context, options);
    }
    const nextContext = {
      ...(context as unknown as Record<string, unknown>),
      messages: annotated,
    } as unknown;
    return baseFn(model, nextContext as typeof context, options);
  };
}
