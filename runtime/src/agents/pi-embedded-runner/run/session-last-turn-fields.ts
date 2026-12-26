import { storedTurnScheduledJobs } from "../../../sessions/turn-scheduled-jobs.js";
import type { SessionLastTurn } from "./session-last-turn.js";

/**
 * Where a session's turns run: its transcript, its key, its agent, its
 * workspace and its agent directory. A row's record never stores them. A run
 * that only compacts takes them from the session's live row and the
 * configuration (run/session-turn-place.ts), so no stored record can point a
 * run at another session's transcript or at a folder of its choosing.
 */
export const SESSION_PLACE_FIELDS = [
  "sessionId",
  "sessionKey",
  "agentId",
  "sessionFile",
  "workspaceDir",
  "agentDir",
] as const satisfies ReadonlyArray<keyof SessionLastTurn>;

export type SessionPlaceField = (typeof SESSION_PLACE_FIELDS)[number];

/**
 * What a row's record keeps of a turn, by name: what shaped the turn's
 * request and the live row cannot give. An allow list, so a field a run gains
 * is stored only once it is named here; `EveryLastTurnFieldClassified` below
 * fails to compile while a field of a turn is neither stored nor a place.
 */
export const STORED_LAST_TURN_FIELDS = [
  // The channel, the sender and the chat, which choose the prompt and the tools.
  "messageChannel",
  "messageProvider",
  "agentAccountId",
  "origin",
  "trigger",
  "messageTo",
  // Where a scheduled job's answer went: a repeat of the turn has its tools, which are judged by it.
  "answerTarget",
  "messageThreadId",
  "groupId",
  "groupChannel",
  "groupSpace",
  "spawnedBy",
  "senderId",
  "senderName",
  "senderUsername",
  "senderE164",
  "senderIsOwner",
  "telephonyTurn",
  "ownerAuthoritySource",
  "closedToSteering",
  "currentChannelId",
  "currentThreadTs",
  "currentMessageId",
  "replyToMode",
  "requireExplicitMessageTarget",
  "disableMessageTool",
  "allowGatewaySubagentBinding",
  "inputProvenance",
  "messageOrigin",
  // The scheduled jobs whose run it was, with their maker stamps: a repeat of the turn carries them as the turn did.
  "scheduledJobs",
  "scheduledJobMakers",
  // A repeat of a turn without owner authority has none either.
  "ownerAuthorityWithheld",
  "teamChat",
  "ownerNumbers",
  "attended",
  "lane",
  // The model, the account and how the model is asked.
  "provider",
  "model",
  "authProfileId",
  "authProfileIdSource",
  "allowedProfileIds",
  "allowedInOrder",
  // Only ever stops a repeat of the turn: it lets in no account.
  "pickedAccountId",
  "poolId",
  "thinkLevel",
  "fastMode",
  "chatFastMode",
  "verboseLevel",
  "reasoningLevel",
  "toolResultFormat",
  "suppressToolErrorWarnings",
  "streamParams",
  "enforceFinalTag",
  // The system prompt and the tools.
  "skillsSnapshot",
  "clientTools",
  "disableTools",
  "bootstrapContextMode",
  "bootstrapContextRunKind",
  "bootstrapPromptWarningSignaturesSeen",
  "bootstrapPromptWarningSignature",
  "execOverrides",
  "bashElevated",
  "extraSystemPrompt",
] as const satisfies ReadonlyArray<keyof SessionLastTurn>;

type StoredLastTurnField = (typeof STORED_LAST_TURN_FIELDS)[number];

/** What a row's record gives back: a turn without its place. */
export type StoredLastTurnFields = Pick<SessionLastTurn, StoredLastTurnField>;

type MustBeNever<T extends never> = T;
/** Compiles only while every field of a turn is stored or is a place field. */
export type EveryLastTurnFieldClassified = MustBeNever<
  Exclude<keyof SessionLastTurn, StoredLastTurnField | SessionPlaceField>
>;

/**
 * Pure. The allow-listed fields of a record, whatever else it holds. A record
 * an older build stored with the single `scheduledJob` gives it back as
 * `scheduledJobs` (`storedTurnScheduledJobs`), so a repeat of that turn still
 * carries its job.
 */
export function pickStoredLastTurnFields(record: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const field of STORED_LAST_TURN_FIELDS) {
    if (Object.hasOwn(record, field) && record[field] !== undefined) {
      picked[field] = record[field];
    }
  }
  const scheduledJobs = storedTurnScheduledJobs(record);
  if (scheduledJobs) {
    picked.scheduledJobs = scheduledJobs;
  }
  return picked;
}
