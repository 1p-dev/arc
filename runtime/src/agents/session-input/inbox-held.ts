/**
 * Identification, SQL predicates, and wire projection for Inbox reply and
 * answer rows kept in `session_input_queue` (either waiting out an outage or
 * account cooldown, or held after giving up).
 *
 * Kept as a pure leaf module so `store.ts`, `service.ts`, `gateway.ts`, and
 * `inbox-reply-bridge.ts` share one definition without pulling in the DB or
 * channel stacks.
 */

import type { InboxHeldReply, InboxHeldReplyKind } from "../../channels/operator/inbox-conversation-contract.js";
import { extractAttachmentManifestFromText } from "../../sessions/chat-attachment-manifest-codec.js";
import { OUTAGE_WAIT_NO_RESET } from "./outage-retry.js";
import type { QueuedSessionInput, SessionInput } from "./types.js";

const OPERATOR_REQUEST_ENTRY_TYPE = "operator-request";

/**
 * Stored `attempts` floor on held Inbox rows: strictly above older Arc's
 * `claimAttemptLimit` (12 before #2834, 6000 with #2834). Stepping back to an
 * older Arc makes `service.ts` hit `item.attempts >= claimAttemptLimit` before
 * `dispatch`, so an older Arc never sends a held reply by itself and instead
 * dead-letters it cleanly with its words-preserving failure notice. New Arc
 * excludes held rows from `claimReadyHeads` and resets `attempts = 0` on an
 * explicit operator retry.
 */
export const HELD_INBOX_ROLLBACK_ATTEMPTS = 10_000;

export type InboxHoldTarget = {
  requestId: string;
  kind: InboxHeldReplyKind;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function collectFileNames(values: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const name = nonEmptyString(value);
    if (!name || seen.has(name)) {
      continue;
    }
    seen.add(name);
    out.push(name);
  }
  return out;
}

function readAttachmentNamesFromData(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return collectFileNames(value.map((entry) => (isPlainObject(entry) ? entry.fileName : undefined)));
}

/**
 * The Inbox entry (`requestId`) and row kind (`"reply"` or `"answer"`) a queued
 * input belongs to, when it is eligible to be held on terminal failure instead
 * of dead-lettered:
 * - In-entry replies carrying `input.inboxThread.requestId` (words-only system
 *   rows and with-file user rows alike).
 * - Settled entry answers (`operator-request` system rows with
 *   `event: "answered"` and `data.requestId`).
 */
export function inboxHoldTargetOf(input: SessionInput): InboxHoldTarget | undefined {
  const threadRequestId = nonEmptyString(input.inboxThread?.requestId);
  if (threadRequestId) {
    return { requestId: threadRequestId, kind: "reply" };
  }
  if (
    input.kind === "system" &&
    input.type === OPERATOR_REQUEST_ENTRY_TYPE &&
    isPlainObject(input.data) &&
    input.data.source === OPERATOR_REQUEST_ENTRY_TYPE &&
    input.data.event === "answered"
  ) {
    const requestId = nonEmptyString(input.data.requestId);
    if (requestId) {
      return { requestId, kind: "answer" };
    }
  }
  return undefined;
}

/** Whether a non-composer queue row belongs to an Inbox reply or answer that is held on terminal failure. */
export function isInboxHoldableRow(item: Pick<QueuedSessionInput, "composerItem" | "payload">): boolean {
  return item.composerItem !== true && inboxHoldTargetOf(item.payload.input) !== undefined;
}

/** Whether a row is an Inbox reply or answer currently held with a delivery issue. */
export function isHeldInboxRow(item: Pick<QueuedSessionInput, "composerItem" | "payload" | "deliveryIssue">): boolean {
  return isInboxHoldableRow(item) && Boolean(item.deliveryIssue);
}

/** Whether a row is an Inbox reply or answer currently parked waiting out an outage or account cooldown. */
export function isWaitingInboxRow(
  item: Pick<QueuedSessionInput, "composerItem" | "payload" | "deliveryIssue" | "cooldownUntil" | "availableAt">,
  nowMs: number,
): boolean {
  return (
    isInboxHoldableRow(item) &&
    !item.deliveryIssue &&
    typeof item.cooldownUntil === "number" &&
    item.availableAt > nowMs
  );
}

