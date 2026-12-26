/**
 * What every agent's prompt says about the operator, from their card.
 *
 * WHO SEES WHAT (the design agreed on 2026-09-23 that retires USER.md, and
 * the coordinator's ruling of 2026-09-24 on the zone):
 *   - a non-sandboxed agent in the operator's own chats gets the card's notes
 *     for agents, under `About the operator`, where USER.md used to sit, with
 *     the language the operator's voice notes are transcribed in (or a nudge
 *     to set it), and one line naming the zone to give the operator local
 *     times in: the card's, else the browser's, marked as a hint, never the
 *     server's. Its per-turn time line is printed in that zone too, and a
 *     voice note in the chat is transcribed with the card's language;
 *   - a sandboxed agent, and any agent in a chat somebody on another instance
 *     started, gets the operator's name only: no notes, no zone line, and a
 *     per-turn time line in UTC as before. Where the operator is would tell a
 *     customer-facing agent, and whoever is typing to it, where they live. A
 *     voice note there is somebody else speaking, so its language is detected.
 *
 * `withholdsOperatorFacts` is the one rule for which turns are the second
 * kind; the prompt builder, every per-turn time line and every voice-note
 * transcription route read it.
 *
 * Both are read through `infra/operator-card-facts.ts` and
 * `infra/operator-time-zone.ts`, which the gateway primes at boot, so a
 * process that never did renders nothing here and opens no store. An operator
 * who has not given a name goes by Player One in their own chats (operator
 * ruling, 2026-10-16), so their card is never silent there; the name-only
 * block says nothing for them, because, like the A2A wire, it never passes a
 * made-up name to somebody else.
 */

