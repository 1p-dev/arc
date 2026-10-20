/**
 * The public-chat rule and the speaker, applied to full-text index hits.
 *
 * Every reader of the search index that hands chat rows to an agent goes
 * through `admitChatHits`: `context_search` (raw and ranked, through the
 * full-text provider) and the `search_query` tool. A hit from a chat this
 * reader may not see is dropped; every chat hit it may see comes back with its
 * speaker (`sessions/chat-row-speaker.ts`), which says who said it and whether
 * its text is shown fenced. The operator's Search page reads the same index
 * unfiltered and gets the speaker only (`describeChatHits`): it is the
 * operator's own view, where finding visitor chats is the point.
 *
 * The rule is applied at read time, not by leaving public chats out of the
 * index, for three reasons: the operator's Search page must still find them,
 * an agent may opt in when the operator asks about visitors, and whether an
 * agent is jailed is read now rather than when its chat was indexed.
 */

import { chatRowSpeaker, type ChatRowSpeaker } from "../sessions/chat-row-speaker.js";
import {
  chatFenceSender,
  createPublicChatAccess,
  createPublicChatVerdicts,
  fenceChatText,
  isUnverifiedVerdict,
  publicChatGround,
} from "../sessions/public-chat.js";

/** The full-text document types that come from a chat's transcript, each
 *  carrying the chat it belongs to. */
export const FULL_TEXT_CHAT_TYPES: ReadonlySet<string> = new Set(["session", "session_message", "compaction_report"]);

/** Who is reading, and whether they opted in to public chats. */
export type ChatHitReader = { requesterAgentId: string; publicChats: boolean };

export type AdmittedHit<T> = { hit: T; speaker?: ChatRowSpeaker };

