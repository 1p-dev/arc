// Read-only inspection of Arc's own onboarding welcome chat
// (`agent:main:aa:onboarding`) for the Backups page's full-restore fresh check.
//
// Returns true only when all of the following hold, failing closed otherwise:
//   - the chat sits at `ONBOARDING_SESSION_KEY`;
//   - `sessions.db` holds a readable entry for the same generation with no
//     `importedAt` stamp (an imported or merged chat is counted);
//   - Arc itself started the chat via `onboarding-kickoff` (in the transcript,
//     or queued in `session_input_queue` before the first turn flushes);
//   - every transcript, queue, card, edit, and catalogue record belongs solely
//     to passive runner setup and greeting turns (including pre-kickoff
//     Sidekick lines, `player-one.inbound_context`, `player-one.reply_time_context`,
//     passive model/thinking snapshots, and retried greeting attempts), with no
//     typed user words, images, card/question answers, mid-turn messages, or
//     user-set title.

import { existsSync, readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { REPLY_TIME_CONTEXT_CUSTOM_TYPE } from "../agents/pi-embedded-runner/run/reply-time-context.js";
import { resolveSessionTranscriptPath } from "../config/sessions/paths.js";
import { SessionStore } from "../config/sessions/session-store.js";
import type { SessionDbEntryReadResult } from "../config/sessions/sessions-db.js";
import { SIDEKICK_ENTRY_TYPE } from "../infra/sidekick-session-lines.js";
import { ONBOARDING_KICKOFF_TYPE, ONBOARDING_SESSION_KEY } from "../platform/onboarding-constants.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { sqlParams } from "../player-one-db/orchestration-store.js";
import { sessionStorePathForAgent } from "../sessions/session-restore.js";
import { isTypedSystemEntry, readSystemEntryType } from "../sessions/system-entry-reader.js";
import {
  INBOUND_CONTEXT_CUSTOM_TYPE,
  MODEL_SNAPSHOT_CUSTOM_TYPE,
  THINKING_SNAPSHOT_CUSTOM_TYPE,
} from "../sessions/transcript-records.js";

export type WelcomeTranscriptState = "empty" | "untouched" | "rejected";

export interface WelcomeChatInspectDeps {
  db?: DatabaseSync;
  resolveTranscriptPath?: (sessionId: string, agentId: string) => string;
  readStoreEntry?: (agentId: string, sessionKey: string) => SessionDbEntryReadResult;
}

/**
 * Passive `type: "custom"` transcript entries written by the embedded runner
 * during a greeting turn without any person interacting with the chat.
 */
const PASSIVE_WELCOME_CUSTOM_TYPES: ReadonlySet<string> = new Set([
  MODEL_SNAPSHOT_CUSTOM_TYPE,
  THINKING_SNAPSHOT_CUSTOM_TYPE,
  "google-turn-ordering-bootstrap",
  "player-one:prompt-error",
]);

/**
 * Passive `type: "custom_message"` transcript entries written by the embedded
 * runner itself during a greeting turn (`attempt.ts`: inbound request context
 * before the kickoff and reply-time context on the first turn).
 *
 * Deliberately excludes `player-one.mid_turn_message` (and every other custom
 * message), so any mid-turn user message or mid-turn card press fails closed.
 */
const PASSIVE_WELCOME_CUSTOM_MESSAGE_TYPES: ReadonlySet<string> = new Set([
  INBOUND_CONTEXT_CUSTOM_TYPE,
  REPLY_TIME_CONTEXT_CUSTOM_TYPE,
]);

/**
 * Typed system entries Arc itself can append before, as, or after an untouched
 * onboarding greeting (kickoff and retries, pre-kickoff Sidekick lines,
 * terminal greeting failures, and passive runtime notices).
 *
 * Deliberately excludes every user-driven system entry (`exec-approval`,
 * `vault-approval`, `permission-request`, `operator-request`, `voice-request`,
 * `mode-change`, `browser-control-request`, `browser-handback`, etc.).
 */
const PASSIVE_WELCOME_SYSTEM_TYPES: ReadonlySet<string> = new Set([
  ONBOARDING_KICKOFF_TYPE,
  SIDEKICK_ENTRY_TYPE,
  "api-error",
  "rate-limit",
  "usage-limit",
  "overloaded",
  "billing",
  "auth",
  "timeout",
  "context-overflow",
  "transport",
  "run-incomplete",
  "abort",
  "tool-guard",
  "disk-safeguard",
  "session-input-failed",
  "agent-turn-context",
  "model-fallback",
  "account-failover",
  "usage-notice",
  "context-notice",
  "resource-pressure",
  "gateway-restart",
  "fold-unindexed",
]);

type PlainRecord = Record<string, unknown>;

function asRecord(value: unknown): PlainRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as PlainRecord) : undefined;
}