import { resolveA2aHostedTurn } from "../../a2a/conversation/hosted-turn.js";
import { DEFAULT_OPERATOR_NAME } from "../../canon/default-names.js";
import { channelCanAnswerAsOperator } from "../../channels/operator/inbound-authority.js";
import {
  isOperatorChannelDirectChat,
  readOperatorCardFacts,
  type OperatorActiveModeFact,
} from "../../infra/operator-card-facts.js";
import { resolveOperatorLanguage } from "../../infra/operator-language.js";
import { resolveOperatorTimeZone } from "../../infra/operator-time-zone.js";
import { speechLanguageName } from "../../infra/speech-language.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { externalDirectChatOf } from "../../sessions/external-direct-chat.js";
import { isCronSessionKey, parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import { MAX_LINEAGE_DEPTH } from "../../sessions/session-lineage.js";
import {
  readSessionParentKeys,
  readSessionSharedChat,
  readSessionStart,
  readSessionStartedBy,
} from "../../sessions/session-origin.js";
import { getVoiceSession } from "../../voice/sessions.js";
import { isUnconfirmedPinHoldingMetadata, readTelephonyCallMetadata } from "../../voice/telephony/entries.js";
import { isAgentJailed } from "../policy/local-resource-principal.js";
import { isContactsChat, isSharedChatKey, isVoiceCallExtensionSessionKey } from "../tools/policy/inside-session.js";
import { renderPromptFileBlock } from "./file-blocks.js";

export type WithholdsOperatorFactsParams = {
  agentId?: string;
  sessionKey?: string;
  /** Whether the turn is on a telephony phone call (`telephonyTurn`). */
  telephonyTurn?: boolean;
  /** Whether the turn's sender is authenticated as the operator (`senderIsOwner`). */
  senderIsOwner?: boolean;
};

function isTelephonyCallerSessionKey(sessionKey: string): boolean {
  const key = sessionKey.trim().toLowerCase();
  const rest = parseAgentSessionKey(key)?.rest ?? key;
  return rest === "telephony" || rest.startsWith("telephony:");
}

function isNonOperatorInboundChannelKey(sessionKey: string): boolean {
  const key = sessionKey.trim().toLowerCase();
  const rest = parseAgentSessionKey(key)?.rest ?? key;
  if (!rest) {
    return false;
  }
  const channelToken = rest.split(":")[0];
  return Boolean(channelToken && !channelCanAnswerAsOperator(channelToken));
}

function isContactOrNonOperatorChannelChat(sessionKey: string): boolean {
  if (isNonOperatorInboundChannelKey(sessionKey)) {
    return true;
  }
  const chat = externalDirectChatOf(sessionKey);
  if (!chat) {
    return false;
  }
  if (!channelCanAnswerAsOperator(chat.channel)) {
    return true;
  }
  if (!isContactsChat(sessionKey)) {
    return false;
  }
  return !isOperatorChannelDirectChat(chat);
}

function isSharedChatForOperatorFacts(sessionKey: string): boolean {
  if (isSharedChatKey(sessionKey)) {
    return true;
  }
  try {
    return readSessionSharedChat(sessionKey);
  } catch {
    return true;
  }
}

/**
 * Whether `sessionKey` currently holds an unconfirmed inbound phone-PIN holding
 * chat (`ownerNumber: true`, `ownerAuthority !== true`, `holdingTargetSessionKey`
 * set). While true, the prompt leaves out the operator section and `MEMORY.md`.
 */
export function isUnconfirmedPinHoldingSession(sessionKey: string | undefined): boolean {
  const trimmed = sessionKey?.trim();
  if (!trimmed) {
    return false;
  }
  const live = getVoiceSession({ sessionKey: trimmed });
  return isUnconfirmedPinHoldingMetadata(live ? readTelephonyCallMetadata(live) : undefined);
}

/**
 * Does this turn withhold operator card notes and time zone? True for a
 * sandboxed agent, a chat somebody on another instance started
 * (`resolveA2aHostedTurn`, which answers "hosted" when its store will not
 * read), an unconfirmed telephony PIN holding chat, any group or channel chat
 * (shared chat), any external channel contact DM (whose peer is not the
 * operator), and any non-owner phone caller (telephony turn or per-caller
 * telephony chat without owner authentication). The agent is the one given,
 * else the session key's.
 */
export function withholdsOperatorFacts(params: WithholdsOperatorFactsParams): boolean {
  const sessionKey = params.sessionKey?.trim() || undefined;
  const agentId = params.agentId?.trim() || (sessionKey ? resolveAgentIdFromSessionKey(sessionKey) : undefined);
  if (agentId && isAgentJailed(agentId, { sessionKey })) {
    return true;
  }
  if (params.telephonyTurn === true && params.senderIsOwner !== true) {
    return true;
  }
  if (!sessionKey) {
    return false;
  }
  if (resolveA2aHostedTurn(sessionKey.toLowerCase())) {
    return true;
  }
  if (isUnconfirmedPinHoldingSession(sessionKey)) {
    return true;
  }
  if (isVoiceCallExtensionSessionKey(sessionKey)) {
    return true;
  }
  if (isSharedChatForOperatorFacts(sessionKey)) {
    return true;
  }
  if (isContactOrNonOperatorChannelChat(sessionKey)) {
    return true;
  }
  if (isTelephonyCallerSessionKey(sessionKey) && !(params.telephonyTurn === true && params.senderIsOwner === true)) {
    return true;
  }
  return false;
}

const MACHINE_CALLER_KINDS: ReadonlySet<string> = new Set([
  "hook",
  "software",
  "openai",
  "openai-user",
  "openresponses",
  "openresponses-user",
]);

/** A chat a webhook, HTTP API or software caller opens, by its key. */
function isMachineCallerSessionKey(sessionKey: string): boolean {
  const key = sessionKey.trim().toLowerCase();
  const rest = parseAgentSessionKey(key)?.rest ?? key;
  const kind = rest.split(":")[0];
  return Boolean(kind && MACHINE_CALLER_KINDS.has(kind));
}

function isCronKey(sessionKey: string): boolean {
  const key = sessionKey.trim().toLowerCase();
  return isCronSessionKey(key) || key.startsWith("cron:");
}

/**
 * Whether a chat is somebody else's by its own key and the origin its row
 * records, any but the operator's. Two kinds take the turn's owner authority
 * as well: the operator's own phone chat (on a live phone call), which records
 * a caller's origin, and a scheduled run, which has it only when the operator
 * made the job (`cron/isolated-agent/run.ts`).
 */
function isSomebodyElsesChat(
  sessionKey: string,
  start: ReturnType<typeof readSessionStart>,
  turn?: Pick<WithholdsOperatorFactsParams, "telephonyTurn" | "senderIsOwner">,
): boolean {
  if (isMachineCallerSessionKey(sessionKey)) {
    return true;
  }
  const startedBy = readSessionStartedBy(sessionKey);
  if (startedBy?.toLowerCase().startsWith("software:")) {
    return true;
  }
  if (start.origin !== undefined && start.origin !== "operator") {
    const ownPhoneChat =
      start.origin === "phone" && !start.agentCreated && turn?.telephonyTurn === true && turn?.senderIsOwner === true;
    return !ownPhoneChat;
  }
  return isCronKey(sessionKey) && turn?.senderIsOwner !== true;
}

/**
 * Whether this session, or any chat it descends from (following current lead,
 * original starter and stored root across helpers, harnesses and moved chats),
 * is not the operator's own (`isSomebodyElsesChat`). A helper of a scheduled
 * run goes by the origin its own row records, which is the job's maker's. A
 * store that will not read, a cycle, or a chain past `MAX_LINEAGE_DEPTH` says
 * yes.
 */
function belongsToSomebodyElse(
  sessionKey: string,
  turn?: Pick<WithholdsOperatorFactsParams, "telephonyTurn" | "senderIsOwner">,
): boolean {
  try {
    const start = readSessionStart(sessionKey);
    if (isSomebodyElsesChat(sessionKey, start, turn)) {
      return true;
    }
    const cleared = new Set<string>();
    const active = new Set<string>([sessionKey.trim().toLowerCase()]);
    const ancestorBelongsToSomebodyElse = (currentKey: string, depth: number): boolean => {
      const parents = readSessionParentKeys(currentKey);
      for (const parent of parents) {
        if (depth >= MAX_LINEAGE_DEPTH) {
          return true;
        }
        const folded = parent.trim().toLowerCase();
        if (active.has(folded)) {
          return true;
        }
        if (cleared.has(folded)) {
          continue;
        }
        if (isCronKey(parent)) {
          if (start.origin !== "operator") {
            return true;
          }
          cleared.add(folded);
          continue;
        }
        if (withholdsOperatorFacts({ sessionKey: parent }) || isSomebodyElsesChat(parent, readSessionStart(parent))) {
          return true;
        }
        active.add(folded);
        const blocked = ancestorBelongsToSomebodyElse(parent, depth + 1);
        active.delete(folded);
        if (blocked) {
          return true;
        }
        cleared.add(folded);
      }
      return false;
    };
    return ancestorBelongsToSomebodyElse(sessionKey, 0);
  } catch {
    return true;
  }
}

/**
 * Does this turn's prompt leave out the agent's memory notes: `MEMORY.md` /
 * `memory.md` and its primary Memory Space's `READ.md`? An ordinary agent's go
 * into the operator's own chats, the runs of jobs the operator made, and the
 * helpers started from either (`withholdsOperatorFacts`,
 * `belongsToSomebodyElse`). It is the chat that decides, not who writes a turn
 * in it. A sandboxed agent's are written for the people it serves, so they
 * follow its prompt config and its registered Space.
 */
export function withholdsMemoryNotes(params: WithholdsOperatorFactsParams): boolean {
  const sessionKey = params.sessionKey?.trim() || undefined;
  const agentId = params.agentId?.trim() || (sessionKey ? resolveAgentIdFromSessionKey(sessionKey) : undefined);
  if (agentId && isAgentJailed(agentId, { sessionKey })) {
    return isUnconfirmedPinHoldingSession(sessionKey);
  }
  return (
    withholdsOperatorFacts(params) ||
    (sessionKey !== undefined &&
      belongsToSomebodyElse(sessionKey, {
        telephonyTurn: params.telephonyTurn,
        senderIsOwner: params.senderIsOwner,
      }))
  );
}

const MEMORY_NOTES_WITHHELD_LINE =
  "Your memory notes (MEMORY.md and your primary Memory Space's READ.md) are not loaded in this chat.";

/**
 * The line that stands in for the memory notes in a group or contact chat that is given none (`withholdsMemoryNotes`),
 * so the agent there doesn't take them for lost. Empty in every other chat. It follows the chat and never the turn, so
 * it is cached context.
 */
export function memoryNotesWithheldLine(sessionKey: string | undefined): string {
  const key = sessionKey?.trim();
  return key && (isSharedChatForOperatorFacts(key) || isContactOrNonOperatorChannelChat(key))
    ? MEMORY_NOTES_WITHHELD_LINE
    : "";
}

/**
 * The zone a turn's per-turn time line is printed in: the operator's for a
 * turn that may know it, else undefined, which prints UTC.
 */
export function operatorTimeZoneForTurn(params: WithholdsOperatorFactsParams): string | undefined {
  return withholdsOperatorFacts(params) ? undefined : resolveOperatorTimeZone()?.timeZone;
}

/**
 * The language a turn's voice notes are transcribed in: the card's, for a turn
 * where the operator is the one speaking; else undefined, which leaves the
 * transcriber to detect it. The one resolver every voice-note route reads.
 */
export function operatorLanguageForTurn(params: WithholdsOperatorFactsParams): string | undefined {
  // The card's, else the browser's language as a hint (operator, 2026-09-26),
  // so a card with no language no longer leaves a short clip to detection.
  return withholdsOperatorFacts(params) ? undefined : resolveOperatorLanguage()?.language;
}

/**
 * What the operator's own chats are told about the language on the card: the
 * one sentence that lets an agent keep it, since only an agent sets it
 * (operator, 2026-09-24: "cant the agent set that, based on the language it's
 * using currently with the operator?").
 */
function operatorLanguageSentence(language: string | undefined): string {
  return language
    ? `The operator's voice notes are transcribed as ${speechLanguageName(language)} (\`${language}\`); if you and they switch to another language for good, change it with \`operator_notes\` (\`set_language\`).`
    : "The operator's language is not on their card yet: once you know which language you speak together, set it with `operator_notes` (`set_language`) so their voice notes are transcribed in it.";
}

/**
 * Who the operator is, in the operator's own chats: their name, or Player One
 * while their card has none (operator ruling, 2026-10-16). Said as a default,
 * so an agent knows the name is still theirs to give, with the write that
 * shows it everywhere the moment they give it.
 */
function operatorNameSentence(name: string | undefined): string {
  return name
    ? `The operator is ${name}.`
    : `The operator has not given their name yet, so they go by ${DEFAULT_OPERATOR_NAME} until they do; when they tell you it, put it on their card with \`operator_notes\` (\`set_name\`).`;
}

/** The heading the card's notes sit under in a non-sandboxed agent's prompt. */
export const OPERATOR_NOTES_BLOCK_LABEL = "About the operator";

/** The heading of the name-only block. */
export const OPERATOR_NAME_BLOCK_LABEL = "Operator";

export type OperatorPromptScope = "notes" | "name-only";

function formatModeEndClock(endsAt: string, timeZone: string | undefined): string | null {
  const ms = Date.parse(endsAt);
  if (!Number.isFinite(ms)) {
    return null;
  }
  const date = new Date(ms);
  const zone = timeZone?.trim() || "UTC";
  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone: zone,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(date);
  } catch {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone: "UTC",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(date);
  }
}

