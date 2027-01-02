/**
 * Transcript and broadcast redaction for failure entries whose account names, reasons, and next steps are shown only to
 * the owner (`cardOnly` entries and `modelFailure.noAnswer` payloads).
 */

import { CONTACT_FAILURE_TEXT } from "../canon/contact-failure.js";
import { LEGACY_TRANSCRIPT_KEYS } from "../canon/legacy-names.js";
import { OWNER_FAILURE_LEAD, shortenOwnerFailureIn } from "./owner-failure-text.js";
import {
  isCardOnlySystemEntry,
  isTypedSystemEntry,
  readSystemEntryMeta,
  readSystemEntryType,
} from "./system-entry-reader.js";
import { formatSystemEntryText } from "./system-entry.js";

const NEUTRAL_FAILURE_TITLE = "Couldn't answer right now";
const NEUTRAL_FAILURE_TEXT = formatSystemEntryText(CONTACT_FAILURE_TEXT);
export const RESTART_RESUME_FAILED_NEUTRAL_TEXT =
  "The gateway restarted while this conversation was mid-response, and the automatic resume failed. " +
  "Nothing has run since the restart. Do not resume the unfinished work on your own: wait for the next " +
  "message, and before acting on it, check the state of anything the interrupted turn may have left part-way.";
const NEUTRAL_RESTART_RESUME_FAILED_TEXT = formatSystemEntryText(RESTART_RESUME_FAILED_NEUTRAL_TEXT);
const MODEL_WALK_ERROR_RE = /\b(?:All models failed|ModelFallbackFailureError)\b/i;
const SCHEDULED_TASK_PREFIX_RE = /^("[^"\r\n]+")\s+did not finish:/;

/** Whether a string carries raw terminal model-walk failure detail intended for the owner. */
export function hasModelWalkErrorText(text: string | undefined): boolean {
  return typeof text === "string" && (MODEL_WALK_ERROR_RE.test(text) || text.includes(OWNER_FAILURE_LEAD));
}