function hasUiResponseStamp(message: PlainRecord): boolean {
  if (message.uiResponse !== undefined) {
    return true;
  }
  const wire = asRecord(message.__playerOne);
  return wire !== undefined && wire.uiResponse !== undefined;
}

function hasCustomMessageUiResponse(entry: PlainRecord): boolean {
  const details = asRecord(entry.details);
  return details !== undefined && details.uiResponse !== undefined;
}

function hasTable(db: DatabaseSync, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}

/** True when `sessionKey` names the fixed onboarding welcome chat slot. */
export function isOnboardingWelcomeKey(sessionKey: string): boolean {
  return sessionKey.trim().toLowerCase() === ONBOARDING_SESSION_KEY;
}

/**
 * Inspects the raw JSONL contents of an onboarding welcome-chat transcript.
 *
 * Returns:
 *   - `"untouched"`: valid session header, at least one `onboarding-kickoff`
 *     entry (retries allowed), and every other entry is an allow-listed
 *     passive runner record or post-kickoff assistant/tool output.
 *   - `"empty"`: valid session header and optional passive pre-kickoff records
 *     only, with no kickoff message persisted yet (caller must confirm a
 *     queued `onboarding-kickoff` in `session_input_queue`).
 *   - `"rejected"`: malformed JSON, missing header, any typed/image/card/
 *     mid-turn/user-driven record, assistant output before kickoff, or any
 *     unrecognized entry type (fail closed).
 */
export function inspectWelcomeTranscriptText(raw: string): WelcomeTranscriptState {
  const lines = raw
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) {
    return "rejected";
  }

  let header: PlainRecord | undefined;
  try {
    header = asRecord(JSON.parse(lines[0]));
  } catch {
    return "rejected";
  }
  if (!header || header.type !== "session") {
    return "rejected";
  }

  let sawKickoff = false;

  for (let i = 1; i < lines.length; i += 1) {
    let entry: PlainRecord | undefined;
    try {
      entry = asRecord(JSON.parse(lines[i]));
    } catch {
      return "rejected";
    }
    if (!entry) {
      return "rejected";
    }

    const type = entry.type;
    if (type === "model_change" || type === "thinking_level_change") {
      continue;
    }
    if (type === "custom") {
      if (typeof entry.customType === "string" && PASSIVE_WELCOME_CUSTOM_TYPES.has(entry.customType)) {
        continue;
      }
      return "rejected";
    }
    if (type === "custom_message") {
      if (
        typeof entry.customType === "string" &&
        PASSIVE_WELCOME_CUSTOM_MESSAGE_TYPES.has(entry.customType) &&
        !hasCustomMessageUiResponse(entry)
      ) {
        continue;
      }
      return "rejected";
    }
    if (type === "message") {
      const msg = asRecord(entry.message);
      if (!msg) {
        return "rejected";
      }
      const role = typeof msg.role === "string" ? msg.role : null;
      if (role === "user") {
        if (hasUiResponseStamp(msg) || !isTypedSystemEntry(msg)) {
          return "rejected";
        }
        const sysType = readSystemEntryType(msg);
        if (sysType === ONBOARDING_KICKOFF_TYPE) {
          sawKickoff = true;
          continue;
        }
        if (sysType !== undefined && PASSIVE_WELCOME_SYSTEM_TYPES.has(sysType)) {
          continue;
        }
        return "rejected";
      }
      if (role === "assistant" || role === "toolResult") {
        if (!sawKickoff) {
          return "rejected";
        }
        continue;
      }
      return "rejected";
    }
    // Compaction, branch_summary, label, or any unknown entry type fails closed.
    return "rejected";
  }

  return sawKickoff ? "untouched" : "empty";
}

function readQueuedSystemInputType(payloadJson: string): string | null {
  try {
    const parsed = asRecord(JSON.parse(payloadJson));
    const input = asRecord(parsed?.input);
    return typeof input?.type === "string" && input.type ? input.type : null;
  } catch {
    return null;
  }
}

/**
 * True only when `sessionKey` is Arc's own onboarding welcome chat, was not
 * merged or imported (`importedAt` unset), and no person has written, answered
 * a card or question, or renamed it. Fails closed to `false` on anything Arc
 * cannot read or prove.
 */