/** SQL predicate matching non-composer Inbox reply and answer rows (`isInboxHoldableRow`). */
export function inboxHoldableRowSql(alias: string): string {
  return `(
    COALESCE(${alias}.composer_item, 0) = 0
    AND (
      COALESCE(json_extract(${alias}.payload_json, '$.input.inboxThread.requestId'), '') <> ''
      OR (
        ${alias}.input_kind = 'system'
        AND COALESCE(json_extract(${alias}.payload_json, '$.input.type'), '') = '${OPERATOR_REQUEST_ENTRY_TYPE}'
        AND COALESCE(json_extract(${alias}.payload_json, '$.input.data.source'), '') = '${OPERATOR_REQUEST_ENTRY_TYPE}'
        AND COALESCE(json_extract(${alias}.payload_json, '$.input.data.event'), '') = 'answered'
        AND COALESCE(json_extract(${alias}.payload_json, '$.input.data.requestId'), '') <> ''
      )
    )
  )`;
}

/** SQL predicate matching held Inbox reply/answer rows (`isHeldInboxRow`). */
export function heldInboxRowSql(alias: string): string {
  return `(${inboxHoldableRowSql(alias)} AND COALESCE(${alias}.delivery_issue, '') <> '')`;
}

/**
 * SQL predicate matching Inbox reply/answer rows that are either held with a
 * delivery issue or waiting out a future outage/cooldown retry (takes 1 param: `nowMs`).
 */
export function heldOrWaitingInboxRowSql(alias: string): string {
  return `(${inboxHoldableRowSql(alias)} AND (COALESCE(${alias}.delivery_issue, '') <> '' OR (${alias}.cooldown_until IS NOT NULL AND ${alias}.available_at > ?)))`;
}

function extractWordsAndFileNames(input: SessionInput): { words?: string; fileNames: string[] } {
  if (
    input.kind === "system" &&
    input.type === OPERATOR_REQUEST_ENTRY_TYPE &&
    isPlainObject(input.data) &&
    input.data.source === OPERATOR_REQUEST_ENTRY_TYPE
  ) {
    if (input.data.event === "reply") {
      const words = nonEmptyString(input.data.replyText);
      const fileNames = readAttachmentNamesFromData(input.data.attachments);
      return { ...(words ? { words } : {}), fileNames };
    }
    if (input.data.event === "answered") {
      const words = nonEmptyString(input.data.answerText);
      return { ...(words ? { words } : {}), fileNames: [] };
    }
  }
  if (input.kind === "user") {
    const extracted = extractAttachmentManifestFromText(input.text);
    const words = nonEmptyString(extracted.text);
    const fileNames = collectFileNames([
      ...extracted.attachments.map((entry) => entry.fileName),
      ...(input.attachments ?? []).map((entry) => entry.fileName),
    ]);
    return { ...(words ? { words } : {}), fileNames };
  }
  return { fileNames: [] };
}

/** Project a held or waiting Inbox queue row into the `InboxHeldReply` wire shape. */
export function toInboxHeldReply(
  row: QueuedSessionInput,
  opts: {
    nowMs: number;
    resolveAccount?: (sessionKey: string) => string | undefined;
  },
): { requestId: string; reply: InboxHeldReply } | undefined {
  if (row.composerItem === true) {
    return undefined;
  }
  const target = inboxHoldTargetOf(row.payload.input);
  if (!target) {
    return undefined;
  }
  const held = Boolean(row.deliveryIssue);
  const waiting = !held && typeof row.cooldownUntil === "number" && row.availableAt > opts.nowMs;
  if (!held && !waiting) {
    return undefined;
  }
  const { words, fileNames } = extractWordsAndFileNames(row.payload.input);
  const base = {
    deliveryId: row.deliveryId,
    idempotencyKey: row.idempotencyKey,
    sessionKey: row.sessionKey,
    kind: target.kind,
    ...(words ? { words } : {}),
    fileNames,
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
  if (held) {
    return {
      requestId: target.requestId,
      reply: {
        ...base,
        state: "held",
        deliveryIssue: row.deliveryIssue!,
        ...(row.attachmentAtFault === true ? { attachmentAtFault: true as const } : {}),
      },
    };
  }
  const isOutage = row.cooldownUntil === OUTAGE_WAIT_NO_RESET;
  const account = isOutage ? undefined : nonEmptyString(opts.resolveAccount?.(row.sessionKey));
  const lastError = nonEmptyString(row.lastError);
  return {
    requestId: target.requestId,
    reply: {
      ...base,
      state: "waiting",
      ...(lastError ? { deliveryIssue: lastError } : {}),
      nextAttemptAt: new Date(row.availableAt).toISOString(),
      ...(isOutage ? { outage: true as const } : account ? { account } : {}),
    },
  };
}