/** Replaces raw model-walk detail in a scheduled-task failure line or preview snippet for non-owners. */
export function redactScheduledTaskFailureTextForNonOwner(text: string, jobName?: string): string {
  if (!hasModelWalkErrorText(text)) {
    return text;
  }
  const cleanName = typeof jobName === "string" ? jobName.trim() : "";
  if (cleanName) {
    return `"${cleanName}" did not finish: ${CONTACT_FAILURE_TEXT}`;
  }
  const prefixed = SCHEDULED_TASK_PREFIX_RE.exec(text.trimStart());
  if (prefixed?.[1]) {
    return `${prefixed[1]} did not finish: ${CONTACT_FAILURE_TEXT}`;
  }
  return CONTACT_FAILURE_TEXT;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function systemMetaHasNoAnswer(system: unknown): boolean {
  const data = asRecord(asRecord(system)?.data);
  const modelFailure = asRecord(data?.modelFailure);
  return asRecord(modelFailure?.noAnswer) !== undefined;
}

/** Whether this transcript message carries a `modelFailure.noAnswer` card payload in any system metadata slot. */
export function isNoAnswerFailureMessage(message: unknown): boolean {
  const record = asRecord(message);
  if (!record) {
    return false;
  }
  return (
    systemMetaHasNoAnswer(record.playerOneSystem) ||
    systemMetaHasNoAnswer(record[LEGACY_TRANSCRIPT_KEYS.system]) ||
    systemMetaHasNoAnswer(asRecord(record.__playerOne)?.system)
  );
}

function systemMetaHasOwnerFailure(system: unknown): boolean {
  const data = asRecord(asRecord(system)?.data);
  if (!data) {
    return false;
  }
  const modelFailure = asRecord(data.modelFailure);
  if (asRecord(modelFailure?.noAnswer) !== undefined) {
    return true;
  }
  return typeof data.rawError === "string" && hasModelWalkErrorText(data.rawError);
}

function hasOwnerFailureSystemMessage(message: unknown): boolean {
  const record = asRecord(message);
  if (!record) {
    return false;
  }
  if (
    systemMetaHasOwnerFailure(record.playerOneSystem) ||
    systemMetaHasOwnerFailure(record[LEGACY_TRANSCRIPT_KEYS.system]) ||
    systemMetaHasOwnerFailure(asRecord(record.__playerOne)?.system)
  ) {
    return true;
  }
  return isTypedSystemEntry(record) && messageHasModelWalkText(record);
}
/** Neutral modelFailure shape without account names, profile IDs, pool names, per-account reasons, or press state. */
export function redactModelFailureForNonOwner(): Record<string, unknown> {
  return {
    reason: "unknown",
    title: NEUTRAL_FAILURE_TITLE,
    message: CONTACT_FAILURE_TEXT,
    action: { label: "Check accounts", path: "/admin/accounts" },
    attempts: [],
    availableProviders: [],
    trace: [],
    why: "",
    errors: [],
    remedy: "",
  };
}

function redactSystemMeta(system: unknown): { value: unknown; changed: boolean } {
  const rec = asRecord(system);
  if (!rec) {
    return { value: system, changed: false };
  }
  const data = asRecord(rec.data);
  if (!data) {
    return { value: system, changed: false };
  }
  const hasNoAnswer = asRecord(asRecord(data.modelFailure)?.noAnswer) !== undefined;
  const hasRawWalkError = typeof data.rawError === "string" && hasModelWalkErrorText(data.rawError);
  if (!hasNoAnswer && !hasRawWalkError) {
    return { value: system, changed: false };
  }
  const nextData: Record<string, unknown> = {
    ...data,
    ...(hasNoAnswer || asRecord(data.modelFailure) !== undefined
      ? { modelFailure: redactModelFailureForNonOwner() }
      : {}),
  };
  delete nextData.rawError;
  delete nextData.provider;
  return { value: { ...rec, data: nextData }, changed: true };
}

function messageHasModelWalkText(record: Record<string, unknown>): boolean {
  if (typeof record.content === "string" && hasModelWalkErrorText(record.content)) {
    return true;
  }
  if (Array.isArray(record.content)) {
    for (const block of record.content) {
      const text = asRecord(block)?.text;
      if (typeof text === "string" && hasModelWalkErrorText(text)) {
        return true;
      }
    }
  }
  return typeof record.text === "string" && hasModelWalkErrorText(record.text);
}

function redactScheduledTaskFailureMessageForNonOwner(message: unknown): unknown {
  const record = asRecord(message);
  if (!record) {
    return message;
  }
  const scheduled = asRecord(record.playerOneScheduledTask);
  if (!scheduled || scheduled.status !== "error") {
    return message;
  }
  if (scheduled.ownerFailure !== true && !messageHasModelWalkText(record)) {
    return message;
  }
  const jobName = typeof scheduled.jobName === "string" ? scheduled.jobName.trim() : "";
  const neutralText = jobName ? `"${jobName}" did not finish: ${CONTACT_FAILURE_TEXT}` : CONTACT_FAILURE_TEXT;
  const next: Record<string, unknown> = { ...record };
  if (typeof record.content === "string") {
    next.content = neutralText;
  } else if (Array.isArray(record.content)) {
    next.content = [{ type: "text", text: neutralText }];
  }
  if (typeof record.text === "string") {
    next.text = neutralText;
  }
  return next;
}

function redactSubagentAnnounceFailureForNonOwner(message: unknown): unknown {
  const record = asRecord(message);
  if (!record || record.role !== "user") {
    return message;
  }
  const provenance = asRecord(record.provenance);
  if (provenance?.kind !== "inter_session" || provenance?.sourceTool !== "subagent_announce") {
    return message;
  }
  if (!messageHasModelWalkText(record)) {
    return message;
  }
  const next: Record<string, unknown> = { ...record };
  if (typeof record.content === "string") {
    next.content = CONTACT_FAILURE_TEXT;
  } else if (Array.isArray(record.content)) {
    next.content = [{ type: "text", text: CONTACT_FAILURE_TEXT }];
  }
  if (typeof record.text === "string") {
    next.text = CONTACT_FAILURE_TEXT;
  }
  return next;
}

function systemMetaIsFailedRestartResume(system: unknown): boolean {
  const rec = asRecord(system);
  return rec?.type === "gateway-restart" && asRecord(rec.data)?.resumeFailed === true;
}

/** Whether this transcript message is a `gateway-restart` entry recording a failed automatic resume. */
export function isFailedRestartResumeMessage(message: unknown): boolean {
  const record = asRecord(message);
  if (!record) {
    return false;
  }
  return (
    systemMetaIsFailedRestartResume(record.playerOneSystem) ||
    systemMetaIsFailedRestartResume(record[LEGACY_TRANSCRIPT_KEYS.system]) ||
    systemMetaIsFailedRestartResume(asRecord(record.__playerOne)?.system)
  );
}

function redactFailedRestartResumeMeta(system: unknown): { value: unknown; changed: boolean } {
  const rec = asRecord(system);
  if (!rec || !systemMetaIsFailedRestartResume(rec)) {
    return { value: system, changed: false };
  }
  const data = asRecord(rec.data);
  if (!data) {
    return { value: system, changed: false };
  }
  const hasDetail = "rawError" in data || "modelFailure" in data || "provider" in data || "error" in data;
  if (!hasDetail) {
    return { value: system, changed: false };
  }
  const nextData: Record<string, unknown> = { ...data };
  delete nextData.rawError;
  delete nextData.modelFailure;
  delete nextData.provider;
  delete nextData.error;
  return { value: { ...rec, data: nextData }, changed: true };
}

/**
 * Strips raw failure detail from a `gateway-restart` (`resumeFailed: true`) entry while keeping the static
 * restart-interrupted notice without any parenthetical error text.
 */
export function redactFailedRestartResumeMessageForNonOwner(message: unknown): unknown {
  if (!isFailedRestartResumeMessage(message)) {
    return message;
  }
  const record = asRecord(message);
  if (!record) {
    return message;
  }
  let changed = false;
  const next: Record<string, unknown> = { ...record };
  for (const key of ["playerOneSystem", LEGACY_TRANSCRIPT_KEYS.system] as const) {
    if (key in record) {
      const redacted = redactFailedRestartResumeMeta(record[key]);
      if (redacted.changed) {
        next[key] = redacted.value;
        changed = true;
      }
    }
  }
  const marker = asRecord(record.__playerOne);
  if (marker && "system" in marker) {
    const redacted = redactFailedRestartResumeMeta(marker.system);
    if (redacted.changed) {
      next.__playerOne = { ...marker, system: redacted.value };
      changed = true;
    }
  }
  if (typeof record.content === "string") {
    if (record.content !== NEUTRAL_RESTART_RESUME_FAILED_TEXT) {
      next.content = NEUTRAL_RESTART_RESUME_FAILED_TEXT;
      changed = true;
    }
  } else if (Array.isArray(record.content)) {
    const alreadyNeutral =
      record.content.length === 1 &&
      asRecord(record.content[0])?.type === "text" &&
      asRecord(record.content[0])?.text === NEUTRAL_RESTART_RESUME_FAILED_TEXT;
    if (!alreadyNeutral) {
      next.content = [{ type: "text", text: NEUTRAL_RESTART_RESUME_FAILED_TEXT }];
      changed = true;
    }
  }
  if (typeof record.text === "string" && record.text !== NEUTRAL_RESTART_RESUME_FAILED_TEXT) {
    next.text = NEUTRAL_RESTART_RESUME_FAILED_TEXT;
    changed = true;
  }
  return changed ? next : message;
}

/** Replaces a `modelFailure.noAnswer` or scheduled-task model-walk failure entry's text with neutral copy. */
export function redactFailureMessageForNonOwner(message: unknown): unknown {
  if (isFailedRestartResumeMessage(message)) {
    return redactFailedRestartResumeMessageForNonOwner(message);
  }
  if (!hasOwnerFailureSystemMessage(message)) {
    return redactSubagentAnnounceFailureForNonOwner(redactScheduledTaskFailureMessageForNonOwner(message));
  }
  const record = asRecord(message);
  if (!record) {
    return message;
  }
  const next: Record<string, unknown> = { ...record };
  for (const key of ["playerOneSystem", LEGACY_TRANSCRIPT_KEYS.system] as const) {
    if (key in record) {
      const redacted = redactSystemMeta(record[key]);
      if (redacted.changed) {
        next[key] = redacted.value;
      }
    }
  }
  const marker = asRecord(record.__playerOne);
  if (marker && "system" in marker) {
    const redacted = redactSystemMeta(marker.system);
    if (redacted.changed) {
      next.__playerOne = { ...marker, system: redacted.value };
    }
  }
  if (typeof record.content === "string") {
    next.content = NEUTRAL_FAILURE_TEXT;
  } else if (Array.isArray(record.content)) {
    next.content = [{ type: "text", text: NEUTRAL_FAILURE_TEXT }];
  }
  if (typeof record.text === "string") {
    next.text = NEUTRAL_FAILURE_TEXT;
  }
  return next;
}

const NON_OWNER_HIDDEN_SYSTEM_TYPES = new Set<string>([
  "usage-notice",
  "provider-sign-in",
  "connection-status",
  "agent-confirmed",
]);

/**
 * Whether a transcript message is an account, connection, plan-usage, or confirmation system entry withheld from
 * non-owner readers and broadcasts.
 */
export function isNonOwnerHiddenSystemEntry(message: unknown): boolean {
  const type = readSystemEntryType(message);
  return type !== undefined && NON_OWNER_HIDDEN_SYSTEM_TYPES.has(type);
}

/** Whether a transcript message is an `account-failover` system entry withheld from non-owner readers. */
export function isAccountFailoverSystemEntry(message: unknown): boolean {
  return readSystemEntryType(message) === "account-failover";
}

/**
 * Whether a transcript message is a non-sandboxed `account-failover` row whose text carries operator account labels
 * without a separate `data.operatorText` stand-in split.
 */
export function isNonSandboxedAccountFailoverEntry(message: unknown): boolean {
  if (!isAccountFailoverSystemEntry(message)) {
    return false;
  }
  const record = asRecord(message);
  if (!record) {
    return false;
  }
  for (const candidate of [
    record.playerOneSystem,
    record[LEGACY_TRANSCRIPT_KEYS.system],
    asRecord(record.__playerOne)?.system,
  ]) {
    const meta = asRecord(candidate);
    if (meta?.type !== "account-failover") {
      continue;
    }
    const data = asRecord(meta.data);
    if (!data) {
      return false;
    }
    if (typeof data.operatorText === "string" && data.operatorText.trim()) {
      return false;
    }
    if (
      data.fromProfileId !== undefined ||
      data.toProfileId !== undefined ||
      data.fromLabel !== undefined ||
      data.toLabel !== undefined ||
      data.poolId !== undefined
    ) {
      return true;
    }
  }
  return false;
}

/** Whether a transcript system entry is withheld from outside-turn model context and tool reads. */
export function isOutsideTurnHiddenSystemEntry(message: unknown): boolean {
  const meta = readSystemEntryMeta(message);
  return (
    meta?.type === "model-fallback" ||
    (meta?.type === "system-notice" && asRecord(meta.data)?.source === "account-pools")
  );
}

/** Filters a single transcript row for a non-owner reader: omits `cardOnly` rows and neutralizes `noAnswer` rows. */
export function filterTranscriptMessageForNonOwner(
  message: unknown,
  opts?: { omitOutsideTurnNotices?: boolean },
): { drop: true } | { drop: false; message: unknown; changed: boolean } {
  if (
    isCardOnlySystemEntry(message) ||
    isNonOwnerHiddenSystemEntry(message) ||
    isAccountFailoverSystemEntry(message) ||
    (opts?.omitOutsideTurnNotices === true && isOutsideTurnHiddenSystemEntry(message))
  ) {
    return { drop: true };
  }
  const redacted = shortenOwnerFailureIn(redactFailureMessageForNonOwner(message));
  return { drop: false, message: redacted, changed: redacted !== message };
}

/** Filters a single transcript row for a non-owner agent tool reader, also dropping outside-turn notices. */
export function filterTranscriptMessageForOutsideReader(
  message: unknown,
): { drop: true } | { drop: false; message: unknown; changed: boolean } {
  return filterTranscriptMessageForNonOwner(message, { omitOutsideTurnNotices: true });
}

/** Filters a list of transcript rows for a non-owner reader, preserving reference identity when nothing changes. */
export function filterTranscriptMessagesForNonOwner(
  messages: readonly unknown[],
  opts?: { omitOutsideTurnNotices?: boolean },
): unknown[] {
  let changed = false;
  const out: unknown[] = [];
  for (const message of messages) {
    const result = filterTranscriptMessageForNonOwner(message, opts);
    if (result.drop) {
      changed = true;
      continue;
    }
    if (result.changed) {
      changed = true;
    }
    out.push(result.message);
  }
  return changed ? out : (messages as unknown[]);
}

/** Neutralizes raw model-walk error strings before outbound scheduled-job failure alerts are sent to channels. */
export function sanitizeCronFailureAlertError(error: string | undefined): string {
  const trimmed = error?.trim();
  if (!trimmed) {
    return "unknown error";
  }
  return hasModelWalkErrorText(trimmed) ? CONTACT_FAILURE_TEXT : trimmed;
}