export function isUntouchedArcWelcomeChat(sessionKey: string, deps?: WelcomeChatInspectDeps): boolean {
  const trimmedKey = sessionKey.trim();
  if (!isOnboardingWelcomeKey(trimmedKey)) {
    return false;
  }

  try {
    const db = deps?.db ?? getPlayerOneDb();
    const row = (db
      .prepare(
        `SELECT sessionKey, sessionId, agentId, titleSource, lastExternalUserAt, deletedAt
           FROM session_index
          WHERE sessionKey = ?`,
      )
      .get(...sqlParams(trimmedKey)) ??
      (trimmedKey !== ONBOARDING_SESSION_KEY
        ? db
            .prepare(
              `SELECT sessionKey, sessionId, agentId, titleSource, lastExternalUserAt, deletedAt
                 FROM session_index
                WHERE sessionKey = ?`,
            )
            .get(...sqlParams(ONBOARDING_SESSION_KEY))
        : undefined)) as
      | {
          sessionKey: string;
          sessionId: string | null;
          agentId: string | null;
          titleSource: string | null;
          lastExternalUserAt: string | null;
          deletedAt: string | null;
        }
      | undefined;

    if (!row || row.deletedAt !== null) {
      return false;
    }
    if (typeof row.lastExternalUserAt === "string" && row.lastExternalUserAt.trim().length > 0) {
      return false;
    }
    if (row.titleSource === "user") {
      return false;
    }

    const canonicalRowKey = row.sessionKey;
    const agentId = (row.agentId ?? "main").trim() || "main";
    let sessionId = (row.sessionId ?? "").trim();

    const storeRead = deps?.readStoreEntry
      ? deps.readStoreEntry(agentId, canonicalRowKey)
      : SessionStore.getStrict(sessionStorePathForAgent(agentId), canonicalRowKey);
    if (storeRead.state !== "found") {
      return false;
    }
    if (storeRead.entry.importedAt !== undefined && storeRead.entry.importedAt !== null) {
      return false;
    }
    if (storeRead.entry.titleSource === "user") {
      return false;
    }
    const storeSessionId = (storeRead.entry.sessionId ?? "").trim();
    if (sessionId && storeSessionId && storeSessionId !== sessionId) {
      return false;
    }
    if (!sessionId && storeSessionId) {
      sessionId = storeSessionId;
    }

    let transcriptState: WelcomeTranscriptState = "empty";
    if (sessionId) {
      const transcriptPath = deps?.resolveTranscriptPath
        ? deps.resolveTranscriptPath(sessionId, agentId)
        : resolveSessionTranscriptPath(sessionId, agentId);
      if (existsSync(transcriptPath)) {
        transcriptState = inspectWelcomeTranscriptText(readFileSync(transcriptPath, "utf-8"));
        if (transcriptState === "rejected") {
          return false;
        }
      }
    }

    const keys = [...new Set([canonicalRowKey, trimmedKey, ONBOARDING_SESSION_KEY])];
    let hasQueuedKickoff = false;
    if (hasTable(db, "session_input_queue")) {
      const queueStmt = db.prepare(
        `SELECT input_kind, composer_item, payload_json
           FROM session_input_queue
          WHERE session_key = ?`,
      );
      for (const key of keys) {
        const queuedRows = queueStmt.all(...sqlParams(key)) as Array<{
          input_kind: string | null;
          composer_item: number | null;
          payload_json: string;
        }>;
        for (const queued of queuedRows) {
          if (Number(queued.composer_item ?? 0) !== 0 || queued.input_kind !== "system") {
            return false;
          }
          const sysType = readQueuedSystemInputType(queued.payload_json);
          if (sysType === ONBOARDING_KICKOFF_TYPE) {
            hasQueuedKickoff = true;
          } else if (sysType === null || !PASSIVE_WELCOME_SYSTEM_TYPES.has(sysType)) {
            return false;
          }
        }
      }
    }

    if (transcriptState !== "untouched" && !(transcriptState === "empty" && hasQueuedKickoff)) {
      return false;
    }

    if (hasTable(db, "session_operator_last")) {
      const opStmt = db.prepare("SELECT 1 FROM session_operator_last WHERE session_key = ? LIMIT 1");
      for (const key of keys) {
        if (opStmt.get(...sqlParams(key))) {
          return false;
        }
      }
    }

    if (hasTable(db, "ui_instances")) {
      const cardStmt = db.prepare(
        `SELECT state, round, answered_entry_id
           FROM ui_instances
          WHERE session_key = ?`,
      );
      for (const key of keys) {
        const cards = cardStmt.all(...sqlParams(key)) as Array<{
          state: string | null;
          round: number | null;
          answered_entry_id: string | null;
        }>;
        for (const card of cards) {
          if (
            card.state !== "open" ||
            Number(card.round ?? 1) > 1 ||
            (typeof card.answered_entry_id === "string" && card.answered_entry_id.trim().length > 0)
          ) {
            return false;
          }
        }
      }
      if (hasTable(db, "ui_card_edits")) {
        const editStmt = db.prepare(
          `SELECT 1
             FROM ui_card_edits e
             JOIN ui_instances i ON i.ui_id = e.ui_id
            WHERE i.session_key = ?
            LIMIT 1`,
        );
        for (const key of keys) {
          if (editStmt.get(...sqlParams(key))) {
            return false;
          }
        }
      }
    }

    return true;
  } catch {
    return false;
  }
}