function singleLinePromptField(raw: string | undefined, maxLen = 100): string {
  if (!raw) {
    return "";
  }
  return raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

/** One static active-mode line on the operator's card (A7, N-09). Never a ticking countdown. */
function operatorModeSentence(activeMode: OperatorActiveModeFact | undefined, timeZone: string | undefined): string {
  const modeName = singleLinePromptField(activeMode?.name, 100);
  if (!modeName) {
    return "";
  }
  const parts: string[] = [];
  const setBy = singleLinePromptField(activeMode?.setBy, 80);
  if (setBy) {
    parts.push(`set by ${setBy}`);
  }
  if (activeMode?.endsAt) {
    const until = formatModeEndClock(activeMode.endsAt, timeZone);
    if (until) {
      parts.push(`until ${until}`);
    }
  }
  const suffix = parts.length > 0 ? ` (${parts.join(", ")})` : "";
  return `Notification mode: ${modeName}${suffix}.`;
}

/** The operator's block for this turn, as a prompt file block, or "". */
export function buildOperatorPromptBlock(scope: OperatorPromptScope): string {
  const facts = readOperatorCardFacts();
  const name = facts?.name;
  if (scope === "name-only") {
    return name ? renderPromptFileBlock(OPERATOR_NAME_BLOCK_LABEL, `The operator of this instance is ${name}.`) : "";
  }
  if (!facts) {
    return "";
  }
  const notes = facts.agentNotes?.trim();
  const who = operatorNameSentence(name);
  const language = operatorLanguageSentence(facts.language);
  const modeLine = operatorModeSentence(facts.activeMode, facts.timezone);
  const modeSuffix = modeLine ? ` ${modeLine}` : "";
  if (!notes) {
    return renderPromptFileBlock(
      OPERATOR_NOTES_BLOCK_LABEL,
      `${who} Keep what they tell you about themselves with \`operator_notes\`. ${language}${modeSuffix}`,
    );
  }
  const lead = `${who} These notes about them are on their contact card and shared by every agent here; keep them current with \`operator_notes\`. ${language}${modeSuffix}`;
  return renderPromptFileBlock(OPERATOR_NOTES_BLOCK_LABEL, `${lead}\n\n${notes}`);
}

/** The base prompt's time zone line, or "" when the operator's zone is not known. */
export function buildOperatorTimeZoneLine(): string {
  const zone = resolveOperatorTimeZone();
  if (!zone) {
    return "";
  }
  return zone.source === "card"
    ? `Please use local times for the operator: ${zone.timeZone}`
    : `Please use local times for the operator: ${zone.timeZone} (their browser's zone, a hint not yet confirmed on their card)`;
}