function hitString(hit: Record<string, unknown>, key: string): string | undefined {
  const value = hit[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function speakerOf(
  hit: Record<string, unknown>,
  sessionKey: string,
  publicChat: boolean,
  publicChatUnverified: boolean,
): ChatRowSpeaker {
  const indexedKind = hitString(hit, "message_speaker");
  return chatRowSpeaker({
    sessionKey,
    docType: hitString(hit, "type"),
    role: hitString(hit, "message_role"),
    publicChat,
    ...(publicChatUnverified ? { publicChatUnverified } : {}),
    ...(indexedKind ? { indexedKind } : {}),
  });
}

/** The index's own sticky record that the chat was public when indexed (review of A3, S5). */
function indexedPublic(hit: Record<string, unknown>): boolean {
  return hit.public_chat === true || hit.public_chat === 1;
}

/**
 * The hits this reader may see, each chat hit with its speaker. A chat hit
 * with no chat key cannot be placed, so it is dropped rather than shown.
 */
export function admitChatHits<T extends Record<string, unknown>>(
  hits: readonly T[],
  reader: ChatHitReader,
): Array<AdmittedHit<T>> {
  const verdictOf = createPublicChatVerdicts({ requesterAgentId: reader.requesterAgentId, optIn: reader.publicChats });
  const admitted: Array<AdmittedHit<T>> = [];
  for (const hit of hits) {
    if (!FULL_TEXT_CHAT_TYPES.has(hitString(hit, "type") ?? "")) {
      admitted.push({ hit });
      continue;
    }
    const sessionKey = hitString(hit, "session_key");
    if (!sessionKey) {
      continue;
    }
    const verdict = verdictOf(sessionKey, indexedPublic(hit));
    if (verdict.access === "hidden") {
      continue;
    }
    admitted.push({
      hit,
      speaker: speakerOf(hit, sessionKey, verdict.access === "fenced", isUnverifiedVerdict(verdict)),
    });
  }
  return admitted;
}

/** The chats of a project's membership this reader may see, for the query itself. */
export function readableSessionKeys(sessionKeys: Iterable<string>, reader: ChatHitReader): string[] {
  const accessOf = createPublicChatAccess({ requesterAgentId: reader.requesterAgentId, optIn: reader.publicChats });
  return [...sessionKeys].filter((sessionKey) => accessOf(sessionKey) !== "hidden");
}

/** The speaker as a plain record on the wire. */
export type ChatHitSpeakerWire = {
  kind: ChatRowSpeaker["kind"];
  label: string;
  agent_id: string;
  channel?: string;
  identity?: string;
  untrusted: boolean;
};

function speakerWire(speaker: ChatRowSpeaker): ChatHitSpeakerWire {
  return {
    kind: speaker.kind,
    label: speaker.label,
    agent_id: speaker.agentId,
    ...(speaker.channel ? { channel: speaker.channel } : {}),
    ...(speaker.identity ? { identity: speaker.identity } : {}),
    untrusted: speaker.untrusted,
  };
}

/**
 * The operator's view: every hit kept, each chat hit naming its speaker and
 * whether its chat is public. Nothing is fenced here. The Search page draws the
 * speaker and the public mark as text, but it still renders the hits' title
 * and body highlights, which the indexer builds from stranger text without
 * escaping, as HTML (`dangerouslySetInnerHTML` in `ui/src/pages/Search.tsx`).
 * That is audit item C17, open and parked by the operator with list C
 * (TODO.md); this function does not address it.
 */
export function describeChatHits<T extends Record<string, unknown>>(
  hits: readonly T[],
): Array<T & { speaker?: ChatHitSpeakerWire; public_chat?: boolean }> {
  const groundByKey = new Map<string, ReturnType<typeof publicChatGround> | null>();
  return hits.map((hit) => {
    const sessionKey = hitString(hit, "session_key");
    if (!sessionKey || !FULL_TEXT_CHAT_TYPES.has(hitString(hit, "type") ?? "")) {
      return hit;
    }
    let ground = groundByKey.get(sessionKey);
    if (ground === undefined) {
      ground = publicChatGround(sessionKey) ?? null;
      groundByKey.set(sessionKey, ground);
    }
    // The index's own record is definite; an outage's guess is labelled as one.
    const publicChat = indexedPublic(hit) || ground !== null;
    const unverified = !indexedPublic(hit) && (ground === "marks_unreadable" || ground === "registry_unreadable");
    return {
      ...hit,
      speaker: speakerWire(speakerOf(hit, sessionKey, publicChat, unverified)),
      public_chat: publicChat,
    };
  });
}

/** The hit fields that hold a chat's own words: its title and the matched text. */
const CHAT_TEXT_FIELDS = ["title", "body", "session_title", "_formatted", "hl_title", "hl_body", "hl_session_title"];

function hitText(hit: Record<string, unknown>): string {
  const formatted = (hit._formatted as Record<string, unknown> | undefined) ?? {};
  const read = (key: string) => {
    const value = formatted[key] ?? hit[key];
    return typeof value === "string" ? value.replace(/<\/?mark>/g, "").trim() : "";
  };
  const title = read("session_title") || read("title");
  const body = read("body");
  return [title ? `Chat title: ${title}` : "", body].filter(Boolean).join("\n");
}

/**
 * A raw index hit as an agent may be handed it: an untrusted chat hit loses
 * its text fields, which come back once, fenced, as `untrusted_text`; every
 * chat hit names its speaker and whether its chat is public.
 */
export function agentFacingIndexHit(admitted: AdmittedHit<Record<string, unknown>>): Record<string, unknown> {
  const { hit, speaker } = admitted;
  if (!speaker) {
    return hit;
  }
  const labelled = { ...hit, speaker: speakerWire(speaker), public_chat: speaker.publicChat };
  if (!speaker.untrusted) {
    return labelled;
  }
  const fenced: Record<string, unknown> = { ...labelled };
  for (const field of CHAT_TEXT_FIELDS) {
    delete fenced[field];
  }
  fenced.untrusted_text = fenceChatText(hitText(hit), chatFenceSender(speaker));
  return fenced;
}
