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
 * a plain, unattributed user turn, indistinguishable from operator speech
 * (shakedown 0.3.188, finding F8).
 *
 * Attribution comes from each message's OWN `teamChat` record and from nothing
 * else. That reads identically live and replayed, keeps the cached provider
 * prefix byte-stable, and -- the part the 0.3.193 shakedown bought (N5) -- is
 * the only thing at this boundary that can tell a teammate's words from the
 * runtime's own. `convertToLlm` rebuilds every `role: "custom"` record as a
 * bare `{ role: "user", content, timestamp }`, so `openclaw.reply_time_context`
 * and `openclaw.inbound_context` reach the model looking exactly like speech;
 * what they never carry is a record. The run's own input carries one before pi
 * sees it (`run/team-chat-run-input.ts`), so no message here needs guessing at,
 * and a record is required rather than inferred: no fallback, no "newest user
 * message", no reading of the text to decide whose it is.
 */

const TEAM_CHAT_MARKER_LINE =
  /^\[Team chat: (?:message from agent "[^"\r\n]+"|message from another agent), not the operator\]$/;

/** Envelope segments scanned for an existing marker; a quoting body must not suppress attribution. */
const LEADING_ENVELOPE_SEGMENTS = 3;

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
export function annotateIncomingTeamChatMessagesForModel(messages: AgentMessage[]): AgentMessage[] {
  let annotated: AgentMessage[] | undefined;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index] as unknown as Record<string, unknown>;
    if (message.role !== "user") {
      continue;
    }
    const provenance = message.provenance as Record<string, unknown> | undefined;
    if (provenance?.kind === "internal_system") {
      continue;
    }
    const record = ownIncomingTeamChatRecord(message);
    if (!record) {
      continue;
    }
    const text = readAnnotatableText(message);
    if (!text || hasLeadingTeamChatMarker(text.text)) {
      continue;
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
    const annotated = annotateIncomingTeamChatMessagesForModel(messages as AgentMessage[]);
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
