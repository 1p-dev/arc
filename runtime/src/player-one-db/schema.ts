import type { DatabaseSync } from "node:sqlite";
import {
  LEGACY_META_TABLE,
  LEGACY_MIGRATION_MARKER_PREFIX,
  LEGACY_SESSION_VERSION_KEY,
} from "../canon/legacy-names.js";
import {
  ENGRAM_DEFAULT_THRESHOLD_FILES,
  ENGRAM_DEFAULT_THRESHOLD_MINUTES,
  ENGRAM_RUN_DAILY_HISTORY_LIMIT,
  ENGRAM_RUN_DETAIL_HISTORY_LIMIT,
} from "../engram/types.js";
import { PLAYER_ONE_MIGRATION_MARKER_PREFIX } from "../migrations/marker-key.js";
import {
  DEFAULT_PROJECT_AGENT_IDS,
  DEFAULT_PROJECT_ID,
  DEFAULT_PROJECT_NAME,
  ENGRAM_AGENT_ID,
} from "../projects/types.js";
import { DEFAULT_AGENT_ID } from "../routing/session-key.js";
import { ensureAgentHarnessSchema } from "./agent-harness-schema.js";
import { ensureAgentMcpServersSchema } from "./agent-mcp-servers-schema.js";
import { ensureAgentProfilesSchema } from "./agent-profiles-schema.js";
import { ensureArcDivisionsSchema } from "./arc-divisions-schema.js";
import { ensureLocksSchema } from "./locks-schema.js";
import { ensureMachinesSchema } from "./machines-schema.js";
import { ensureMemoryAccountsSchema } from "./memory-accounts-schema.js";
import { ensureMemoryCopiesSchema } from "./memory-copies-schema.js";
import { ensureMemorySpacesSchema } from "./memory-spaces-schema.js";
import { ensureProjectParentsSchema } from "./project-parents-schema.js";
import { ensureSeatKeysSchema } from "./seat-keys-schema.js";
import {
  ensureSessionLastReplyColumns,
  LAST_REPLY_FILL_CURSOR_META_KEY,
  LAST_REPLY_FILL_DONE_META_KEY,
} from "./session-last-reply-schema.js";
import { ensureSessionOperatorLastSchema } from "./session-operator-last-schema.js";
import { ensureSessionPictureColumns } from "./session-picture-schema.js";
import { ensureShareKindTables } from "./share-kinds-schema.js";
import { ensureShareReadonlyTable } from "./share-readonly-schema.js";
import { ensureShareTables } from "./share-schema.js";
import { ensureSkillNoteWritersSchema } from "./skill-note-writers-schema.js";
import { ensureTeamsSchema } from "./teams-schema.js";

const BROWSER_PROFILE_BINDINGS_SCHEMA_VERSION = 26;
const MEMORY_SPACE_BASELINE_MAINTENANCE_SCHEMA_VERSION = BROWSER_PROFILE_BINDINGS_SCHEMA_VERSION + 1;
const BROWSER_PROFILE_RENAME_SCHEMA_VERSION = MEMORY_SPACE_BASELINE_MAINTENANCE_SCHEMA_VERSION + 1;
const SESSION_EXTERNAL_USER_AT_SCHEMA_VERSION = BROWSER_PROFILE_RENAME_SCHEMA_VERSION + 1;
const SESSION_ARCHIVED_SCHEMA_VERSION = SESSION_EXTERNAL_USER_AT_SCHEMA_VERSION + 1;
const UI_PREFERENCES_SCHEMA_VERSION = SESSION_ARCHIVED_SCHEMA_VERSION + 1;
const SESSION_LOCATOR_SCHEMA_VERSION = UI_PREFERENCES_SCHEMA_VERSION + 1;
const SESSION_REPORT_REPAIR_SCHEMA_VERSION = SESSION_LOCATOR_SCHEMA_VERSION + 1;
const SESSION_REPORT_PRUNE_SCHEMA_VERSION = SESSION_REPORT_REPAIR_SCHEMA_VERSION + 1;
const SESSION_CONTEXT_PROJECTION_SOURCE_SCHEMA_VERSION = SESSION_REPORT_PRUNE_SCHEMA_VERSION + 1;
const AUDIO_TRANSCRIPT_CHECKPOINT_SCHEMA_VERSION = SESSION_CONTEXT_PROJECTION_SOURCE_SCHEMA_VERSION + 1;
const A2A_SHARING_SCHEMA_VERSION = AUDIO_TRANSCRIPT_CHECKPOINT_SCHEMA_VERSION + 1;
const A2A_PAIRING_REQUESTER_COLUMNS_SCHEMA_VERSION = A2A_SHARING_SCHEMA_VERSION + 1;
const A2A_CONVERSATIONS_SCHEMA_VERSION = A2A_PAIRING_REQUESTER_COLUMNS_SCHEMA_VERSION + 1;
const A2A_PAIRING_CODE_SALT_SCHEMA_VERSION = A2A_CONVERSATIONS_SCHEMA_VERSION + 1;
const A2A_PUBLICATION_PROJECT_SCHEMA_VERSION = A2A_PAIRING_CODE_SALT_SCHEMA_VERSION + 1;
const A2A_CONVERSATION_CHAIN_SCHEMA_VERSION = A2A_PUBLICATION_PROJECT_SCHEMA_VERSION + 1;
const A2A_PAIRING_SAS_SCHEMA_VERSION = A2A_CONVERSATION_CHAIN_SCHEMA_VERSION + 1;
const A2A_GRANT_RETURN_ORIGIN_SCHEMA_VERSION = A2A_PAIRING_SAS_SCHEMA_VERSION + 1;
const A2A_SHARE_PROFILE_SCHEMA_VERSION = A2A_GRANT_RETURN_ORIGIN_SCHEMA_VERSION + 1;
const A2A_OPEN_PUBLICATIONS_SCHEMA_VERSION = A2A_SHARE_PROFILE_SCHEMA_VERSION + 1;
const A2A_CONTENT_GRANTS_SCHEMA_VERSION = A2A_OPEN_PUBLICATIONS_SCHEMA_VERSION + 1;
const A2A_TASK_DELIVERY_SCHEMA_VERSION = A2A_CONTENT_GRANTS_SCHEMA_VERSION + 1;
/**
 * The three open caps an operator CHOOSES stop being NOT NULL.
 *
 * Operator ruling, 2026-09-20: "the skill for sandboxed agents should ask if
 * the users want that kind of limit protection first, maybe they don't". So the
 * daily allowance, the per-conversation turn cap and the retention window are
 * nullable, null means unlimited, and null is what a link opens with. The
 * previous version created all three `NOT NULL`, so a database that already ran
 * it refuses every open with a raw constraint error.
 *
 * This and A2A_OPEN_PUBLICATIONS_SCHEMA_VERSION stay as links of the chain only:
 * the open publication table they shaped was folded into the share store at
 * SHARE_KINDS_FOLD_SCHEMA_VERSION, and its ensure functions went with it.
 */
const A2A_OPEN_NULLABLE_LIMITS_SCHEMA_VERSION = A2A_TASK_DELIVERY_SCHEMA_VERSION + 1;
/**
 * A file crossing between two instances becomes a row, not a promise.
 *
 * Section 03 chunk C. Until now a transfer lived entirely in the call that
 * started it: a restart lost what had been offered, what was half-fetched and
 * what had already arrived, so neither chat could be told the truth afterwards
 * and a boot had nothing to resume from. `docs/files.md` asks for the opposite
 * in so many words -- a durable transfer identity and outcome, notices retried
 * and deduplicated across disconnects and restarts, and no claim that the peer
 * has seen one until delivery is confirmed.
 */
const A2A_FILE_TRANSFERS_SCHEMA_VERSION = A2A_OPEN_NULLABLE_LIMITS_SCHEMA_VERSION + 1;
/**
 * Where a host tells an importer that a late reply is ready.
 *
 * A hosted turn may outlive the stream the importer held open for it. The
 * importer hands over a webhook address with each send (A2A's standard push
 * notification field), and the host keeps the latest one on the conversation so
 * the poke still has somewhere to go after the stream has ended.
 */
const A2A_REPLY_POKE_SCHEMA_VERSION = A2A_FILE_TRANSFERS_SCHEMA_VERSION + 1;
/**
 * The instance transfer component's two tables (`instance_transfer_sets`,
 * `instance_transfer_files`): a self-contained, two-way file transfer between
 * instances, additive and created with `IF NOT EXISTS`. Chained after the reply
 * poke because that version had already shipped when this one merged.
 */
const INSTANCE_TRANSFER_SCHEMA_VERSION = A2A_REPLY_POKE_SCHEMA_VERSION + 1;
/**
 * The version a boot migrates to. Exported so a test reads it rather than
 * restating it: the chain above is the one owner of this number, and a literal
 * copy of it in a test goes stale on the next migration and reads as a
 * regression in whatever else that commit touched.
 */
const INSTANCE_TRANSFER_MAINTENANCE_SCHEMA_VERSION = INSTANCE_TRANSFER_SCHEMA_VERSION + 1;
/**
 * Pairing wire 4: the two proofs of knowledge a pending request carries
 * (`ensureA2aPairingProofColumns`), and the one-time end of every request that
 * was in flight under wire 3. Chained off whatever came last, never a literal.
 */
const A2A_PAIRING_PROOF_SCHEMA_VERSION = INSTANCE_TRANSFER_MAINTENANCE_SCHEMA_VERSION + 1;
/**
 * A consumer's own reference on an outbound transfer set
 * (`instance_transfer_sets.ref` and its index), so the same thing offered again
 * after a restart finds the set it already made (the builder's follow-up 13,
 * operator decision D11). Additive: a nullable column and a partial index.
 * Chained off whatever came last, never a literal.
 */
const INSTANCE_TRANSFER_REF_SCHEMA_VERSION = A2A_PAIRING_PROOF_SCHEMA_VERSION + 1;
/**
 * What a late send needs remembered on the conversation's own row
 * (`ensureA2aLateSendColumns`): how far the host has carried its sends, which
 * replies the importer has already taken, and a poke the importer heard and
 * could not serve yet. Four nullable columns and two partial indexes; no new
 * table and no new row. Chained after the transfer ref, which landed first.
 */
const A2A_LATE_SENDS_SCHEMA_VERSION = INSTANCE_TRANSFER_REF_SCHEMA_VERSION + 1;
/**
 * The sharing round's seven tables (`ensureShareTables` in `share-schema.ts`,
 * planning/shared-documents D13): shares, their join requests, signed rosters,
 * documents, sends and the per-chat wake and budget rows. New tables only; no
 * existing row is touched. Chained after the late sends, never a literal.
 */
const SHARING_SCHEMA_VERSION = A2A_LATE_SENDS_SCHEMA_VERSION + 1;
/**
 * Public links and chat invites fold into the share store (planning/shared-documents
 * D13): the kinds' own tables (`ensureShareKindTables` in `share-kinds-schema.ts`).
 * The three retired tables are the migration runner's alone, the first drop and
 * the one after a rollback (`migrations/2026-10-26-share-kinds-fold.ts`, its
 * `undone`): only its marker tells a roll-forward from a first boot, because this
 * file stamps its version on every boot, older images included, and this file
 * imports nothing from `a2a` (instance-transfer/graph.test.ts). Chained off
 * core's 57, never a literal.
 */
const SHARE_KINDS_FOLD_SCHEMA_VERSION = SHARING_SCHEMA_VERSION + 1;
/**
 * Project parents (planning/projects/project-parents.md C1): the projects
 * table's parent pointer and `project_knowledge_settings`, owned by
 * `ensureProjectParentsSchema` in `project-parents-schema.ts`.
 */
const PROJECT_PARENTS_SCHEMA_VERSION = SHARE_KINDS_FOLD_SCHEMA_VERSION + 1;
/**
 * Agent profiles (private-repo/1p/plans/agent-profiles/PLAN.md): the
 * `agent_profiles` table and its index, owned by `ensureAgentProfilesSchema`
 * in `agent-profiles-schema.ts`. A new table only. Chained after project
 * parents, never a literal.
 */
const AGENT_PROFILES_SCHEMA_VERSION = PROJECT_PARENTS_SCHEMA_VERSION + 1;
/**
 * Teams (private-repo/1p/plans/teams/PLAN.md): the `teams` and
 * `team_members` tables and the members' agent index, owned by
 * `ensureTeamsSchema` in `teams-schema.ts`. New tables only. Chained after
 * agent profiles, never a literal.
 */
const TEAMS_SCHEMA_VERSION = AGENT_PROFILES_SCHEMA_VERSION + 1;
/**
 * Locks (private-repo/1p/plans/arc/sections/06-approvals-secrets-and-locks.md):
 * the `locks` table and its two indexes, owned by `ensureLocksSchema` in
 * `locks-schema.ts`. A new table only. Chained after teams, never a literal.
 */
const LOCKS_SCHEMA_VERSION = TEAMS_SCHEMA_VERSION + 1;
/**
 * Machines (private-repo/1p/plans/machines/PLAN.md): the `machines` table,
 * owned by `ensureMachinesSchema` in `machines-schema.ts`. A new table only.
 * Chained after locks, never a literal.
 */
const MACHINES_SCHEMA_VERSION = LOCKS_SCHEMA_VERSION + 1;
/**
 * Seat keys (private-repo/1p/plans/machines/PLAN.md, "Inference, usage and
 * the seat's key"): the `seat_keys` table and its two indexes, owned by
 * `ensureSeatKeysSchema` in `seat-keys-schema.ts`. A new table only. Chained
 * after machines, never a literal.
 */
const SEAT_KEYS_SCHEMA_VERSION = MACHINES_SCHEMA_VERSION + 1;
/**
 * Memory accounts (private-repo/1p/plans/memory-space-providers/sections/
 * 03-accounts-billing-and-access.md): the `memory_accounts` table and its
 * indexes (address uniqueness, plus the vault-item index added in
 * `MEMORY_ACCOUNTS_VAULT_INDEX_SCHEMA_VERSION`), owned by
 * `ensureMemoryAccountsSchema` in `memory-accounts-schema.ts`. A new table
 * only. Chained after seat keys, never a literal.
 */
const MEMORY_ACCOUNTS_SCHEMA_VERSION = SEAT_KEYS_SCHEMA_VERSION + 1;
/**
 * Memory copies (private-repo/1p/plans/memory-space-providers/sections/
 * 07-shared-spaces.md, "Migrating a space to Fold"): the `memory_copies`
 * table, owned by `ensureMemoryCopiesSchema` in `memory-copies-schema.ts`. A
 * new table only. Chained after memory accounts, never a literal.
 */
const MEMORY_COPIES_SCHEMA_VERSION = MEMORY_ACCOUNTS_SCHEMA_VERSION + 1;
/**
 * Teams without reporting lines (private-repo
 * 1p/tasks/teams-without-reporting-lines.md): the teams boot step clears the
 * retired `team_members.reports_to` at every boot. No table or column changes;
 * the version moves so the copy taken before this migration, on the first
 * open, keeps the old lines. Chained after memory copies, never a literal.
 */
export const TEAMS_NO_REPORTING_LINES_SCHEMA_VERSION = MEMORY_COPIES_SCHEMA_VERSION + 1;
/**
 * A memory copy's skipped files and the chat it reports to: the `skipped` and
 * `report_to` columns of `memory_copies`, added by `ensureMemoryCopiesSchema`.
 * Columns only. Chained after teams without reporting lines, never a literal.
 */
const MEMORY_COPIES_REPORT_SCHEMA_VERSION = TEAMS_NO_REPORTING_LINES_SCHEMA_VERSION + 1;
/**
 * Paired computers in the machines list (private-repo/1p/plans/machines/
 * PLAN.md, phase 3): `machines` takes the kind `sidekick` and its `node_id`, a
 * one-time rebuild of the table since a CHECK cannot change in place
 * (`ensureMachinesSchema`), and `seat_keys` the harness a key was made for
 * (`ensureSeatKeysSchema`), a nullable column. Chained after the memory copies'
 * report, never a literal.
 */
export const MACHINES_PAIRED_COMPUTERS_SCHEMA_VERSION = MEMORY_COPIES_REPORT_SCHEMA_VERSION + 1;
/**
 * The one registry of memory spaces (private-repo/1p/plans/
 * memory-space-providers/sections/10-one-registry-of-memory-spaces.md): the
 * `memory_spaces` table, owned by `ensureMemorySpacesSchema` in
 * `memory-spaces-schema.ts`, which also moves every memory connected from an
 * account out of its Fold source, with its links, and deletes the old copy.
 * The version moves so the copy taken before this migration, on the first
 * open, keeps the old shape (no rollbacks; Frank, 2026-11-20). Chained after
 * paired computers, never a literal.
 */
export const MEMORY_SPACES_SCHEMA_VERSION = MACHINES_PAIRED_COMPUTERS_SCHEMA_VERSION + 1;
/**
 * Harness agents (private-repo/1p/plans/harness-agents/, part 2): the
 * `agent_harness` table, owned by `ensureAgentHarnessSchema` in
 * `agent-harness-schema.ts`. A new table only. Chained after the one registry
 * of memory spaces, never a literal.
 */
const AGENT_HARNESS_SCHEMA_VERSION = MEMORY_SPACES_SCHEMA_VERSION + 1;
/**
 * A harness agent's own MCP servers (harness agents plan, decision 13): the
 * `agent_mcp_servers` table, owned by `ensureAgentMcpServersSchema` in
 * `agent-mcp-servers-schema.ts`. A new table only. Chained after the harness
 * agents' table, never a literal.
 */
const AGENT_MCP_SERVERS_SCHEMA_VERSION = AGENT_HARNESS_SCHEMA_VERSION + 1;
/**
 * Vault deletion reference lookup for connected memory accounts (#806): adds
 * the partial expression index `idx_memory_accounts_vault_item` on
 * `memory_accounts(json_extract(credential_ref, '$.id'))` in
 * `ensureMemoryAccountsSchema`. Additive index only; the version moves so
 * `1p.db` is copied before the migration on first boot (D-687ad6f74548).
 * Chained after agent MCP servers, never a literal.
 */
const MEMORY_ACCOUNTS_VAULT_INDEX_SCHEMA_VERSION = AGENT_MCP_SERVERS_SCHEMA_VERSION + 1;
/**
 * Compaction report attribution (T-8c41f6a3e0b9): adds the nullable
 * `startedBy` column (`operator`, `agent`, `trigger`, `idle`, `overflow`) to
 * `compaction_reports` in `ensureCompactionReportColumns`. Additive column only
 * with no boot backfill; the version moves so `1p.db` is copied before the
 * migration on first boot (D-687ad6f74548). Chained after memory accounts vault
 * index, never a literal.
 */
const COMPACTION_REPORTS_STARTED_BY_SCHEMA_VERSION = MEMORY_ACCOUNTS_VAULT_INDEX_SCHEMA_VERSION + 1;
/**
 * Per-(target session, sender session) latest-delivered watermark for queued
 * inter-session messages (T-7e2c9a14b5f3): adds `session_input_sender_watermarks`
 * so delayed queued messages overtaken by a newer delivery from the same sender
 * can be flagged `"superseded by <time> message"` in O(1) without scanning
 * receipts or transcripts. Additive table only; the version moves so `1p.db`
 * is copied before the migration on first boot (D-687ad6f74548). Chained after
 * compaction report attribution, never a literal.
 */
const SESSION_INPUT_SENDER_WATERMARKS_SCHEMA_VERSION = COMPACTION_REPORTS_STARTED_BY_SCHEMA_VERSION + 1;
/**
 * Skill note writers (T-1207, the fresh check of a full restore): the
 * `skill_note_writers` table, owned by `ensureSkillNoteWritersSchema` in
 * `skill-note-writers-schema.ts`. A new table only; the version moves so `1p.db`
 * is copied before the migration on first boot (D-687ad6f74548). Chained after
 * the session input sender watermarks, never a literal.
 */
const SKILL_NOTE_WRITERS_SCHEMA_VERSION = SESSION_INPUT_SENDER_WATERMARKS_SCHEMA_VERSION + 1;
/**
 * Arc division display names (T-1210): the `arc_divisions` table, owned by
 * `ensureArcDivisionsSchema` in `arc-divisions-schema.ts`. A new table only;
 * the version moves so `1p.db` is copied before the migration on first boot
 * (D-687ad6f74548). Chained after `skill_note_writers`, never a literal.
 */
const ARC_DIVISIONS_SCHEMA_VERSION = SKILL_NOTE_WRITERS_SCHEMA_VERSION + 1;
/**
 * Per-operator last-written timestamp per chat (T-1212 / D-1212): the
 * `session_operator_last` table, its scope recency indexes, and its triggers on
 * `session_index`, owned by `ensureSessionOperatorLastSchema` in
 * `session-operator-last-schema.ts`. Additive table only; the version moves so
 * `1p.db` is copied before the migration on first boot (D-687ad6f74548).
 * Chained after `arc_divisions`, never a literal.
 */
const SESSION_OPERATOR_LAST_SCHEMA_VERSION = ARC_DIVISIONS_SCHEMA_VERSION + 1;
/**
 * Optional per-machine seat ceiling (T-1214, D-95190464dc7b refinement):
 * nullable `seat_limit INTEGER` column on `machines` (unset/NULL by default),
 * owned by `ensureMachinesSchema` in `machines-schema.ts`. Additive column only;
 * chained after `session_operator_last`, never a literal.
 */
const MACHINES_SEAT_LIMIT_SCHEMA_VERSION = SESSION_OPERATOR_LAST_SCHEMA_VERSION + 1;
/**
 * Server-held composer queue (T-1214 / D-1214): adds
 * `session_composer_queue_state` (`session_key`, `paused`, `pause_reason`,
 * `revision`, `updated_at`) and composer columns on `session_input_queue`
 * (`composer_item`, `item_kind`, `order_key`, `steer_mode`, `display_text`,
 * `attachments_json`, `patch_json`, `unset_fields_json`, `steer_reject_reason`,
 * `delivery_issue`) in `ensureComposerQueueSchema`. Additive table and columns
 * only; the version moves so `1p.db` is copied before the migration on first
 * boot (D-687ad6f74548). Chained after `machines.seat_limit`, never a literal.
 */
const COMPOSER_QUEUE_SCHEMA_VERSION = MACHINES_SEAT_LIMIT_SCHEMA_VERSION + 1;
/**
 * Optional account-pool binding and model allowlist on scoped API keys:
 * nullable `pool_id TEXT` and `allowed_models_json TEXT` columns on `api_keys`,
 * plus a partial index on `pool_id` for per-pool bound-key counts. Additive
 * columns only; unset/NULL preserves existing key behavior. Chained after
 * `composer_queue`, never a literal.
 */
const API_KEY_POOL_AND_MODELS_SCHEMA_VERSION = COMPOSER_QUEUE_SCHEMA_VERSION + 1;
/**
 * A machine's ssh user may begin with a digit (not all digits): the `machines` table's user CHECK is relaxed, which
 * SQLite can only do by rebuilding the table, once, in one transaction, keeping every row and its row number
 * (`ensureMachinesSchema` in `machines-schema.ts`). The version moves so `1p.db` is copied before the rebuild on first
 * boot (D-687ad6f74548). Chained after the API key pool columns, never a literal.
 */
export const MACHINES_USER_RULE_SCHEMA_VERSION = API_KEY_POOL_AND_MODELS_SCHEMA_VERSION + 1;
/**
 * Nullable `cooldown_until INTEGER` on `session_input_queue`: records when a
 * row is parked on an account cooldown wait (> 0), separate from short backoff
 * retries. Additive nullable column only; older code ignores it and falls back
 * to `available_at`.
 */
const SESSION_INPUT_COOLDOWN_WAIT_SCHEMA_VERSION = MACHINES_USER_RULE_SCHEMA_VERSION + 1;
/**
 * What a chat's row in the chat list shows beside its title: nullable columns on
 * `session_index` for the last reply, with the trigger that keeps it to one
 * conversation (`session-last-reply-schema.ts`), and for the chat's own picture
 * (`session-picture-schema.ts`). Additive only; the version moves so `1p.db`
 * is copied before the migration on first boot. Chained after
 * the cooldown wait, never a literal.
 */
export const SESSION_LIST_ROW_SCHEMA_VERSION = SESSION_INPUT_COOLDOWN_WAIT_SCHEMA_VERSION + 1;
export const PLAYER_ONE_DB_SCHEMA_VERSION = SESSION_LIST_ROW_SCHEMA_VERSION;

/**
 * `player_one_meta` key holding when this install first ran a schema past
 * `MACHINES_USER_RULE_SCHEMA_VERSION`, the last one before child chats carried
 * the operator-cover mark (`poolInheritedFromOperator`). A chat whose catalogue
 * `createdAt` is earlier was made before the mark existed
 * (`gateway/inherited-operator-pool-proof.ts`). Written once, by the migration
 * that leaves that version, and never moved; a fresh install has none.
 */
export const INHERITED_POOL_MARK_SINCE_META_KEY = "inherited_pool_mark_since";

/**
 * `player_one_meta` key for the one-time owner Inbox update notice
 * (`gateway/update-notice/start.ts`). Stamped on fresh database creation
 * (`previousSchemaVersion === 0`) so a brand-new install never posts it,
 * while an install upgraded from an earlier release lacks it
 * and posts the entry once. Leaves `PLAYER_ONE_DB_SCHEMA_VERSION` unchanged
 * so rolling back to the previous release starts cleanly.
 */
export const RELEASE_UPDATE_NOTICE_META_KEY = "update_notice_checked:2026-12-27";
export const RIBBON_UPDATE_NOTICE_META_KEY = "update_notice_checked:2026-12-30-ribbon";
export const RELEASE_421_UPDATE_NOTICE_META_KEY = "update_notice_checked:4.2.1";
export const RELEASE_426_UPDATE_NOTICE_META_KEY = "update_notice_checked:4.2.6";

function normalizeFoldEndpointUrl(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) {
    return null;
  }
  const trimmed = value.trim();
  try {
    const parsed = new URL(trimmed);
    parsed.hash = "";
    parsed.search = "";
    parsed.protocol = parsed.protocol.toLowerCase();
    parsed.hostname = parsed.hostname.toLowerCase();
    parsed.pathname = parsed.pathname.replace(/\/+$/, "") || "/";
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return trimmed.replace(/\/+$/, "") || null;
  }
}

function normalizeFoldProjectId(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : null;
}

function foldSourceConfig(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function ensureComposerQueueSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_composer_queue_state (
      session_key TEXT PRIMARY KEY,
      paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
      pause_reason TEXT CHECK (pause_reason IS NULL OR pause_reason IN ('user', 'error')),
      revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
      updated_at INTEGER NOT NULL
    );
  `);
  const columns = db.prepare("PRAGMA table_info(session_input_queue)").all() as Array<{ name: string }>;
  const has = (name: string) => columns.some((column) => column.name === name);
  if (!has("composer_item")) {
    db.exec(
      "ALTER TABLE session_input_queue ADD COLUMN composer_item INTEGER NOT NULL DEFAULT 0 CHECK (composer_item IN (0, 1))",
    );
  }
  if (!has("item_kind")) {
    db.exec(
      "ALTER TABLE session_input_queue ADD COLUMN item_kind TEXT NOT NULL DEFAULT 'message' CHECK (item_kind IN ('message', 'session-settings'))",
    );
  }
  if (!has("order_key")) {
    db.exec("ALTER TABLE session_input_queue ADD COLUMN order_key INTEGER");
  }
  if (!has("steer_mode")) {
    db.exec("ALTER TABLE session_input_queue ADD COLUMN steer_mode TEXT");
  }
  if (!has("display_text")) {
    db.exec("ALTER TABLE session_input_queue ADD COLUMN display_text TEXT");
  }
  if (!has("attachments_json")) {
    db.exec(
      "ALTER TABLE session_input_queue ADD COLUMN attachments_json TEXT CHECK (attachments_json IS NULL OR json_valid(attachments_json))",
    );
  }
  if (!has("patch_json")) {
    db.exec(
      "ALTER TABLE session_input_queue ADD COLUMN patch_json TEXT CHECK (patch_json IS NULL OR json_valid(patch_json))",
    );
  }
  if (!has("unset_fields_json")) {
    db.exec(
      "ALTER TABLE session_input_queue ADD COLUMN unset_fields_json TEXT CHECK (unset_fields_json IS NULL OR json_valid(unset_fields_json))",
    );
  }
  if (!has("steer_reject_reason")) {
    db.exec("ALTER TABLE session_input_queue ADD COLUMN steer_reject_reason TEXT");
  }
  if (!has("delivery_issue")) {
    db.exec("ALTER TABLE session_input_queue ADD COLUMN delivery_issue TEXT");
  }
  if (!has("cooldown_until")) {
    db.exec("ALTER TABLE session_input_queue ADD COLUMN cooldown_until INTEGER");
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_session_input_queue_composer
      ON session_input_queue(session_key, composer_item, order_key, delivery_id);
  `);
}

function ensureFoldSourceIdentityColumns(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(fold_sources)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "endpoint_url")) {
    db.exec("ALTER TABLE fold_sources ADD COLUMN endpoint_url TEXT");
  }
  if (!columns.some((column) => column.name === "fold_project_id")) {
    db.exec("ALTER TABLE fold_sources ADD COLUMN fold_project_id TEXT");
  }
  if (!columns.some((column) => column.name === "is_manual")) {
    db.exec("ALTER TABLE fold_sources ADD COLUMN is_manual INTEGER NOT NULL DEFAULT 0 CHECK (is_manual IN (0, 1))");
  }
}

/**
 * Whether each source's Fold project still exists on its endpoint (#700).
 *
 * `ok` is the default for every existing row, so an upgraded tenant behaves
 * exactly as before until a sweep has actually looked. `missing` means an
 * endpoint that ANSWERED did not list the project; `unreachable` means the
 * endpoint said nothing, which is deliberately a different state -- an outage
 * must never read as every project having been deleted.
 *
 * `availability_checked_at` is stamped when a row ENTERS its state, not on
 * every check, so it answers "missing since when" -- which is what the
 * seven-day removal and the management list both need.
 */
function ensureFoldSourceAvailabilityColumns(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(fold_sources)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "availability")) {
    db.exec(
      "ALTER TABLE fold_sources ADD COLUMN availability TEXT NOT NULL DEFAULT 'ok' " +
        "CHECK (availability IN ('ok', 'missing', 'unreachable'))",
    );
  }
  if (!columns.some((column) => column.name === "availability_checked_at")) {
    db.exec("ALTER TABLE fold_sources ADD COLUMN availability_checked_at TEXT");
  }
  if (!columns.some((column) => column.name === "availability_reason")) {
    db.exec("ALTER TABLE fold_sources ADD COLUMN availability_reason TEXT");
  }
}

function ensureSessionIndexMetadataColumns(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(session_index)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "lastExternalUserAt")) {
    db.exec("ALTER TABLE session_index ADD COLUMN lastExternalUserAt TEXT");
  }
  if (!columns.some((column) => column.name === "isArchived")) {
    db.exec("ALTER TABLE session_index ADD COLUMN isArchived INTEGER NOT NULL DEFAULT 0 CHECK (isArchived IN (0, 1))");
  }
  // The chat's tabs beside it (planning/panels), JSON owned by panels/store.ts.
  // Every existing chat starts with none (NULL), and a chat whose old pane left
  // a `currentPreview` converts it into its first tab on first read. The CHECK
  // is on the CREATE TABLE only: SQLite cannot add one by ALTER, and the panels
  // store writes only JSON it serialised itself.
  if (!columns.some((column) => column.name === "panels")) {
    db.exec("ALTER TABLE session_index ADD COLUMN panels TEXT");
  }
  if (!columns.some((column) => column.name === "contextProjectionSource")) {
    db.exec(
      "ALTER TABLE session_index ADD COLUMN contextProjectionSource TEXT CHECK (contextProjectionSource IS NULL OR contextProjectionSource IN ('transcript-path', 'compaction'))",
    );
  }
  // Helper-chat lineage, projected from sessions.db so the sidebar filters
  // helpers out in SQL instead of by matching substrings of the session key.
  //
  // sessions.db stays the authority; these three are a disposable mirror,
  // written by sessionIndexOnStart from the entry the session_start hook has
  // already point-read, and rebuildable by reindex/reconcile.
  //
  // `isHelper` is NOT a column: it is `depth > 0`. Storing both would let the
  // two disagree, and a boolean that contradicts the depth beside it is worse
  // than a comparison.
  if (!columns.some((column) => column.name === "leadKey")) {
    db.exec("ALTER TABLE session_index ADD COLUMN leadKey TEXT");
  }
  if (!columns.some((column) => column.name === "rootKey")) {
    db.exec("ALTER TABLE session_index ADD COLUMN rootKey TEXT");
  }
  if (!columns.some((column) => column.name === "chatKind")) {
    // No CHECK on the added column: SQLite cannot add a CHECK constraint by
    // ALTER, and the default keeps every existing row valid until the sweep
    // reclassifies it. The derivation is the guard, not the column.
    db.exec("ALTER TABLE session_index ADD COLUMN chatKind TEXT NOT NULL DEFAULT 'chat'");
  }
  if (!columns.some((column) => column.name === "harnessMode")) {
    // How a coding-harness chat was started, mirrored from the session row's
    // `acp.mode`; null on every other chat. A persistent one is a chat the
    // operator can type into, which the list shows in its default view.
    db.exec("ALTER TABLE session_index ADD COLUMN harnessMode TEXT");
  }
  if (!columns.some((column) => column.name === "depth")) {
    // Default 0 so every pre-existing row reads as a lead chat: the sidebar's
    // default view is unchanged until the projection is filled, rather than
    // every historic chat vanishing into Helpers on the deploy that adds the
    // column.
    db.exec("ALTER TABLE session_index ADD COLUMN depth INTEGER NOT NULL DEFAULT 0 CHECK (depth >= 0)");
  }
  // How many other sides a chat another instance started holds (a team room
  // has two or more). A disposable mirror of the session entry's participants,
  // written only when they change (`a2a/conversation/participants.ts`); the
  // list row's `room` marker is derived from it and never stored. Default 0:
  // an existing hosted chat shows its marker from its next participant change.
  if (!columns.some((column) => column.name === "participantCount")) {
    db.exec(
      "ALTER TABLE session_index ADD COLUMN participantCount INTEGER NOT NULL DEFAULT 0 CHECK (participantCount >= 0)",
    );
  }
  // Created here rather than in the CREATE TABLE block above, because they
  // index columns that block does not declare on an existing tenant until the
  // ALTERs above have run.
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_session_index_leads_recency
      ON session_index(lastTextAt DESC, sessionKey) WHERE depth = 0;
    CREATE INDEX IF NOT EXISTS idx_session_index_helpers_recency
      ON session_index(lastTextAt DESC, sessionKey) WHERE depth > 0;
    CREATE INDEX IF NOT EXISTS idx_session_index_root_depth_recency
      ON session_index(rootKey, depth, lastTextAt DESC);
    -- A branch read goes level by level by lead inside its team
    -- (chat-catalog/session-team.ts): without this, each level scanned the
    -- whole team and sorted it.
    CREATE INDEX IF NOT EXISTS idx_session_index_root_lead
      ON session_index(rootKey, leadKey, sessionKey);
    CREATE INDEX IF NOT EXISTS idx_session_index_kind_recency
      ON session_index(chatKind, lastTextAt DESC, sessionKey);
    -- The sidebar orders by COALESCE(lastTextAt, updatedAt) (sidebar/store.ts,
    -- written there the same way, which is what lets SQLite match these), in
    -- one Project or across all of them. Without them every page sorted every
    -- chat in a temp b-tree.
    CREATE INDEX IF NOT EXISTS idx_session_index_project_sort_recency
      ON session_index(projectId, COALESCE(lastTextAt, updatedAt) DESC, sessionKey);
    CREATE INDEX IF NOT EXISTS idx_session_index_sort_recency
      ON session_index(COALESCE(lastTextAt, updatedAt) DESC, sessionKey);
    -- Retired after #214 (chat-catalog/agent-scope.ts no longer widens agent views by harnessMode + rootKey; T-6ba319d295fe).
    DROP INDEX IF EXISTS idx_session_index_harness_root;
  `);
}

/**
 * Backfill first-class Fold identities and collapse legacy slug-rename duplicates.
 * A direct project edge marks a source as manually managed. When duplicate rows
 * point at the same endpoint/project pair, keep the manual/linked row and merge
 * every direct edge onto it before deleting the redundant local row.
 */
function reconcileFoldSourceIdentities(db: DatabaseSync): void {
  const index = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_fold_sources_endpoint_project'")
    .get();
  if (index) {
    return;
  }

  type SourceRow = {
    id: string;
    config_json: string;
    endpoint_url: string | null;
    fold_project_id: string | null;
    is_manual: number;
    updated_at: string;
  };
  type EdgeRow = {
    project_id: string;
    source_id: string;
    priority: number;
    created_at: string;
  };

  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`
      UPDATE fold_sources
         SET is_manual = 1
       WHERE id IN (SELECT DISTINCT source_id FROM project_fold_sources)
    `);
    const rows = db
      .prepare(
        `SELECT id, config_json, endpoint_url, fold_project_id, is_manual, updated_at
           FROM fold_sources
          ORDER BY id`,
      )
      .all() as SourceRow[];
    const updateIdentity = db.prepare("UPDATE fold_sources SET endpoint_url = ?, fold_project_id = ? WHERE id = ?");
    const normalizedRows = rows.map((row) => {
      const config = foldSourceConfig(row.config_json);
      const endpointUrl = normalizeFoldEndpointUrl(row.endpoint_url) ?? normalizeFoldEndpointUrl(config.url);
      const foldProjectId = normalizeFoldProjectId(row.fold_project_id) ?? normalizeFoldProjectId(config.projectId);
      updateIdentity.run(endpointUrl, foldProjectId, row.id);
      return { ...row, endpoint_url: endpointUrl, fold_project_id: foldProjectId };
    });

    const edgeCounts = new Map<string, number>();
    for (const row of db
      .prepare("SELECT source_id, COUNT(*) AS count FROM project_fold_sources GROUP BY source_id")
      .all() as Array<{ source_id: string; count: number }>) {
      edgeCounts.set(row.source_id, row.count);
    }
    const groups = new Map<string, SourceRow[]>();
    for (const row of normalizedRows) {
      if (!row.endpoint_url || !row.fold_project_id) {
        continue;
      }
      const key = `${row.endpoint_url}\u0000${row.fold_project_id}`;
      const group = groups.get(key) ?? [];
      group.push(row);
      groups.set(key, group);
    }

    const listEdges = db.prepare(
      `SELECT project_id, source_id, priority, created_at
         FROM project_fold_sources
        WHERE source_id = ?`,
    );
    const getEdge = db.prepare(
      `SELECT project_id, source_id, priority, created_at
         FROM project_fold_sources
        WHERE project_id = ? AND source_id = ?`,
    );
    const insertEdge = db.prepare(
      `INSERT INTO project_fold_sources (project_id, source_id, priority, created_at)
       VALUES (?, ?, ?, ?)`,
    );
    const updateEdge = db.prepare(
      `UPDATE project_fold_sources
          SET priority = ?, created_at = ?
        WHERE project_id = ? AND source_id = ?`,
    );
    const markManual = db.prepare("UPDATE fold_sources SET is_manual = 1 WHERE id = ?");
    const deleteSource = db.prepare("DELETE FROM fold_sources WHERE id = ?");

    for (const duplicates of groups.values()) {
      if (duplicates.length < 2) {
        continue;
      }
      duplicates.sort(
        (left, right) =>
          right.is_manual - left.is_manual ||
          (edgeCounts.get(right.id) ?? 0) - (edgeCounts.get(left.id) ?? 0) ||
          right.updated_at.localeCompare(left.updated_at) ||
          left.id.localeCompare(right.id),
      );
      const survivor = duplicates[0];
      if (duplicates.some((row) => row.is_manual === 1)) {
        markManual.run(survivor.id);
      }
      for (const duplicate of duplicates.slice(1)) {
        const edges = listEdges.all(duplicate.id) as EdgeRow[];
        for (const edge of edges) {
          const existing = getEdge.get(edge.project_id, survivor.id) as EdgeRow | undefined;
          if (!existing) {
            insertEdge.run(edge.project_id, survivor.id, edge.priority, edge.created_at);
            continue;
          }
          updateEdge.run(
            Math.max(existing.priority, edge.priority),
            existing.created_at < edge.created_at ? existing.created_at : edge.created_at,
            edge.project_id,
            survivor.id,
          );
        }
        deleteSource.run(duplicate.id);
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  db.exec(`
    CREATE UNIQUE INDEX idx_fold_sources_endpoint_project
      ON fold_sources(endpoint_url, fold_project_id)
      WHERE endpoint_url IS NOT NULL AND fold_project_id IS NOT NULL
  `);
}

function ensureProjectAvatarColumns(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(projects)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "avatar_kind")) {
    db.exec("ALTER TABLE projects ADD COLUMN avatar_kind TEXT NOT NULL DEFAULT 'default'");
  }
  if (!columns.some((column) => column.name === "avatar_value")) {
    db.exec("ALTER TABLE projects ADD COLUMN avatar_value TEXT");
  }
  if (columns.some((column) => column.name === "icon")) {
    db.exec(`
      UPDATE projects
         SET avatar_kind = 'icon', avatar_value = 'lucide:' || icon
       WHERE icon IS NOT NULL AND trim(icon) <> '' AND avatar_kind = 'default'
    `);
  }
}

function ensureApiKeyStorePreviewColumn(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(api_keys)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "store_preview")) {
    // Whether the usage log may keep a short excerpt of what this key sent.
    // On by default: a Player One tenant is the operator's own machine reading its
    // own traffic, and a log of bare numbers cannot be matched to anything they
    // remember doing. Keys that front someone else's data turn it off (#430).
    db.exec("ALTER TABLE api_keys ADD COLUMN store_preview INTEGER NOT NULL DEFAULT 1 CHECK (store_preview IN (0, 1))");
  }
}

function ensureApiKeyContactColumn(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(api_keys)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "contact_id")) {
    // The contact a coding harness's key speaks as (channel `mcp`, address the
    // key id). Contacts live in orchestration.db, so this is a soft reference,
    // null for every key that is not a harness key (planning/player-one-mcp/README.md).
    db.exec("ALTER TABLE api_keys ADD COLUMN contact_id TEXT");
  }
}

function ensureApiKeyPoolAndModelsColumns(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(api_keys)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "pool_id")) {
    // Optional account pool id this model key bills exclusively (null = unset, default behavior).
    db.exec("ALTER TABLE api_keys ADD COLUMN pool_id TEXT");
  }
  if (!columns.some((column) => column.name === "allowed_models_json")) {
    // Optional JSON array of canonical `provider/model` ids this model key may call (null = unrestricted).
    db.exec(
      "ALTER TABLE api_keys ADD COLUMN allowed_models_json TEXT CHECK (allowed_models_json IS NULL OR json_valid(allowed_models_json))",
    );
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_api_keys_pool_id ON api_keys(pool_id) WHERE pool_id IS NOT NULL");
}

/**
 * The two columns only the REQUESTING side of a pairing fills in.
 *
 * `code` is the plaintext code, and it is here on purpose: `docs/access.md`
 * has the requesting person read it out to the owner, possibly minutes after
 * the request, so the authenticated UI has to be able to show it again. It
 * lives only on the requester's own row, only until the request expires, and
 * the pruner deletes the row rather than blanking the column. The owner's row
 * never has it -- that side stores the hash and nothing else.
 *
 * `remote_request_id` is the id the OWNER assigned, which is what the
 * requester quotes when it asks whether a human has approved yet. Ids are not
 * shared between the two instances; each side keeps its own and remembers the
 * other's.
 */
function ensureA2aPairingRequesterColumns(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(a2a_pairing_requests)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "code")) {
    db.exec("ALTER TABLE a2a_pairing_requests ADD COLUMN code TEXT");
  }
  if (!columns.some((column) => column.name === "remote_request_id")) {
    db.exec("ALTER TABLE a2a_pairing_requests ADD COLUMN remote_request_id TEXT");
  }
}

/**
 * The salt the code commitment is bound to.
 *
 * The commitment was a bare SHA-256 of a ten-character code: 50 bits, unsalted,
 * and it crosses the wire and sits in `code_hash`. The independent review of
 * chunks B and C measured what that costs an attacker -- about five minutes on
 * eighty rented GPUs against a ten-minute code, and seconds on an ASIC -- and
 * the honest reading is that a casual proxy learns nothing from it and a funded
 * one learns the code. A per-request salt makes precomputation worthless and
 * the search per-request.
 *
 * Both sides carry it: the requester mints it, sends it beside the commitment,
 * and the owner stores it to recompute on approval.
 */
function ensureA2aPairingCodeSaltColumn(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(a2a_pairing_requests)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "code_salt")) {
    db.exec("ALTER TABLE a2a_pairing_requests ADD COLUMN code_salt TEXT");
  }
}

/**
 * Which project a published agent's conversations belong to.
 *
 * Operator ruling, 2026-09-20: the project is chosen by the PUBLISHER and never
 * by the caller. A peer that could name one would be choosing which of this
 * instance's projects its messages land in, which is the caller deciding an
 * owner's filing.
 *
 * NULL means the instance's default project, resolved at read time rather than
 * stamped here: a publication made before a default existed, or before an
 * operator moved it, must not carry a stale id. The picker is section 04's.
 */
/**
 * The two columns the short authenticated string needs while it is in flight.
 *
 * `sas_commitment` is what the requester committed to before it had seen the
 * owner's contribution, kept by the OWNER so the reveal can be checked against
 * it. `sas_private` is this side's own ephemeral private key, kept only until
 * the code is derived and cleared the moment it is -- a pairing is one exchange
 * and the key has no life beyond it.
 *
 * The derived code lands in the columns that already exist: the requester's
 * `code`, the owner's salted `code_hash`. Both sides derive the same string now,
 * which is what a SAS is, and the owner still stores only a hash of it.
 */
function ensureA2aPairingSasColumns(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(a2a_pairing_requests)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "sas_commitment")) {
    db.exec("ALTER TABLE a2a_pairing_requests ADD COLUMN sas_commitment TEXT");
  }
  if (!columns.some((column) => column.name === "sas_private")) {
    db.exec("ALTER TABLE a2a_pairing_requests ADD COLUMN sas_private TEXT");
  }
}

/**
 * Pairing wire 4: a pending request carries PROOFS, and no longer a code.
 *
 * `requester_proof` is on the OWNER's row: the asking installation's MAC under
 * the secret its person copied out, stored until the owner's person enters that
 * secret and it is checked against this. `owner_proof` is on the same row and
 * is written by the approval that consumed it: the owner's own MAC, which the
 * asking side fetches with its next status call and verifies before it imports
 * anything (`a2a/pairing/proof.ts`). Neither is a secret worth stealing: each
 * is a MAC over a public transcript under a 150-bit key that is never stored
 * on this side at all.
 *
 * THE FOUR WIRE 3 COLUMNS STAY, NULLABLE AND UNUSED: `code_hash` (NOT NULL, so
 * it is written as an empty string), `code_salt`, `sas_commitment` and
 * `sas_private`. Nothing reads them. Dropping a column is a table rebuild in
 * SQLite for no gain, and the asking side's `code` column is still in use: it
 * holds the secret its own person copies out.
 *
 * THE DELETE RUNS ONCE, WITH THE COLUMN ADDS, IN ONE TRANSACTION. Every row in
 * the table at that moment is a wire 3 request: it holds a derived code and no
 * proof, so under wire 4 it can be neither approved nor claimed. They live ten
 * minutes; a person asks again. "Once" is decided by the first column being
 * absent, so the delete and the add that ends that condition must not be
 * separable: a process that died after the ALTER and before the DELETE would
 * never delete, and would leave requests nobody can finish on a page with a box
 * to type into. SQLite's DDL is transactional, so either all of it happened or
 * none of it did, and a boot after a crash does the whole of it again. The
 * DELETE is first inside the transaction as well, which costs nothing and keeps
 * the order right for a reader who takes the transaction away. Not nested: the
 * runner calls this outside any transaction, as it called the retired open
 * publication rebuild, whose shape this followed.
 *
 * Grants, peers, publications and imports are not touched by this migration or
 * by wire 4 at all.
 */
function ensureA2aPairingProofColumns(db: DatabaseSync): void {
  const has = (name: string): boolean =>
    (db.prepare("PRAGMA table_info(a2a_pairing_requests)").all() as Array<{ name: string }>).some(
      (column) => column.name === name,
    );
  if (!has("requester_proof")) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec("DELETE FROM a2a_pairing_requests");
      db.exec("ALTER TABLE a2a_pairing_requests ADD COLUMN requester_proof TEXT");
      if (!has("owner_proof")) {
        db.exec("ALTER TABLE a2a_pairing_requests ADD COLUMN owner_proof TEXT");
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  // Cannot be reached with the first column present and this one absent, since
  // they are added together. Asked anyway, like every column in this file.
  if (!has("owner_proof")) {
    db.exec("ALTER TABLE a2a_pairing_requests ADD COLUMN owner_proof TEXT");
  }
}

/**
 * The ASKING side's row holds what the link's installation claimed, unproved.
 *
 * The reply to a pairing request is a plain JSON body, so the key and the agent
 * id in it are whatever answered the link chose to say, and both are things a
 * stranger can hold. They used to be resolved to a peer row and upserted into a
 * publication row at once, before any proof, which let a forged link that named
 * a friend's key and agent rewrite the address and the share token of the
 * connection that already existed (the independent review of pairing wire 4
 * proved it). So they wait HERE, on the request's own row, with the origin and
 * the token the person pasted and the label they typed, and the peer row, the
 * publication row and the import are written by the claim that has verified the
 * owner's proof and by nothing earlier (`a2a/pairing/outgoing.ts`).
 *
 * `publication_id` is NOT NULL and an asking row no longer has one, so it is
 * written as the empty string, as `code_hash` has been since wire 4. The owner's
 * row is unchanged: its publication is this installation's own and was never
 * taken on anybody's word.
 *
 * COLUMNS ONLY, AND NO ROW IS TOUCHED. An asking row made by the build before
 * names a publication row and holds none of these, so this build can neither
 * poll it nor prove from it. It is not deleted here: the row mapper reads an
 * asking row without its claims as no request at all (`a2a/store/rows.ts`), so
 * it is not listed, shows no code and answers `unknown_request`, and it goes at
 * its expiry ten minutes on like any other. A person asks again.
 */
function ensureA2aPairingClaimedColumns(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(a2a_pairing_requests)").all() as Array<{ name: string }>;
  for (const name of [
    "claimed_origin",
    "claimed_share_token",
    "claimed_host_agent_id",
    "claimed_peer_public_key",
    "claimed_label",
  ]) {
    if (!columns.some((column) => column.name === name)) {
      db.exec(`ALTER TABLE a2a_pairing_requests ADD COLUMN ${name} TEXT`);
    }
  }
}

/**
 * Where a peer may call this instance back, recorded on the grant.
 *
 * On the GRANT and not on the peer: a peer can hold several grants and a return
 * address is a term of the one approval a person gave. It is set once, when the
 * grant is created from an approved pairing, and never updated -- not from an
 * agent card, not from an envelope, not from a later unsigned reply. Changing
 * where an instance can be reached means pairing again, because the address was
 * in the code the two people compared and was disclosed to the approving person
 * in those words.
 *
 * NULL means the requester had no public URL to give. That is a legitimate
 * state and not a failure: answers inside a task return on the requester's own
 * outbound exchange, so an importer behind NAT can hold a conversation and
 * simply cannot be sent a later follow-up.
 *
 * Only an IMPORT grant on the requester's side has a meaningful value; on the
 * owner's export grant it is the address the owner may call. Both directions
 * use the column, which is why it is on the table rather than on a projection.
 */
function ensureA2aGrantReturnOriginColumn(db: DatabaseSync): void {
  const grants = db.prepare("PRAGMA table_info(a2a_grants)").all() as Array<{ name: string }>;
  if (!grants.some((column) => column.name === "return_origin")) {
    db.exec("ALTER TABLE a2a_grants ADD COLUMN return_origin TEXT");
  }
  // And on the pending request, because the owner learns the address in the
  // signed `pair/request` body and needs it twice afterwards: at the reveal, to
  // derive the same code the requester derived, and at the approval, to put it
  // on the grant. It goes with the request row when that row goes.
  const requests = db.prepare("PRAGMA table_info(a2a_pairing_requests)").all() as Array<{ name: string }>;
  if (!requests.some((column) => column.name === "return_origin")) {
    db.exec("ALTER TABLE a2a_pairing_requests ADD COLUMN return_origin TEXT");
  }
}

/**
 * The share profile: an unguessable link, and the words that go on its card.
 *
 * `share_token` is 256 random bits, and it is what a share URL carries in place
 * of the agent id it used to (`a2a/share-token.ts` says why at length). On OUR
 * publication it is the link we hand somebody; on a PEER'S it is the token our
 * person pasted, kept so a later profile refresh can ask the same question
 * again. Unique across the table, so a rotation cannot land on a live token and
 * a lookup by token cannot answer with two rows.
 *
 * NULLABLE, and it has to be: a publication written before this migration has
 * no token, and minting one during a migration would hand every existing
 * publication a link nobody was ever sent. `a2a.publish` mints on the next
 * publish, and a row with no token simply has no share URL to show, which the
 * page already knows how to say.
 *
 * `share_description` is the second half of the authored profile. `display_name`
 * is the first and already existed, which is the whole reason there is no
 * `share_name` beside this: the name a peer sees has one owner and this
 * migration does not create a second.
 */
function ensureA2aShareProfileColumns(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(a2a_published_agents)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "share_token")) {
    db.exec("ALTER TABLE a2a_published_agents ADD COLUMN share_token TEXT");
  }
  if (!columns.some((column) => column.name === "share_description")) {
    db.exec("ALTER TABLE a2a_published_agents ADD COLUMN share_description TEXT");
  }
  // A partial index, so the many rows with no token do not collide with each
  // other on NULL and the ones that have a token cannot collide at all.
  db.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_a2a_published_share_token ON a2a_published_agents(share_token) WHERE share_token IS NOT NULL",
  );
}

/**
 * The open publication: a sandboxed agent reachable by anybody, with its caps.
 *
 * A TABLE OF ITS OWN beside `a2a_published_agents` rather than columns on it,
 * because the two have different lifecycles. A publication exists the moment an
 * operator offers an agent and outlives every grant on it; an open publication
 * is proposed by an agent, confirmed by a person, and taken away the day they
 * close the link. `publication_id` is the primary key, so one publication can be
 * open in exactly one way, and the row is the one owner of "is this open, and
 * why is it not".
 *
 * `token_hash` is UNIQUE and the token itself is NEVER stored. The open route
 * hashes the path segment and looks the row up by that hash, exactly as section
 * 01 already does for a pairing code that is far weaker and lives for minutes.
 * SQLite treats NULLs as distinct in a unique index, which is what lets every
 * `pending` row carry no hash at once.
 *
 * The caps are thirteen columns with no SQL default on purpose: the defaults
 * have ONE owner, `a2a/open/types.ts`, and the insert always supplies them. A
 * copy of each number here would be a second owner that goes stale the first
 * time an operator decision moves one.
 *
 * `state` has no `closed`: closing revokes the grant terminally and deletes the
 * row, so re-opening mints a fresh grant and a fresh token rather than reviving
 * an approval a person ended.
 */
function ensureA2aPublicationProjectColumn(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(a2a_published_agents)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "project_id")) {
    db.exec("ALTER TABLE a2a_published_agents ADD COLUMN project_id TEXT");
  }
}

/**
 * What a task row has to carry for an exchange to survive a restart.
 *
 * Four columns, three facts, and each one closes a case where the runtime knew
 * something only in memory.
 *
 * `send_idempotency_key` is the key this exchange's delivery notices are
 * written under. Those notices are a SEQUENCE
 * (`a2a/conversation/delivery-state.ts`): an honest `pending` that nothing ever
 * closes is its own kind of lie. The only thing that could close one lived in
 * the promise chain the send deliberately abandons, so an importer restart lost
 * it and the chat said "not confirmed yet" for ever. A boot sweep can now read
 * the row and continue the SAME sequence rather than opening a second one about
 * the same message. Stamped write-once, the moment the peer names a task.
 *
 * `requester_device_id` and `requester_conn_id` are WHO asked for this
 * exchange. The local Stop rule (`canRequesterAbortChatRun`) is about who OWNS
 * a run, and a remote turn has no local run, so the remote half of Stop had
 * nothing to compare and was quietly wider than the local half inside one RPC.
 * These are the comparison it was missing.
 *
 * `reply_mark` is the transcript mark taken when this task's message was
 * admitted, on the HOSTING side. A reconnect arrives with a task id and nothing
 * else, so it used to read the conversation's last sixty rows -- every earlier
 * exchange in it, not this task's reply. The importer deduplicates those on the
 * host's own entry ids, but that lookup is a scan of its trailing megabyte and
 * not a uniqueness index, so a replay wider than the window appended twice.
 *
 * ALL FOUR ARE NULLABLE AND NONE IS BACKFILLED. A row written before this
 * migration belongs to an exchange nobody is waiting on any more, and minting a
 * key, a device or a mark for it would be inventing a fact about work that has
 * already happened. A row without one is simply skipped by the code that wants
 * it, which is the honest degradation.
 */
function ensureA2aTaskDeliveryColumns(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(a2a_tasks)").all() as Array<{ name: string }>;
  for (const name of ["send_idempotency_key", "requester_device_id", "requester_conn_id", "reply_mark"]) {
    if (!columns.some((column) => column.name === name)) {
      db.exec(`ALTER TABLE a2a_tasks ADD COLUMN ${name} TEXT`);
    }
  }
}

/**
 * How far a remote exchange has gone, so the next hop can be refused.
 *
 * Two agents messaging on one instance cannot loop forever: every waking send
 * carries a causal chain and consumes one of `TEAM_CHAT_MAX_CAUSAL_HOPS`.
 * Across the wire the chain rides the envelope, and the INBOUND bound is
 * enforced when a message arrives -- but a chain that restarted at hop 1 on
 * every message this instance SENDS bounds nothing: both sides would answer
 * for ever, each reading "plenty left".
 *
 * So the conversation carries the count. On the row rather than in memory
 * because a turn started before a restart answers after it, and a hop count
 * that resets when the process does is a bound an operator cannot rely on.
 * NULL is a chain nobody has started, which is what a first contact and a
 * human breaking the chain both look like.
 */
function ensureA2aContextChainColumns(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(a2a_contexts)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "chain_id")) {
    db.exec("ALTER TABLE a2a_contexts ADD COLUMN chain_id TEXT");
  }
  if (!columns.some((column) => column.name === "chain_hop")) {
    db.exec("ALTER TABLE a2a_contexts ADD COLUMN chain_hop INTEGER");
  }
}

/**
 * The address a poke about this conversation goes to. Server-role rows only.
 *
 * A SECRET, because the path is the importer's whole authentication: read and
 * written through `store/contexts.ts`'s two dedicated functions and never part
 * of the conversation object, so it cannot ride into a log line with one.
 */
function ensureA2aContextReplyPokeColumn(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(a2a_contexts)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "reply_poke_url")) {
    db.exec("ALTER TABLE a2a_contexts ADD COLUMN reply_poke_url TEXT");
  }
}

/**
 * What a message sent after the other side's request has ended needs
 * remembered, on the conversation's own row (`a2a/store/contexts.ts` is the one
 * reader and writer).
 *
 * `carried_up_to` (server rows): the host's transcript entry id up to which
 * every send to this conversation has been handed to a stream. A new task's
 * read reaches back to it, so a send made after the last one carried is walked
 * even when the other side's person wrote before their pull ran.
 *
 * `received_reply_ids` (client rows): a JSON array of the host entry ids this
 * instance has already taken into the chat from this conversation, the newest
 * sixty-four. A pull that is answered with them again hands none of them to the
 * ingress, so a replay no longer leans on the transcript scan's megabyte.
 *
 * `pull_owed_at` (client rows): a poke this instance heard and could not serve
 * at once. The boot sweep takes those first; it clears once a pull has
 * honoured it.
 *
 * `late_mark_at`: when any of the three last moved. It is what bounds them. A
 * conversation that ends has all four emptied in the same statement, and the
 * hourly maintenance pass empties the ones that have not moved for a week, the
 * longest an importer keeps its reply window open
 * (`pruneA2aLateSendMarks`). Both indexes are partial, so they hold only the
 * rows that carry something and the sweep never reads a quiet conversation.
 *
 * ALL NULLABLE AND NONE BACKFILLED. A conversation from before this migration
 * has carried nothing that anybody recorded, and its next exchange starts from
 * its own mark, as it always did.
 */
function ensureA2aLateSendColumns(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(a2a_contexts)").all() as Array<{ name: string }>;
  for (const [name, type] of [
    ["carried_up_to", "TEXT"],
    ["received_reply_ids", "TEXT"],
    ["pull_owed_at", "INTEGER"],
    ["late_mark_at", "INTEGER"],
  ] as const) {
    if (!columns.some((column) => column.name === name)) {
      db.exec(`ALTER TABLE a2a_contexts ADD COLUMN ${name} ${type}`);
    }
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_a2a_contexts_late_mark
      ON a2a_contexts(late_mark_at) WHERE late_mark_at IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_a2a_contexts_pull_owed
      ON a2a_contexts(pull_owed_at) WHERE pull_owed_at IS NOT NULL;
  `);
}

function ensureProjectPinnedColumn(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(projects)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "is_pinned")) {
    db.exec("ALTER TABLE projects ADD COLUMN is_pinned INTEGER NOT NULL DEFAULT 0 CHECK (is_pinned IN (0, 1))");
  }
}

function ensureProjectDefaultWorkspaceColumn(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(projects)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "default_workspace_id")) {
    db.exec("ALTER TABLE projects ADD COLUMN default_workspace_id TEXT");
  }
}

function ensureProjectPoolColumns(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(projects)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "allowed_pools_json")) {
    db.exec("ALTER TABLE projects ADD COLUMN allowed_pools_json TEXT");
  }
  if (!columns.some((column) => column.name === "default_pool_id")) {
    db.exec("ALTER TABLE projects ADD COLUMN default_pool_id TEXT");
  }
}

function ensureProjectLinkAccessColumn(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(project_links)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "access")) {
    db.exec(
      "ALTER TABLE project_links ADD COLUMN access TEXT NOT NULL DEFAULT 'use' CHECK (access IN ('use', 'manage'))",
    );
  }
}

function ensureChatHistoryColumns(db: DatabaseSync): void {
  const headerColumns = db.prepare("PRAGMA table_info(chat_history_index)").all() as Array<{
    name: string;
  }>;
  const offsetColumns = db.prepare("PRAGMA table_info(chat_history_offsets)").all() as Array<{
    name: string;
  }>;
  const ensureColumn = (
    table: "chat_history_index" | "chat_history_offsets",
    columns: Array<{ name: string }>,
    name: string,
    definition: string,
  ) => {
    if (!columns.some((column) => column.name === name)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
    }
  };

  ensureColumn("chat_history_index", headerColumns, "playerOneSessionVersion", "INTEGER");
  ensureColumn("chat_history_index", headerColumns, "usageEpoch", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn("chat_history_index", headerColumns, "usageInput", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn("chat_history_index", headerColumns, "usageOutput", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn("chat_history_index", headerColumns, "usageCacheRead", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn("chat_history_index", headerColumns, "usageCacheWrite", "INTEGER NOT NULL DEFAULT 0");

  ensureColumn("chat_history_offsets", offsetColumns, "usageEpoch", "INTEGER");
  ensureColumn("chat_history_offsets", offsetColumns, "usageInput", "INTEGER");
  ensureColumn("chat_history_offsets", offsetColumns, "usageOutput", "INTEGER");
  ensureColumn("chat_history_offsets", offsetColumns, "usageCacheRead", "INTEGER");
  ensureColumn("chat_history_offsets", offsetColumns, "usageCacheWrite", "INTEGER");
  ensureColumn("chat_history_offsets", offsetColumns, "toolCallId", "TEXT");
  ensureColumn("chat_history_offsets", offsetColumns, "toolName", "TEXT");
  ensureColumn("chat_history_offsets", offsetColumns, "toolResultIsError", "INTEGER");
  ensureColumn("chat_history_offsets", offsetColumns, "entryId", "TEXT");
  ensureColumn("chat_history_offsets", offsetColumns, "turnNo", "INTEGER");

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_chat_history_offsets_entry_id
      ON chat_history_offsets(sessionId, entryId)
  `);
}

function ensureSessionReportRepairColumns(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(session_locator_state)").all() as Array<{
    name: string;
  }>;
  const ensureColumn = (name: string, definition: string) => {
    if (!columns.some((column) => column.name === name)) {
      db.exec(`ALTER TABLE session_locator_state ADD COLUMN ${name} ${definition}`);
    }
  };

  ensureColumn("reportState", "TEXT");
  ensureColumn("reportCursorBytes", "INTEGER");
  ensureColumn("reportFileDev", "TEXT");
  ensureColumn("reportFileIno", "TEXT");
  ensureColumn("reportSkipLine", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn("reportTranscriptPath", "TEXT");
  ensureColumn("reportUpdatedAt", "TEXT");
  ensureColumn("reportAttempts", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn("reportLastError", "TEXT");
  ensureColumn("reportPruneSessionId", "TEXT");
  ensureColumn("reportPruneThroughRowId", "INTEGER");
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_session_locator_state_report_pruning
      ON session_locator_state(sessionKey) WHERE reportState = 'pruning'
  `);
}

function ensureCompactionReportColumns(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(compaction_reports)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "startedBy")) {
    db.exec("ALTER TABLE compaction_reports ADD COLUMN startedBy TEXT");
  }
}

function ensureEngramTargetBindingColumns(db: DatabaseSync): void {
  for (const table of ["engram_queue", "engram_runs"] as const) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "target_binding_json")) {
      db.exec(
        `ALTER TABLE ${table} ADD COLUMN target_binding_json TEXT CHECK (target_binding_json IS NULL OR json_valid(target_binding_json))`,
      );
    }
  }
}

function ensureEngramFailureColumns(db: DatabaseSync): void {
  const ensureColumn = (table: "engram_memory_settings" | "engram_runs", name: string, definition: string) => {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === name)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
    }
  };

  ensureColumn(
    "engram_memory_settings",
    "fault_scope",
    "TEXT CHECK (fault_scope IS NULL OR fault_scope IN ('memory_space', 'system'))",
  );
  ensureColumn(
    "engram_memory_settings",
    "fault_permanence",
    "TEXT CHECK (fault_permanence IS NULL OR fault_permanence IN ('permanent', 'transient', 'unknown'))",
  );
  ensureColumn("engram_memory_settings", "fault_category", "TEXT");
  ensureColumn("engram_memory_settings", "fault_code", "TEXT");
  // A per-Memory-Space safety cooldown (old tracker #710): a run that ends
  // without verified completion parks its own space, not the coordinator.
  ensureColumn("engram_memory_settings", "cooldown_until", "INTEGER");
  // The Space's entry in the systemic-failure counter and its park backoff
  // (old tracker #775): a fault confined to one Space parks that Space, and
  // enough Spaces parked the same way pause sleep everywhere.
  ensureColumn("engram_memory_settings", "park_signature", "TEXT");
  ensureColumn("engram_memory_settings", "parked_at", "INTEGER");
  ensureColumn(
    "engram_memory_settings",
    "consecutive_parks",
    "INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_parks >= 0)",
  );
  ensureColumn(
    "engram_runs",
    "failure_scope",
    "TEXT CHECK (failure_scope IS NULL OR failure_scope IN ('memory_space', 'system'))",
  );
  ensureColumn(
    "engram_runs",
    "failure_permanence",
    "TEXT CHECK (failure_permanence IS NULL OR failure_permanence IN ('permanent', 'transient', 'unknown'))",
  );
  ensureColumn("engram_runs", "failure_category", "TEXT");
  ensureColumn("engram_runs", "failure_code", "TEXT");
}

function ensureEngramRunHistory(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(engram_runs)").all() as Array<{ name: string }>;
  const ensureColumn = (name: string, definition: string) => {
    if (!columns.some((column) => column.name === name)) {
      db.exec(`ALTER TABLE engram_runs ADD COLUMN ${name} ${definition}`);
    }
  };

  ensureColumn("inbox_items_admitted_json", "TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(inbox_items_admitted_json))");
  ensureColumn(
    "inbox_items_cleared_json",
    "TEXT CHECK (inbox_items_cleared_json IS NULL OR json_valid(inbox_items_cleared_json))",
  );
  ensureColumn(
    "inbox_items_remaining_json",
    "TEXT CHECK (inbox_items_remaining_json IS NULL OR json_valid(inbox_items_remaining_json))",
  );
  ensureColumn(
    "organize_once_items_admitted_json",
    "TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(organize_once_items_admitted_json))",
  );
  ensureColumn(
    "organize_once_items_cleared_json",
    "TEXT CHECK (organize_once_items_cleared_json IS NULL OR json_valid(organize_once_items_cleared_json))",
  );
  ensureColumn("cleanup_pending_before", "INTEGER NOT NULL DEFAULT 0 CHECK (cleanup_pending_before IN (0, 1))");
  ensureColumn(
    "cleanup_pending_after",
    "INTEGER CHECK (cleanup_pending_after IS NULL OR cleanup_pending_after IN (0, 1))",
  );
  ensureColumn("history_aggregated", "INTEGER NOT NULL DEFAULT 0 CHECK (history_aggregated IN (0, 1))");

  db.exec(`
    CREATE TABLE IF NOT EXISTS engram_run_history_daily (
      slug                    TEXT NOT NULL,
      day                     TEXT NOT NULL,
      run_count               INTEGER NOT NULL DEFAULT 0 CHECK (run_count >= 0),
      inbox_items_admitted    INTEGER NOT NULL DEFAULT 0 CHECK (inbox_items_admitted >= 0),
      inbox_items_cleared     INTEGER NOT NULL DEFAULT 0 CHECK (inbox_items_cleared >= 0),
      total_duration_ms       INTEGER NOT NULL DEFAULT 0 CHECK (total_duration_ms >= 0),
      max_duration_ms         INTEGER NOT NULL DEFAULT 0 CHECK (max_duration_ms >= 0),
      completed_runs          INTEGER NOT NULL DEFAULT 0 CHECK (completed_runs >= 0),
      partial_runs            INTEGER NOT NULL DEFAULT 0 CHECK (partial_runs >= 0),
      faulted_runs            INTEGER NOT NULL DEFAULT 0 CHECK (faulted_runs >= 0),
      failed_runs             INTEGER NOT NULL DEFAULT 0 CHECK (failed_runs >= 0),
      timed_out_runs          INTEGER NOT NULL DEFAULT 0 CHECK (timed_out_runs >= 0),
      cancelled_runs          INTEGER NOT NULL DEFAULT 0 CHECK (cancelled_runs >= 0),
      latest_finished_at      INTEGER NOT NULL,
      PRIMARY KEY (slug, day)
    );

    CREATE INDEX IF NOT EXISTS idx_engram_run_history_daily_recency
      ON engram_run_history_daily(slug, day DESC);
  `);

  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`
      INSERT INTO engram_run_history_daily
        (slug, day, run_count, inbox_items_admitted, inbox_items_cleared,
         total_duration_ms, max_duration_ms, completed_runs, partial_runs,
         faulted_runs, failed_runs, timed_out_runs, cancelled_runs, latest_finished_at)
      SELECT slug,
             strftime('%Y-%m-%d', finished_at / 1000, 'unixepoch'),
             COUNT(*),
             COALESCE(SUM(json_array_length(inbox_items_admitted_json)), 0),
             COALESCE(SUM(json_array_length(inbox_items_cleared_json)), 0),
             COALESCE(SUM(CASE WHEN finished_at >= started_at THEN finished_at - started_at ELSE 0 END), 0),
             COALESCE(MAX(CASE WHEN finished_at >= started_at THEN finished_at - started_at ELSE 0 END), 0),
             SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END),
             SUM(CASE WHEN status = 'partial' THEN 1 ELSE 0 END),
             SUM(CASE WHEN status = 'faulted' THEN 1 ELSE 0 END),
             SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END),
             SUM(CASE WHEN status = 'timed_out' THEN 1 ELSE 0 END),
             SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END),
             MAX(finished_at)
        FROM engram_runs
       WHERE status <> 'running' AND finished_at IS NOT NULL AND history_aggregated = 0
         AND strftime('%Y-%m-%d', finished_at / 1000, 'unixepoch') IS NOT NULL
       GROUP BY slug, strftime('%Y-%m-%d', finished_at / 1000, 'unixepoch')
      ON CONFLICT(slug, day) DO UPDATE SET
        run_count = engram_run_history_daily.run_count + excluded.run_count,
        inbox_items_admitted = engram_run_history_daily.inbox_items_admitted + excluded.inbox_items_admitted,
        inbox_items_cleared = engram_run_history_daily.inbox_items_cleared + excluded.inbox_items_cleared,
        total_duration_ms = engram_run_history_daily.total_duration_ms + excluded.total_duration_ms,
        max_duration_ms = max(engram_run_history_daily.max_duration_ms, excluded.max_duration_ms),
        completed_runs = engram_run_history_daily.completed_runs + excluded.completed_runs,
        partial_runs = engram_run_history_daily.partial_runs + excluded.partial_runs,
        faulted_runs = engram_run_history_daily.faulted_runs + excluded.faulted_runs,
        failed_runs = engram_run_history_daily.failed_runs + excluded.failed_runs,
        timed_out_runs = engram_run_history_daily.timed_out_runs + excluded.timed_out_runs,
        cancelled_runs = engram_run_history_daily.cancelled_runs + excluded.cancelled_runs,
        latest_finished_at = max(engram_run_history_daily.latest_finished_at, excluded.latest_finished_at);

      UPDATE engram_runs
         SET history_aggregated = 1
       WHERE status <> 'running' AND finished_at IS NOT NULL AND history_aggregated = 0
         AND strftime('%Y-%m-%d', finished_at / 1000, 'unixepoch') IS NOT NULL;

      DELETE FROM engram_runs
       WHERE id IN (
         SELECT id
           FROM (
             SELECT id,
                    row_number() OVER (
                      PARTITION BY slug
                      ORDER BY finished_at DESC, started_at DESC, id DESC
                    ) AS retention_rank
               FROM engram_runs
              WHERE status <> 'running'
           )
          WHERE retention_rank > ${ENGRAM_RUN_DETAIL_HISTORY_LIMIT}
       );

      DELETE FROM engram_run_history_daily
       WHERE EXISTS (
         SELECT 1
           FROM (
             SELECT slug AS ranked_slug,
                    day AS ranked_day,
                    row_number() OVER (PARTITION BY slug ORDER BY day DESC) AS retention_rank
               FROM engram_run_history_daily
           )
          WHERE retention_rank > ${ENGRAM_RUN_DAILY_HISTORY_LIMIT}
            AND ranked_slug = engram_run_history_daily.slug
            AND ranked_day = engram_run_history_daily.day
       );
    `);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function ensureEngramCleanupCadence(db: DatabaseSync): void {
  const ensureColumn = (table: "engram_memory_settings" | "engram_runs", name: string, definition: string) => {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === name)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
    }
  };

  ensureColumn(
    "engram_memory_settings",
    "successful_runs_since_cleanup",
    "INTEGER NOT NULL DEFAULT 0 CHECK (successful_runs_since_cleanup >= 0)",
  );
  ensureColumn("engram_memory_settings", "last_cleanup_attempt_at", "TEXT");
  ensureColumn("engram_memory_settings", "last_cleanup_completed_at", "TEXT");
  ensureColumn(
    "engram_memory_settings",
    "initial_cleanup_pending",
    "INTEGER NOT NULL DEFAULT 1 CHECK (initial_cleanup_pending IN (0, 1))",
  );
  ensureColumn(
    "engram_runs",
    "cleanup_completed",
    "INTEGER CHECK (cleanup_completed IS NULL OR cleanup_completed IN (0, 1))",
  );

  db.exec(`
    UPDATE engram_memory_settings
       SET initial_cleanup_pending = 0
     WHERE initial_cleanup_pending <> 0
       AND (last_cleanup_completed_at IS NOT NULL OR EXISTS (
           SELECT 1
             FROM engram_runs
            WHERE engram_runs.slug = engram_memory_settings.slug
              AND engram_runs.cleanup_completed = 1
              AND engram_runs.status IN ('completed', 'partial')
         ));

    UPDATE engram_memory_settings
       SET initial_cleanup_pending = 1
     WHERE initial_cleanup_pending <> 1
       AND last_cleanup_completed_at IS NULL
       AND NOT EXISTS (
         SELECT 1
           FROM engram_runs
          WHERE engram_runs.slug = engram_memory_settings.slug
            AND engram_runs.cleanup_completed = 1
            AND engram_runs.status IN ('completed', 'partial')
       );
  `);
}

function ensureEngramBaselineMaintenanceColumns(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(engram_memory_settings)").all() as Array<{
    name: string;
  }>;
  const ensureColumn = (name: string, definition: string) => {
    if (!columns.some((column) => column.name === name)) {
      db.exec(`ALTER TABLE engram_memory_settings ADD COLUMN ${name} ${definition}`);
    }
  };

  ensureColumn("baseline_maintenance_version", "INTEGER NOT NULL DEFAULT 0 CHECK (baseline_maintenance_version >= 0)");
  ensureColumn("baseline_checked_version", "INTEGER NOT NULL DEFAULT 0 CHECK (baseline_checked_version >= 0)");
  ensureColumn("baseline_memory_id", "TEXT");
  ensureColumn("baseline_binding_version", "INTEGER");
  ensureColumn("baseline_root_fingerprint", "TEXT");
  ensureColumn("baseline_checked_at", "TEXT");
  ensureColumn("baseline_next_check_at", "INTEGER");
  ensureColumn(
    "baseline_status",
    "TEXT CHECK (baseline_status IS NULL OR baseline_status IN ('healthy', 'repaired', 'deferred', 'unsupported', 'failed'))",
  );
  ensureColumn("baseline_code", "TEXT");
  ensureColumn("baseline_reason", "TEXT");
  ensureColumn("held_back_notes_json", "TEXT");
  ensureColumn("sleep_disabled_by_fault", "INTEGER NOT NULL DEFAULT 0 CHECK (sleep_disabled_by_fault IN (0, 1))");
}

function repairSingleProjectLinks(db: DatabaseSync): void {
  const rows = db
    .prepare(
      `SELECT project_id, entity_type, entity_id, created_at
       FROM project_links
      WHERE entity_type IN ('job', 'scheduled_task')
      ORDER BY entity_type,
               entity_id,
               CASE WHEN project_id = ? THEN 1 ELSE 0 END,
               created_at DESC,
               project_id`,
    )
    .all(DEFAULT_PROJECT_ID) as Array<{
    project_id: string;
    entity_type: string;
    entity_id: string;
    created_at: string;
  }>;
  const seen = new Set<string>();
  const remove = db.prepare(
    `DELETE FROM project_links
      WHERE project_id = ? AND entity_type = ? AND entity_id = ?`,
  );
  for (const row of rows) {
    const key = `${row.entity_type}\u0000${row.entity_id}`;
    if (!seen.has(key)) {
      seen.add(key);
      continue;
    }
    remove.run(row.project_id, row.entity_type, row.entity_id);
  }
}

/** What `renameLegacyPlayerOneDbNames` found and did, for its tests and its one warning. */
export type LegacyDbRenameReport = {
  /**
   * DB1. `renamed`: `easy_meta` became `player_one_meta`. `replaced-empty`:
   * an empty `player_one_meta` was dropped first. `conflict`: both tables
   * hold rows, so neither is touched and the new one stays authoritative.
   */
  metaTable: "renamed" | "replaced-empty" | "conflict" | "none";
  /** DB2. Migration markers moved from `easy_migration:<id>` to `player_one_migration:<id>`. */
  markersRenamed: number;
  /** DB3. `renamed`: the column took its new name. `copied`: both existed, values moved across. */
  sessionVersionColumn: "renamed" | "copied" | "none";
};

const NEW_SESSION_VERSION_COLUMN = "playerOneSessionVersion";

function tableExists(db: DatabaseSync, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

/**
 * The schema number an existing 1p.db records, or null when it records none
 * (a new file, or one no build has migrated yet). Reads and never writes, so
 * the boot can ask before it migrates (`copyPlayerOneDbBeforeMigration`). An
 * older build's meta table is read under its own name: the rename is the
 * migration's first step and has not run yet. NaN when the value is not a
 * number.
 */
export function readStoredPlayerOneDbSchemaVersion(db: DatabaseSync): number | null {
  for (const metaTable of ["player_one_meta", LEGACY_META_TABLE]) {
    if (!tableExists(db, metaTable)) {
      continue;
    }
    const row = db.prepare(`SELECT value FROM ${metaTable} WHERE key = 'schema_version'`).get() as
      | { value: unknown }
      | undefined;
    if (row !== undefined && row.value !== null) {
      return Number(row.value);
    }
  }
  return null;
}

/**
 * The names an older build gave things inside `1p.db`, renamed the first time
 * this build opens the file (operator ruling 45, planning/rename-player-one/
 * PLAN.md; scripts/rename-player-one/host/RULES.md DB1 to DB3). Stored data
 * is otherwise read as it is; tables and columns are the exception because
 * SQL names them, so they are renamed once rather than read both ways.
 *
 * DB1: `easy_meta` becomes `player_one_meta`. Without it this build would
 * create an empty meta table, read schema version 0 and lose every migration
 * marker, so every boot-once migration would run again.
 * DB2: a marker key `easy_migration:<id>` becomes `player_one_migration:<id>`,
 * unless the new key is already there.
 * DB3: `chat_history_index.easySessionVersion` becomes
 * `playerOneSessionVersion`; if both columns exist the values move across and
 * the old column stays, emptied.
 *
 * Guarded and idempotent: each step looks before it writes, so a database
 * already in the new shape is read and not written, and a second open finds
 * nothing to do. Runs before anything else touches the file, inside one
 * transaction.
 */
export function renameLegacyPlayerOneDbNames(db: DatabaseSync): LegacyDbRenameReport {
  const report: LegacyDbRenameReport = { metaTable: "none", markersRenamed: 0, sessionVersionColumn: "none" };
  const legacyMeta = tableExists(db, LEGACY_META_TABLE);
  const newMeta = tableExists(db, "player_one_meta");
  const renamableMarker = (): boolean =>
    tableExists(db, "player_one_meta") &&
    db
      .prepare(
        `SELECT 1 FROM player_one_meta AS legacy
          WHERE substr(legacy.key, 1, ?) = ?
            AND NOT EXISTS (SELECT 1 FROM player_one_meta AS taken WHERE taken.key = ? || substr(legacy.key, ?))
          LIMIT 1`,
      )
      .get(
        LEGACY_MIGRATION_MARKER_PREFIX.length,
        LEGACY_MIGRATION_MARKER_PREFIX,
        PLAYER_ONE_MIGRATION_MARKER_PREFIX,
        LEGACY_MIGRATION_MARKER_PREFIX.length + 1,
      ) !== undefined;
  const historyColumns = tableExists(db, "chat_history_index")
    ? (db.prepare("PRAGMA table_info(chat_history_index)").all() as Array<{ name: string }>).map((c) => c.name)
    : [];
  const hasLegacyColumn = historyColumns.includes(LEGACY_SESSION_VERSION_KEY);
  const hasNewColumn = historyColumns.includes(NEW_SESSION_VERSION_COLUMN);
  const legacyColumnHoldsValues =
    hasLegacyColumn &&
    hasNewColumn &&
    db.prepare(`SELECT 1 FROM chat_history_index WHERE ${LEGACY_SESSION_VERSION_KEY} IS NOT NULL LIMIT 1`).get() !==
      undefined;
  if (!legacyMeta && !renamableMarker() && !(hasLegacyColumn && (!hasNewColumn || legacyColumnHoldsValues))) {
    return report;
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    if (legacyMeta && !newMeta) {
      db.exec(`ALTER TABLE ${LEGACY_META_TABLE} RENAME TO player_one_meta`);
      report.metaTable = "renamed";
    } else if (legacyMeta) {
      const newMetaHoldsRows = db.prepare("SELECT 1 FROM player_one_meta LIMIT 1").get() !== undefined;
      if (newMetaHoldsRows) {
        report.metaTable = "conflict";
      } else {
        db.exec("DROP TABLE player_one_meta");
        db.exec(`ALTER TABLE ${LEGACY_META_TABLE} RENAME TO player_one_meta`);
        report.metaTable = "replaced-empty";
      }
    }
    if (renamableMarker()) {
      const moved = db
        .prepare(
          `UPDATE player_one_meta
              SET key = ? || substr(key, ?)
            WHERE substr(key, 1, ?) = ?
              AND NOT EXISTS (
                SELECT 1 FROM player_one_meta AS taken WHERE taken.key = ? || substr(player_one_meta.key, ?)
              )`,
        )
        .run(
          PLAYER_ONE_MIGRATION_MARKER_PREFIX,
          LEGACY_MIGRATION_MARKER_PREFIX.length + 1,
          LEGACY_MIGRATION_MARKER_PREFIX.length,
          LEGACY_MIGRATION_MARKER_PREFIX,
          PLAYER_ONE_MIGRATION_MARKER_PREFIX,
          LEGACY_MIGRATION_MARKER_PREFIX.length + 1,
        );
      report.markersRenamed = Number(moved.changes ?? 0);
    }
    if (hasLegacyColumn && !hasNewColumn) {
      db.exec(
        `ALTER TABLE chat_history_index RENAME COLUMN ${LEGACY_SESSION_VERSION_KEY} TO ${NEW_SESSION_VERSION_COLUMN}`,
      );
      report.sessionVersionColumn = "renamed";
    } else if (legacyColumnHoldsValues) {
      db.exec(
        `UPDATE chat_history_index
            SET ${NEW_SESSION_VERSION_COLUMN} = COALESCE(${NEW_SESSION_VERSION_COLUMN}, ${LEGACY_SESSION_VERSION_KEY}),
                ${LEGACY_SESSION_VERSION_KEY} = NULL
          WHERE ${LEGACY_SESSION_VERSION_KEY} IS NOT NULL`,
      );
      report.sessionVersionColumn = "copied";
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  if (report.metaTable === "conflict") {
    console.warn(
      `[1p.db] both ${LEGACY_META_TABLE} and player_one_meta hold rows; left ${LEGACY_META_TABLE} untouched and kept player_one_meta`,
    );
  }
  return report;
}

/** The UI preference key prefix that holds a Project's chat folders (chat-folders/store.ts). */
const CHAT_FOLDERS_PREF_PREFIX = "chatFolders:";

/**
 * One preference row's assignments into chat_folder_assignments, read the way
 * the sidebar always read them: only string folder ids under an `assign`
 * object. `row` is the alias that holds `key` and `value_json`.
 */
function chatFolderAssignmentsInsertSql(row: "NEW" | "pref"): string {
  // In a trigger NEW is in scope; the rebuild reads every preference row.
  const source = row === "pref" ? "ui_preferences pref, " : "";
  return `INSERT OR REPLACE INTO chat_folder_assignments (project_id, session_key, folder_id)
      SELECT substr(${row}.key, ${CHAT_FOLDERS_PREF_PREFIX.length + 1}), assignment.key, assignment.value
        FROM ${source}json_each(
               CASE
                 WHEN json_type(${row}.value_json, '$.assign') = 'object'
                 THEN json_extract(${row}.value_json, '$.assign')
                 ELSE '{}'
               END
             ) assignment
       WHERE substr(${row}.key, 1, ${CHAT_FOLDERS_PREF_PREFIX.length}) = '${CHAT_FOLDERS_PREF_PREFIX}'
         AND assignment.type = 'text';`;
}

/**
 * Rebuild the derived folder assignments from the preferences at every open.
 * It costs the number of assignments, not chats, and it heals a database the
 * triggers did not see being written (a file restored from before them).
 */
function rebuildChatFolderAssignments(db: DatabaseSync): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec("DELETE FROM chat_folder_assignments");
    db.exec(chatFolderAssignmentsInsertSql("pref"));
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function migratePlayerOneDb(db: DatabaseSync): void {
  renameLegacyPlayerOneDbNames(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS player_one_meta (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ui_preferences (
      key        TEXT PRIMARY KEY CHECK (length(trim(key)) > 0),
      value_json TEXT NOT NULL CHECK (json_valid(value_json)),
      updated_at TEXT NOT NULL
    );

    -- Sidebar chat-folder assignments, derived from each Project's
    -- 'chatFolders:<projectId>' preference ($.assign: sessionKey -> folderId),
    -- which stays the authority. The triggers below keep it in step with every
    -- writer of that preference, and rebuildChatFolderAssignments rebuilds it
    -- from the JSON at every open. sidebar/store.ts reads it so a folder's
    -- chats are found by key, not by a json_each joined to every chat.
    CREATE TABLE IF NOT EXISTS chat_folder_assignments (
      project_id  TEXT NOT NULL,
      session_key TEXT NOT NULL,
      folder_id   TEXT NOT NULL,
      PRIMARY KEY (project_id, session_key)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_chat_folder_assignments_folder
      ON chat_folder_assignments(project_id, folder_id, session_key);

    CREATE TRIGGER IF NOT EXISTS trg_chat_folder_assignments_pref_insert
    AFTER INSERT ON ui_preferences
    WHEN substr(NEW.key, 1, ${CHAT_FOLDERS_PREF_PREFIX.length}) = '${CHAT_FOLDERS_PREF_PREFIX}'
    BEGIN
      DELETE FROM chat_folder_assignments
       WHERE project_id = substr(NEW.key, ${CHAT_FOLDERS_PREF_PREFIX.length + 1});
      ${chatFolderAssignmentsInsertSql("NEW")}
    END;

    CREATE TRIGGER IF NOT EXISTS trg_chat_folder_assignments_pref_update
    AFTER UPDATE ON ui_preferences
    WHEN substr(OLD.key, 1, ${CHAT_FOLDERS_PREF_PREFIX.length}) = '${CHAT_FOLDERS_PREF_PREFIX}'
      OR substr(NEW.key, 1, ${CHAT_FOLDERS_PREF_PREFIX.length}) = '${CHAT_FOLDERS_PREF_PREFIX}'
    BEGIN
      DELETE FROM chat_folder_assignments
       WHERE project_id IN (
         substr(OLD.key, ${CHAT_FOLDERS_PREF_PREFIX.length + 1}),
         substr(NEW.key, ${CHAT_FOLDERS_PREF_PREFIX.length + 1})
       );
      ${chatFolderAssignmentsInsertSql("NEW")}
    END;

    CREATE TRIGGER IF NOT EXISTS trg_chat_folder_assignments_pref_delete
    AFTER DELETE ON ui_preferences
    WHEN substr(OLD.key, 1, ${CHAT_FOLDERS_PREF_PREFIX.length}) = '${CHAT_FOLDERS_PREF_PREFIX}'
    BEGIN
      DELETE FROM chat_folder_assignments
       WHERE project_id = substr(OLD.key, ${CHAT_FOLDERS_PREF_PREFIX.length + 1});
    END;

    CREATE TABLE IF NOT EXISTS projects (
      id          TEXT PRIMARY KEY,
      name        TEXT NOT NULL,
      description TEXT,
      avatar_kind TEXT NOT NULL DEFAULT 'default',
      avatar_value TEXT,
      is_pinned   INTEGER NOT NULL DEFAULT 0 CHECK (is_pinned IN (0, 1)),
      default_workspace_id TEXT,
      allowed_pools_json TEXT,
      default_pool_id TEXT,
      created_at  TEXT NOT NULL,
      updated_at  TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_projects_name ON projects(name COLLATE NOCASE);

    CREATE TABLE IF NOT EXISTS project_browser_profiles (
      project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      profile_name TEXT NOT NULL CHECK (length(trim(profile_name)) > 0),
      is_default  INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
      created_at  TEXT NOT NULL,
      updated_at  TEXT NOT NULL,
      PRIMARY KEY (project_id, profile_name)
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_project_browser_profiles_default
      ON project_browser_profiles(project_id) WHERE is_default = 1;
    CREATE INDEX IF NOT EXISTS idx_project_browser_profiles_profile
      ON project_browser_profiles(profile_name, project_id);

    CREATE TABLE IF NOT EXISTS project_links (
      project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      entity_type TEXT NOT NULL,
      entity_id   TEXT NOT NULL,
      created_at  TEXT NOT NULL,
      access      TEXT NOT NULL DEFAULT 'use' CHECK (access IN ('use', 'manage')),
      PRIMARY KEY (project_id, entity_type, entity_id)
    );

    CREATE INDEX IF NOT EXISTS idx_project_links_entity
      ON project_links(entity_type, entity_id);
    CREATE INDEX IF NOT EXISTS idx_project_links_project
      ON project_links(project_id, entity_type);

    CREATE TABLE IF NOT EXISTS global_links (
      entity_type TEXT NOT NULL CHECK (entity_type IN ('workspace', 'memory')),
      entity_id   TEXT NOT NULL,
      access      TEXT NOT NULL DEFAULT 'use' CHECK (access IN ('use', 'manage')),
      created_at  TEXT NOT NULL,
      updated_at  TEXT NOT NULL,
      PRIMARY KEY (entity_type, entity_id)
    );

    CREATE INDEX IF NOT EXISTS idx_global_links_entity_type
      ON global_links(entity_type, created_at, entity_id);

    -- Runtime-owned Engram coordinator. Memory Space files remain the content
    -- authority; scheduling, settings, queue state and run history live here.
    CREATE TABLE IF NOT EXISTS engram_coordinator_settings (
      id                         INTEGER PRIMARY KEY CHECK (id = 1),
      enabled                    INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      operator_paused            INTEGER NOT NULL DEFAULT 0 CHECK (operator_paused IN (0, 1)),
      max_concurrent             INTEGER NOT NULL DEFAULT 2 CHECK (max_concurrent BETWEEN 1 AND 8),
      scan_interval_seconds      INTEGER NOT NULL DEFAULT 60 CHECK (scan_interval_seconds BETWEEN 10 AND 3600),
      min_start_interval_minutes INTEGER NOT NULL DEFAULT 60 CHECK (min_start_interval_minutes BETWEEN 60 AND 10080),
      health_check_interval_minutes INTEGER NOT NULL DEFAULT 10 CHECK (health_check_interval_minutes = 10),
      health_reply_minutes       INTEGER NOT NULL DEFAULT 5 CHECK (health_reply_minutes = 5),
      pause_on_resource_pressure INTEGER NOT NULL DEFAULT 1 CHECK (pause_on_resource_pressure IN (0, 1)),
      pause_on_low_capacity      INTEGER NOT NULL DEFAULT 1 CHECK (pause_on_low_capacity IN (0, 1)),
      capacity_reserve_percent   INTEGER NOT NULL DEFAULT 10 CHECK (capacity_reserve_percent BETWEEN 0 AND 100),
      cooldown_until             INTEGER,
      consecutive_failures       INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
      last_failure_at            INTEGER,
      last_failure_reason        TEXT,
      circuit_disabled_at        INTEGER,
      circuit_disabled_reason    TEXT,
      probation_after_at         INTEGER,
      updated_at                 TEXT NOT NULL
    );

    INSERT OR IGNORE INTO engram_coordinator_settings (id, updated_at)
    VALUES (1, datetime('now'));

    -- The watchdog is a non-configurable safety boundary: ask after ten
    -- minutes and require the checkpoint within five more minutes.
    UPDATE engram_coordinator_settings
       SET health_check_interval_minutes = 10,
           health_reply_minutes = 5
     WHERE health_check_interval_minutes <> 10 OR health_reply_minutes <> 5;

    CREATE TABLE IF NOT EXISTS engram_memory_settings (
      slug              TEXT PRIMARY KEY CHECK (length(trim(slug)) > 0),
      title             TEXT,
      sleep_enabled     INTEGER NOT NULL DEFAULT 1 CHECK (sleep_enabled IN (0, 1)),
      threshold_files   INTEGER NOT NULL DEFAULT ${ENGRAM_DEFAULT_THRESHOLD_FILES} CHECK (threshold_files >= 1),
      threshold_minutes INTEGER NOT NULL DEFAULT ${ENGRAM_DEFAULT_THRESHOLD_MINUTES} CHECK (threshold_minutes >= 1),
      discovered_at     TEXT,
      last_sleep_at     TEXT,
      last_started_at   TEXT,
      fault_at          TEXT,
      fault_reason      TEXT,
      fault_scope       TEXT CHECK (fault_scope IS NULL OR fault_scope IN ('memory_space', 'system')),
      fault_permanence  TEXT CHECK (fault_permanence IS NULL OR fault_permanence IN ('permanent', 'transient', 'unknown')),
      fault_category    TEXT,
      fault_code        TEXT,
      cooldown_until    INTEGER,
      park_signature    TEXT,
      parked_at         INTEGER,
      consecutive_parks INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_parks >= 0),
      successful_runs_since_cleanup INTEGER NOT NULL DEFAULT 0 CHECK (successful_runs_since_cleanup >= 0),
      last_cleanup_attempt_at TEXT,
      last_cleanup_completed_at TEXT,
      initial_cleanup_pending INTEGER NOT NULL DEFAULT 1 CHECK (initial_cleanup_pending IN (0, 1)),
      baseline_maintenance_version INTEGER NOT NULL DEFAULT 0 CHECK (baseline_maintenance_version >= 0),
      baseline_checked_version INTEGER NOT NULL DEFAULT 0 CHECK (baseline_checked_version >= 0),
      baseline_memory_id TEXT,
      baseline_binding_version INTEGER,
      baseline_root_fingerprint TEXT,
      baseline_checked_at TEXT,
      baseline_next_check_at INTEGER,
      baseline_status TEXT CHECK (
        baseline_status IS NULL OR baseline_status IN (
          'healthy', 'repaired', 'deferred', 'unsupported', 'failed'
        )
      ),
      baseline_code TEXT,
      baseline_reason TEXT,
      held_back_notes_json TEXT,
      sleep_disabled_by_fault INTEGER NOT NULL DEFAULT 0 CHECK (sleep_disabled_by_fault IN (0, 1)),
      migrated_at       TEXT NOT NULL,
      updated_at        TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_engram_memory_settings_enabled
      ON engram_memory_settings(sleep_enabled, fault_at, last_started_at);

    CREATE TABLE IF NOT EXISTS engram_queue (
      id                    TEXT PRIMARY KEY,
      slug                  TEXT NOT NULL REFERENCES engram_memory_settings(slug) ON DELETE CASCADE,
      trigger_kind          TEXT NOT NULL CHECK (trigger_kind IN ('automatic', 'manual')),
      reason                TEXT NOT NULL CHECK (reason IN ('files', 'minutes', 'zone', 'manual')),
      priority              INTEGER NOT NULL DEFAULT 0,
      status                TEXT NOT NULL CHECK (status IN ('queued', 'launching', 'running')),
      queued_at             INTEGER NOT NULL,
      not_before_at         INTEGER NOT NULL,
      started_at            INTEGER,
      session_key           TEXT,
      agent_run_id          TEXT,
      target_binding_json   TEXT CHECK (target_binding_json IS NULL OR json_valid(target_binding_json)),
      pending_snapshot_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(pending_snapshot_json)),
      last_error            TEXT,
      attempts              INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      lease_owner           TEXT,
      lease_expires_at      INTEGER,
      last_checkpoint_at    INTEGER,
      next_health_check_at  INTEGER,
      health_check_deadline INTEGER,
      updated_at            INTEGER NOT NULL,
      UNIQUE (slug)
    );

    CREATE INDEX IF NOT EXISTS idx_engram_queue_dispatch
      ON engram_queue(status, not_before_at, priority DESC, queued_at, id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_engram_queue_session
      ON engram_queue(session_key) WHERE session_key IS NOT NULL;

    CREATE TABLE IF NOT EXISTS engram_runs (
      id                    TEXT PRIMARY KEY,
      queue_id              TEXT,
      slug                  TEXT NOT NULL,
      trigger_kind          TEXT NOT NULL CHECK (trigger_kind IN ('automatic', 'manual')),
      reason                TEXT NOT NULL CHECK (reason IN ('files', 'minutes', 'zone', 'manual')),
      status                TEXT NOT NULL CHECK (
        status IN ('running', 'completed', 'partial', 'faulted', 'failed', 'timed_out', 'cancelled')
      ),
      queued_at             INTEGER NOT NULL,
      started_at            INTEGER NOT NULL,
      finished_at           INTEGER,
      session_key           TEXT NOT NULL,
      agent_run_id          TEXT,
      target_binding_json   TEXT CHECK (target_binding_json IS NULL OR json_valid(target_binding_json)),
      pending_before        INTEGER NOT NULL DEFAULT 0,
      pending_after         INTEGER,
      summary_json          TEXT CHECK (summary_json IS NULL OR json_valid(summary_json)),
      error                 TEXT,
      failure_scope         TEXT CHECK (failure_scope IS NULL OR failure_scope IN ('memory_space', 'system')),
      failure_permanence    TEXT CHECK (failure_permanence IS NULL OR failure_permanence IN ('permanent', 'transient', 'unknown')),
      failure_category      TEXT,
      failure_code          TEXT,
      inbox_items_admitted_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(inbox_items_admitted_json)),
      inbox_items_cleared_json TEXT CHECK (inbox_items_cleared_json IS NULL OR json_valid(inbox_items_cleared_json)),
      inbox_items_remaining_json TEXT CHECK (inbox_items_remaining_json IS NULL OR json_valid(inbox_items_remaining_json)),
      organize_once_items_admitted_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(organize_once_items_admitted_json)),
      organize_once_items_cleared_json TEXT CHECK (organize_once_items_cleared_json IS NULL OR json_valid(organize_once_items_cleared_json)),
      cleanup_pending_before INTEGER NOT NULL DEFAULT 0 CHECK (cleanup_pending_before IN (0, 1)),
      cleanup_pending_after INTEGER CHECK (cleanup_pending_after IS NULL OR cleanup_pending_after IN (0, 1)),
      cleanup_completed INTEGER CHECK (cleanup_completed IS NULL OR cleanup_completed IN (0, 1)),
      history_aggregated    INTEGER NOT NULL DEFAULT 0 CHECK (history_aggregated IN (0, 1))
    );

    CREATE INDEX IF NOT EXISTS idx_engram_runs_recency
      ON engram_runs(started_at DESC, id);
    CREATE INDEX IF NOT EXISTS idx_engram_runs_slug_recency
      ON engram_runs(slug, started_at DESC, id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_engram_runs_queue
      ON engram_runs(queue_id) WHERE queue_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS engram_run_history_daily (
      slug                    TEXT NOT NULL,
      day                     TEXT NOT NULL,
      run_count               INTEGER NOT NULL DEFAULT 0 CHECK (run_count >= 0),
      inbox_items_admitted    INTEGER NOT NULL DEFAULT 0 CHECK (inbox_items_admitted >= 0),
      inbox_items_cleared     INTEGER NOT NULL DEFAULT 0 CHECK (inbox_items_cleared >= 0),
      total_duration_ms       INTEGER NOT NULL DEFAULT 0 CHECK (total_duration_ms >= 0),
      max_duration_ms         INTEGER NOT NULL DEFAULT 0 CHECK (max_duration_ms >= 0),
      completed_runs          INTEGER NOT NULL DEFAULT 0 CHECK (completed_runs >= 0),
      partial_runs            INTEGER NOT NULL DEFAULT 0 CHECK (partial_runs >= 0),
      faulted_runs            INTEGER NOT NULL DEFAULT 0 CHECK (faulted_runs >= 0),
      failed_runs             INTEGER NOT NULL DEFAULT 0 CHECK (failed_runs >= 0),
      timed_out_runs          INTEGER NOT NULL DEFAULT 0 CHECK (timed_out_runs >= 0),
      cancelled_runs          INTEGER NOT NULL DEFAULT 0 CHECK (cancelled_runs >= 0),
      latest_finished_at      INTEGER NOT NULL,
      PRIMARY KEY (slug, day)
    );

    CREATE INDEX IF NOT EXISTS idx_engram_run_history_daily_recency
      ON engram_run_history_daily(slug, day DESC);

    CREATE TABLE IF NOT EXISTS session_projects (
      session_key TEXT PRIMARY KEY,
      project_id  TEXT NOT NULL REFERENCES projects(id),
      updated_at  TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_session_projects_project ON session_projects(project_id);

    CREATE TRIGGER IF NOT EXISTS trg_session_projects_engram_default_insert
    BEFORE INSERT ON session_projects
    WHEN lower(trim(NEW.session_key)) LIKE 'agent:${ENGRAM_AGENT_ID}:%'
      AND NEW.project_id <> '${DEFAULT_PROJECT_ID}'
    BEGIN
      SELECT RAISE(ABORT, 'engram_session_project_immutable');
    END;

    CREATE TRIGGER IF NOT EXISTS trg_session_projects_engram_default_update
    BEFORE UPDATE OF session_key, project_id ON session_projects
    WHEN lower(trim(NEW.session_key)) LIKE 'agent:${ENGRAM_AGENT_ID}:%'
      AND NEW.project_id <> '${DEFAULT_PROJECT_ID}'
    BEGIN
      SELECT RAISE(ABORT, 'engram_session_project_immutable');
    END;

    -- Runtime-owned chat catalogue. Transcript files and sessions.db remain the
    -- runtime authorities; this table owns list, title, unread and usage metadata.
    -- Project membership deliberately stays in session_projects.
    CREATE TABLE IF NOT EXISTS session_index (
      sessionKey    TEXT PRIMARY KEY,
      sessionId     TEXT NOT NULL DEFAULT '',
      agentId       TEXT NOT NULL DEFAULT 'main',
      projectId     TEXT NOT NULL DEFAULT '${DEFAULT_PROJECT_ID}',
      title         TEXT,
      isPinned      INTEGER NOT NULL DEFAULT 0 CHECK (isPinned IN (0, 1)),
      isArchived    INTEGER NOT NULL DEFAULT 0 CHECK (isArchived IN (0, 1)),
      unread        INTEGER NOT NULL DEFAULT 0 CHECK (unread IN (0, 1)),
      unreadAgentCount INTEGER NOT NULL DEFAULT 0 CHECK (unreadAgentCount >= 0),
      pinLabel      TEXT,
      kind          TEXT,
      model         TEXT,
      modelProvider TEXT,
      messageCount  INTEGER NOT NULL DEFAULT 0 CHECK (messageCount >= 0),
      durationMs    INTEGER CHECK (durationMs IS NULL OR durationMs >= 0),
      firstText     TEXT,
      lastText      TEXT,
      firstTextAt   TEXT,
      lastTextAt    TEXT,
      lastExternalUserAt TEXT,
      inputTokens   INTEGER NOT NULL DEFAULT 0 CHECK (inputTokens >= 0),
      outputTokens  INTEGER NOT NULL DEFAULT 0 CHECK (outputTokens >= 0),
      totalTokens   INTEGER NOT NULL DEFAULT 0 CHECK (totalTokens >= 0),
      lastTurnPromptTokens INTEGER NOT NULL DEFAULT 0 CHECK (lastTurnPromptTokens >= 0),
      contextProjectionSource TEXT CHECK (
        contextProjectionSource IS NULL OR contextProjectionSource IN ('transcript-path', 'compaction')
      ),
      usageSchemaVersion INTEGER NOT NULL DEFAULT 0 CHECK (usageSchemaVersion >= 0),
      lastTurnInputTokens INTEGER NOT NULL DEFAULT 0 CHECK (lastTurnInputTokens >= 0),
      lastTurnOutputTokens INTEGER NOT NULL DEFAULT 0 CHECK (lastTurnOutputTokens >= 0),
      lastTurnCacheReadTokens INTEGER NOT NULL DEFAULT 0 CHECK (lastTurnCacheReadTokens >= 0),
      lastTurnCacheWriteTokens INTEGER NOT NULL DEFAULT 0 CHECK (lastTurnCacheWriteTokens >= 0),
      sinceCompactionInputTokens INTEGER NOT NULL DEFAULT 0 CHECK (sinceCompactionInputTokens >= 0),
      sinceCompactionOutputTokens INTEGER NOT NULL DEFAULT 0 CHECK (sinceCompactionOutputTokens >= 0),
      sinceCompactionCacheReadTokens INTEGER NOT NULL DEFAULT 0 CHECK (sinceCompactionCacheReadTokens >= 0),
      sinceCompactionCacheWriteTokens INTEGER NOT NULL DEFAULT 0 CHECK (sinceCompactionCacheWriteTokens >= 0),
      sinceCompactionTurnCount INTEGER NOT NULL DEFAULT 0 CHECK (sinceCompactionTurnCount >= 0),
      handoffFromSessionKey TEXT,
      handoffFromAgentId TEXT,
      -- Helper-chat lineage, projected from sessions.db. leadKey is the chat
      -- that spawned this one, rootKey the top of that chain (its own key for
      -- a root lead), depth 0 for a root lead and 1 for its helpers. A helper
      -- chat is depth > 0; there is deliberately no isHelper column.
      leadKey       TEXT,
      rootKey       TEXT,
      depth         INTEGER NOT NULL DEFAULT 0 CHECK (depth >= 0),
      -- What kind of thing this row is, derived from the session key by the one
      -- derivation in sessions/session-kind.ts. NOT the kind column above,
      -- which carries surface markers like flow-editor and means something else
      -- entirely.
      chatKind      TEXT NOT NULL DEFAULT 'chat'
                    CHECK (chatKind IN ('chat', 'helper', 'scheduled', 'flow', 'api')),
      -- How a coding-harness chat was started ('persistent' or 'oneshot'),
      -- mirrored from the session row's acp.mode; null on every other chat.
      -- chatKind reads it (sessions/session-kind.ts).
      harnessMode   TEXT,
      -- Other sides of a chat other instances are in; the row's room marker
      -- is derived from it (chat-catalog/session-index.ts sessionRoomOf).
      participantCount INTEGER NOT NULL DEFAULT 0 CHECK (participantCount >= 0),
      currentPreview TEXT CHECK (currentPreview IS NULL OR json_valid(currentPreview)),
      -- The chat's tabs beside it (planning/panels), as JSON owned by
      -- panels/store.ts. Replaces currentPreview, which stays one release so
      -- the previous image still boots on this state.
      panels TEXT CHECK (panels IS NULL OR json_valid(panels)),
      titleSource TEXT CHECK (
        titleSource IS NULL OR titleSource IN ('user', 'auto', 'derived', 'system')
      ),
      createdAt     TEXT NOT NULL CHECK (length(trim(createdAt)) > 0),
      updatedAt     TEXT NOT NULL CHECK (length(trim(updatedAt)) > 0),
      deletedAt     TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_session_index_agent_recency
      ON session_index(agentId, lastTextAt DESC, sessionKey);
    CREATE INDEX IF NOT EXISTS idx_session_index_agent_updated_recency
      ON session_index(agentId, updatedAt, sessionKey);
    CREATE INDEX IF NOT EXISTS idx_session_index_global_recency
      ON session_index(lastTextAt DESC, sessionKey);
    CREATE INDEX IF NOT EXISTS idx_session_index_project_recency
      ON session_index(projectId, lastTextAt DESC, sessionKey);
    CREATE INDEX IF NOT EXISTS idx_session_index_updated_recency
      ON session_index(updatedAt DESC, sessionKey);
    CREATE INDEX IF NOT EXISTS idx_session_index_unread_recency
      ON session_index(lastTextAt DESC, sessionKey) WHERE unreadAgentCount > 0;
    CREATE INDEX IF NOT EXISTS idx_session_index_pinned_recency
      ON session_index(updatedAt DESC, sessionKey) WHERE isPinned = 1;
    CREATE INDEX IF NOT EXISTS idx_session_index_agent_session_id
      ON session_index(agentId, sessionId);

    -- Shared Trash authority. Entity-specific data is an immutable, typed JSON
    -- snapshot so a permanently deleted active index row cannot erase the facts
    -- needed to restore or purge its generations and linked children.
    CREATE TABLE IF NOT EXISTS trash_index (
      entityType     TEXT NOT NULL CHECK (length(trim(entityType)) > 0),
      entityKey      TEXT NOT NULL CHECK (length(trim(entityKey)) > 0),
      parentKey      TEXT,
      parentRelation TEXT,
      projectId      TEXT NOT NULL CHECK (length(trim(projectId)) > 0),
      title          TEXT,
      deletedAt      TEXT NOT NULL CHECK (length(trim(deletedAt)) > 0),
      snapshotVersion INTEGER NOT NULL CHECK (snapshotVersion > 0),
      snapshotJson   TEXT NOT NULL CHECK (json_valid(snapshotJson)),
      CHECK (
        (parentKey IS NULL AND parentRelation IS NULL) OR
        (length(trim(parentKey)) > 0 AND length(trim(parentRelation)) > 0)
      ),
      PRIMARY KEY (entityType, entityKey)
    );

    CREATE INDEX IF NOT EXISTS idx_trash_index_type_date_key
      ON trash_index(entityType, deletedAt DESC, entityKey);
    CREATE INDEX IF NOT EXISTS idx_trash_index_type_project_date_key
      ON trash_index(entityType, projectId, deletedAt DESC, entityKey);
    CREATE INDEX IF NOT EXISTS idx_trash_index_type_parent
      ON trash_index(entityType, parentKey);

    CREATE TRIGGER IF NOT EXISTS trg_trash_index_snapshot_immutable
    BEFORE UPDATE OF snapshotVersion, snapshotJson ON trash_index
    WHEN OLD.snapshotVersion <> NEW.snapshotVersion OR OLD.snapshotJson <> NEW.snapshotJson
    BEGIN
      SELECT RAISE(ABORT, 'trash_snapshot_immutable');
    END;

    -- session_projects is authoritative. These mirrors keep the existing
    -- session_index SQL compatible during the gateway ownership cutover.
    CREATE TRIGGER IF NOT EXISTS trg_session_projects_index_insert
    AFTER INSERT ON session_projects
    BEGIN
      UPDATE session_index SET projectId = NEW.project_id WHERE sessionKey = NEW.session_key;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_session_projects_index_update
    AFTER UPDATE OF project_id ON session_projects
    BEGIN
      UPDATE session_index SET projectId = NEW.project_id WHERE sessionKey = NEW.session_key;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_session_projects_index_delete
    AFTER DELETE ON session_projects
    BEGIN
      UPDATE session_index
         SET projectId = '${DEFAULT_PROJECT_ID}'
       WHERE sessionKey = OLD.session_key;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_session_index_project_insert
    AFTER INSERT ON session_index
    BEGIN
      UPDATE session_index
         SET projectId = COALESCE(
           (SELECT project_id FROM session_projects WHERE session_key = NEW.sessionKey),
           '${DEFAULT_PROJECT_ID}'
         )
       WHERE sessionKey = NEW.sessionKey;
    END;

    CREATE TABLE IF NOT EXISTS fold_sources (
      id              TEXT PRIMARY KEY,
      name            TEXT NOT NULL,
      description     TEXT,
      config_json     TEXT NOT NULL DEFAULT '{}',
      created_at      TEXT NOT NULL,
      updated_at      TEXT NOT NULL,
      endpoint_url    TEXT,
      fold_project_id TEXT,
      is_manual       INTEGER NOT NULL DEFAULT 0 CHECK (is_manual IN (0, 1)),
      -- #700. See ensureFoldSourceAvailabilityColumns for what the three mean.
      availability            TEXT NOT NULL DEFAULT 'ok'
        CHECK (availability IN ('ok', 'missing', 'unreachable')),
      availability_checked_at TEXT,
      availability_reason     TEXT
    );

    CREATE TABLE IF NOT EXISTS project_fold_sources (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      source_id  TEXT NOT NULL REFERENCES fold_sources(id) ON DELETE CASCADE,
      priority   INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      PRIMARY KEY (project_id, source_id)
    );

    CREATE INDEX IF NOT EXISTS idx_project_fold_sources_project_priority
      ON project_fold_sources(project_id, priority DESC, source_id);
    CREATE INDEX IF NOT EXISTS idx_project_fold_sources_source
      ON project_fold_sources(source_id, project_id);

    -- Disposable runtime-owned byte-offset cache for bounded chat-history paging.
    -- Transcript JSONL files remain authoritative; these rows can always rebuild.
    CREATE TABLE IF NOT EXISTS chat_history_index (
      sessionId      TEXT PRIMARY KEY,
      transcriptPath TEXT NOT NULL,
      schemaVersion  INTEGER NOT NULL,
      lineage        TEXT,
      fileSize       INTEGER NOT NULL,
      mtimeMs        REAL NOT NULL,
      mtimeNs        TEXT,
      ctimeNs        TEXT,
      birthtimeNs    TEXT,
      fileDev        TEXT,
      fileIno        TEXT,
      prefixDigest   TEXT,
      tailChecksum   TEXT,
      itemCount      INTEGER NOT NULL DEFAULT 0,
      playerOneSessionVersion INTEGER,
      usageEpoch     INTEGER NOT NULL DEFAULT 0,
      usageInput     INTEGER NOT NULL DEFAULT 0,
      usageOutput    INTEGER NOT NULL DEFAULT 0,
      usageCacheRead INTEGER NOT NULL DEFAULT 0,
      usageCacheWrite INTEGER NOT NULL DEFAULT 0,
      updatedAt      TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS chat_history_offsets (
      sessionId   TEXT NOT NULL,
      seq         INTEGER NOT NULL,
      byteStart   INTEGER NOT NULL,
      byteLen     INTEGER NOT NULL,
      kind        TEXT NOT NULL,
      role        TEXT,
      timestampMs INTEGER,
      entryId     TEXT,
      turnNo      INTEGER,
      toolCallId  TEXT,
      toolName    TEXT,
      toolResultIsError INTEGER,
      usageEpoch  INTEGER,
      usageInput  INTEGER,
      usageOutput INTEGER,
      usageCacheRead INTEGER,
      usageCacheWrite INTEGER,
      PRIMARY KEY (sessionId, seq)
    );

    CREATE INDEX IF NOT EXISTS idx_chat_history_index_path
      ON chat_history_index(transcriptPath);
    -- The locator's cold catch-up asks for headers below the current schema
    -- version. On a converged install that is no row at all, and without this
    -- index the question cost a scan of every session (1.8 to 2.1 s of cold
    -- 1p.db reads on a 6,900 session tenant, at every boot, then on every
    -- idle locator tick). With it the guard is one covering-index probe.
    CREATE INDEX IF NOT EXISTS idx_chat_history_index_schema_version
      ON chat_history_index(schemaVersion);

    CREATE TABLE IF NOT EXISTS entry_aliases (
      sessionId  TEXT NOT NULL,
      oldEntryId TEXT NOT NULL,
      newEntryId TEXT NOT NULL,
      ts         INTEGER,
      PRIMARY KEY (sessionId, oldEntryId)
    );

    CREATE TABLE IF NOT EXISTS session_turn_state (
      sessionKey TEXT PRIMARY KEY,
      nextTurnNo INTEGER NOT NULL,
      updatedAt  TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS session_locator_state (
      sessionKey           TEXT PRIMARY KEY,
      state                TEXT,
      cursorSeq            INTEGER,
      updatedAt            TEXT,
      attempts             INTEGER,
      lastError            TEXT,
      reportState          TEXT,
      reportCursorBytes    INTEGER,
      reportFileDev        TEXT,
      reportFileIno        TEXT,
      reportSkipLine       INTEGER NOT NULL DEFAULT 0,
      reportTranscriptPath TEXT,
      reportUpdatedAt      TEXT,
      reportAttempts       INTEGER NOT NULL DEFAULT 0,
      reportLastError      TEXT,
      reportPruneSessionId TEXT,
      reportPruneThroughRowId INTEGER
    );

    -- The persisted catch-up picks rows by state; this turns its scan of the
    -- whole table into an index probe per wanted state.
    CREATE INDEX IF NOT EXISTS idx_session_locator_state_state
      ON session_locator_state(state);
    -- The background loop's idle picks (gateway/chat-history-index.ts,
    -- gateway/compaction-reports-store.ts) run every minute whatever the
    -- session count. These two let each pick read only the rows in the state it
    -- wants, in the order it wants them, instead of the whole table.
    -- The report prune pick's partial index is made in
    -- ensureSessionReportRepairColumns, once its column is sure to exist.
    CREATE INDEX IF NOT EXISTS idx_session_locator_state_pick
      ON session_locator_state(state, updatedAt, sessionKey);

    CREATE TABLE IF NOT EXISTS compaction_reports (
      sessionKey        TEXT NOT NULL,
      operationId       TEXT NOT NULL,
      reportEntryId     TEXT,
      compactionEntryId TEXT,
      firstEntryId      TEXT,
      lastEntryId       TEXT,
      firstTurnNo       INTEGER,
      lastTurnNo        INTEGER,
      fromTs            INTEGER,
      toTs              INTEGER,
      report            TEXT,
      createdAt         TEXT,
      startedBy         TEXT,
      PRIMARY KEY (sessionKey, operationId)
    );

    CREATE INDEX IF NOT EXISTS idx_compaction_reports_created_at
      ON compaction_reports(createdAt DESC);

    CREATE TABLE IF NOT EXISTS session_input_queue (
      delivery_id TEXT PRIMARY KEY,
      session_key TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      input_kind TEXT NOT NULL CHECK (input_kind IN ('user', 'system')),
      payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
      attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      available_at INTEGER NOT NULL,
      lease_owner TEXT,
      lease_expires_at INTEGER,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      composer_item INTEGER NOT NULL DEFAULT 0 CHECK (composer_item IN (0, 1)),
      item_kind TEXT NOT NULL DEFAULT 'message' CHECK (item_kind IN ('message', 'session-settings')),
      order_key INTEGER,
      steer_mode TEXT,
      display_text TEXT,
      attachments_json TEXT CHECK (attachments_json IS NULL OR json_valid(attachments_json)),
      patch_json TEXT CHECK (patch_json IS NULL OR json_valid(patch_json)),
      unset_fields_json TEXT CHECK (unset_fields_json IS NULL OR json_valid(unset_fields_json)),
      steer_reject_reason TEXT,
      delivery_issue TEXT,
      cooldown_until INTEGER,
      UNIQUE (session_key, idempotency_key)
    );

    CREATE INDEX IF NOT EXISTS idx_session_input_queue_ready
      ON session_input_queue(available_at, created_at, delivery_id);

    CREATE INDEX IF NOT EXISTS idx_session_input_queue_session_order
      ON session_input_queue(session_key, created_at, delivery_id);

    CREATE TABLE IF NOT EXISTS session_composer_queue_state (
      session_key TEXT PRIMARY KEY,
      paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
      pause_reason TEXT CHECK (pause_reason IS NULL OR pause_reason IN ('user', 'error')),
      revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS session_input_receipts (
      session_key TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      delivery_id TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK (outcome IN ('processed', 'dropped')),
      completed_at INTEGER NOT NULL,
      PRIMARY KEY (session_key, idempotency_key)
    );

    CREATE INDEX IF NOT EXISTS idx_session_input_receipts_completed
      ON session_input_receipts(completed_at);

    CREATE TABLE IF NOT EXISTS session_input_sender_watermarks (
      session_key TEXT NOT NULL,
      source_session_key TEXT NOT NULL,
      latest_created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (session_key, source_session_key)
    );

    CREATE TABLE IF NOT EXISTS media_audio_transcript_checkpoints (
      delivery_id        TEXT NOT NULL,
      attachment_index   INTEGER NOT NULL,
      source_fingerprint TEXT NOT NULL,
      segment_index      INTEGER NOT NULL,
      start_ms           INTEGER NOT NULL,
      end_ms             INTEGER NOT NULL,
      transcript         TEXT NOT NULL,
      updated_at         INTEGER NOT NULL,
      PRIMARY KEY (delivery_id, attachment_index, source_fingerprint, segment_index)
    );

    CREATE INDEX IF NOT EXISTS idx_media_audio_transcript_checkpoints_delivery
      ON media_audio_transcript_checkpoints(delivery_id);

    -- Runtime-owned OAuth connection state. The opaque state token is the row
    -- identity. Codes, client material and access or refresh tokens never enter
    -- 1p.db; adapter options here are non-secret routing metadata only.
    CREATE TABLE IF NOT EXISTS connection_oauth_intents (
      id                 TEXT PRIMARY KEY,
      adapter            TEXT NOT NULL,
      session_key        TEXT NOT NULL,
      agent_id           TEXT,
      project_id         TEXT,
      origin_json        TEXT CHECK (origin_json IS NULL OR json_valid(origin_json)),
      credential_item_id TEXT NOT NULL,
      setup_grant_id     TEXT,
      options_json       TEXT NOT NULL CHECK (json_valid(options_json)),
      scopes_json        TEXT NOT NULL CHECK (json_valid(scopes_json)),
      callback_url       TEXT NOT NULL,
      status             TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'processing', 'complete', 'failed', 'expired')),
      expires_at         INTEGER NOT NULL,
      processing_until   INTEGER,
      account_hint       TEXT,
      error_code         TEXT,
      created_at         INTEGER NOT NULL,
      updated_at         INTEGER NOT NULL,
      completed_at       INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_connection_oauth_ready
      ON connection_oauth_intents(adapter, status, expires_at);
    CREATE INDEX IF NOT EXISTS idx_connection_oauth_credential
      ON connection_oauth_intents(adapter, credential_item_id, created_at DESC);

    -- Scoped gateway API keys for the generic completion endpoint. Only the
    -- sha256/base64url token hash is stored; the plaintext token is shown once
    -- at creation and never persisted. key_prefix is display-only. The UNIQUE
    -- constraint on key_hash doubles as the token-lookup index.
    CREATE TABLE IF NOT EXISTS api_keys (
      id           TEXT PRIMARY KEY,
      name         TEXT NOT NULL,
      key_prefix   TEXT NOT NULL,
      key_hash     TEXT NOT NULL UNIQUE,
      scopes_json  TEXT NOT NULL CHECK (json_valid(scopes_json)),
      created_at   INTEGER NOT NULL,
      expires_at   INTEGER,
      revoked_at   INTEGER,
      last_used_at INTEGER,
      use_count    INTEGER NOT NULL DEFAULT 0 CHECK (use_count >= 0)
    );

    -- Per-key spend through the raw protocol proxy, accumulated per UTC day and
    -- qualified model id. api_keys.use_count counts authenticated attempts at
    -- auth time; this counts calls that completed and actually billed, so the
    -- two legitimately differ. Rows outlive the key so revoking one does not
    -- erase its spend history.
    CREATE TABLE IF NOT EXISTS api_key_usage (
      api_key_id         TEXT NOT NULL,
      day                TEXT NOT NULL,
      model              TEXT NOT NULL,
      calls              INTEGER NOT NULL DEFAULT 0 CHECK (calls >= 0),
      input_tokens       INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
      output_tokens      INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
      cache_read_tokens  INTEGER NOT NULL DEFAULT 0 CHECK (cache_read_tokens >= 0),
      cache_write_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_write_tokens >= 0),
      cost_usd           REAL NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
      PRIMARY KEY (api_key_id, day, model)
    );

    CREATE INDEX IF NOT EXISTS idx_api_key_usage_day ON api_key_usage(day);

    -- A2A agent sharing. Five facts with five lifecycles, deliberately not
    -- merged: a peer, an agent somebody published, one human approval pointing
    -- one way, the pending request that produced it, and the local registration
    -- an approved import gets. A name, a profile URL or an Agent Card refresh
    -- changes none of them.

    -- One authenticated instance, identified by its Ed25519 key and nothing
    -- else. is_self marks this instance's own row: a public URL grants no
    -- access even to its owner, so a request signed by our own key is refused
    -- rather than treated as trusted. label is operator-facing and mutable.
    CREATE TABLE IF NOT EXISTS a2a_peers (
      peer_id     TEXT PRIMARY KEY,
      key_id      TEXT NOT NULL UNIQUE,
      public_key  TEXT NOT NULL,
      label       TEXT,
      is_self     INTEGER NOT NULL DEFAULT 0 CHECK (is_self IN (0, 1)),
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    );

    -- An agent offered at an A2A endpoint, by us or by a peer. host_peer_id
    -- is who runs it, so host_agent_id is namespaced by authenticated peer
    -- and two peers may publish the same id without colliding. Card URL and
    -- display name are mutable metadata, never identity.
    CREATE TABLE IF NOT EXISTS a2a_published_agents (
      publication_id TEXT PRIMARY KEY,
      host_peer_id   TEXT NOT NULL,
      host_agent_id  TEXT NOT NULL,
      card_url       TEXT,
      display_name   TEXT,
      created_at     INTEGER NOT NULL,
      updated_at     INTEGER NOT NULL,
      UNIQUE (host_peer_id, host_agent_id)
    );

    -- One human approval. direction is the AUTHORIZATION direction, never the
    -- transport direction: export means the grantee peer may call one of our
    -- publications, import means we may call one of theirs. A reply travelling
    -- back down an export grant's connection is still that grant's traffic.
    -- Reciprocal imports are two rows with two ids, so revoking one leaves the
    -- other. revoked is terminal; a second approval mints a new grant_id.
    CREATE TABLE IF NOT EXISTS a2a_grants (
      grant_id         TEXT PRIMARY KEY,
      direction        TEXT NOT NULL CHECK (direction IN ('import', 'export')),
      grantee_peer_id  TEXT NOT NULL,
      publication_id   TEXT NOT NULL,
      state            TEXT NOT NULL CHECK (state IN ('pending', 'active', 'revoked')),
      -- Where the peer on the other end of THIS grant may call us back, or
      -- NULL when it gave no address. Set once from the approved pairing and
      -- never updated: see ensureA2aGrantReturnOriginColumn.
      return_origin    TEXT,
      approved_at      INTEGER,
      revoked_at       INTEGER,
      created_at       INTEGER NOT NULL,
      updated_at       INTEGER NOT NULL
    );

    -- At most one LIVE grant per direction per grantee per publication. Revoked
    -- rows are excluded so the audit trail keeps every past grant while a fresh
    -- approval is still refused a duplicate.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_a2a_grants_live
      ON a2a_grants(direction, grantee_peer_id, publication_id)
      WHERE state <> 'revoked';
    CREATE INDEX IF NOT EXISTS idx_a2a_grants_publication
      ON a2a_grants(publication_id, direction, state);

    -- The local canonical agent id an approved import registers under. Local
    -- and stable for life: the peer's ids never enter this instance's agent
    -- namespace, and a profile refresh or a reconnect cannot mint a second row.
    CREATE TABLE IF NOT EXISTS a2a_imported_agents (
      local_agent_id TEXT PRIMARY KEY,
      grant_id       TEXT NOT NULL UNIQUE,
      created_at     INTEGER NOT NULL
    );

    -- A pairing request awaiting human confirmation. Only the code's hash is
    -- stored; the code itself is shown once through the authenticated UI and
    -- never enters a transcript or a model path. Bound to the exact peer,
    -- publication and direction, so two simultaneous opposite-direction
    -- requests cannot confirm one another.
    CREATE TABLE IF NOT EXISTS a2a_pairing_requests (
      request_id      TEXT PRIMARY KEY,
      direction       TEXT NOT NULL CHECK (direction IN ('import', 'export')),
      grantee_peer_id TEXT NOT NULL,
      publication_id  TEXT NOT NULL,
      code_hash       TEXT NOT NULL,
      attempts        INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      created_at      INTEGER NOT NULL,
      expires_at      INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_a2a_pairing_requests_expiry
      ON a2a_pairing_requests(expires_at);

    -- Signature nonces already spent. The freshness window alone leaves a
    -- replay hole as wide as the window, and an in-memory set reopens it on
    -- every restart, so this is a table rather than a cache.
    CREATE TABLE IF NOT EXISTS a2a_seen_nonces (
      key_id     TEXT NOT NULL,
      nonce      TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      PRIMARY KEY (key_id, nonce)
    );

    CREATE INDEX IF NOT EXISTS idx_a2a_seen_nonces_expiry
      ON a2a_seen_nonces(expires_at);

    -- A2A conversations. One durable association between a local chat, the A2A
    -- context the peer knows it by, and the grant that authorises the pair. Player One
    -- carries this itself and never asks the peer whether a context is still
    -- live: a peer restarted at the same URL loses every task, and continuing by
    -- contextId SUCCEEDS there on a new and empty task, so a peer's agreement is
    -- not evidence of continuity.
    --
    -- context_key is "<grant_id>:<peer_context_id>" and never the bare context
    -- id. Two reciprocal grants that deliberately choose the same context id
    -- cannot collide, by the shape of the key rather than by anyone's care.
    --
    -- role is OUR role in this conversation: client when we imported the agent
    -- and call the peer, server when we published it and the peer calls us. It
    -- is the same question for every task in the context, so it is answered
    -- once, here, and a2a_tasks does not restate it.
    --
    -- return_route_json is the complete local destination frozen when the
    -- conversation was created: channel, account, peer/thread, session and
    -- project. Later output reads it rather than an agent's mutable last-used
    -- channel, which is how a rebound channel stops silently redirecting work
    -- that is already under way.
    --
    -- peer_context_id HOLDS TWO DIFFERENT THINGS AND THE GRANT SAYS WHICH.
    -- Under a paired grant it is the peer's own context id in the clear, which
    -- is correct: the peer chose it, sends it on every request, and it is a
    -- name rather than a secret. Under an OPEN grant (grantee_peer_id is the
    -- reserved literal for a public link) it is the SHA-256 hex of an id this
    -- instance minted, because there the id IS the capability -- one grant is
    -- shared by every visitor of that link, so the id is the only thing telling
    -- two strangers apart, and a backup or a support dump holding it in the
    -- clear would be a hijack kit for every live conversation. The plaintext is
    -- never stored: it exists in the request being served and its answer. See
    -- a2a/open/visitor-ids.ts. The two forms never meet, because every lookup
    -- carries the grant, and a 64-character hex digest is a keyable segment by
    -- the existing grammar, so no migration and no second column.
    CREATE TABLE IF NOT EXISTS a2a_contexts (
      context_key       TEXT PRIMARY KEY,
      grant_id          TEXT NOT NULL,
      role              TEXT NOT NULL CHECK (role IN ('client', 'server')),
      peer_context_id   TEXT NOT NULL,
      local_session_key TEXT NOT NULL,
      local_agent_id    TEXT NOT NULL,
      local_project_id  TEXT,
      -- chain_id / chain_hop: how far this exchange has gone, so the next hop
      -- out can be refused at the same bound a local exchange stops at. NULL is
      -- a chain nobody has started, which is what a first contact and a human
      -- breaking the chain both look like.
      chain_id          TEXT,
      chain_hop         INTEGER,
      -- Server role only: where the importer asked to be poked when a reply is
      -- ready after its stream has ended. See ensureA2aContextReplyPokeColumn.
      reply_poke_url    TEXT,
      -- A late send's marks, one role's each, bounded by late_mark_at. See
      -- ensureA2aLateSendColumns.
      carried_up_to      TEXT,
      received_reply_ids TEXT,
      pull_owed_at       INTEGER,
      late_mark_at       INTEGER,
      return_route_json TEXT NOT NULL CHECK (json_valid(return_route_json)),
      state             TEXT NOT NULL CHECK (state IN ('active', 'revoked', 'deleted')),
      created_at        INTEGER NOT NULL,
      updated_at        INTEGER NOT NULL,
      UNIQUE (grant_id, peer_context_id)
    );

    CREATE INDEX IF NOT EXISTS idx_a2a_contexts_session
      ON a2a_contexts(local_session_key);
    CREATE INDEX IF NOT EXISTS idx_a2a_contexts_grant
      ON a2a_contexts(grant_id, state);

    -- Many tasks per conversation. A task is one unit of remote work; creating
    -- or completing one, closing a stream, reconnecting or restarting either
    -- instance changes nothing about the conversation it belongs to.
    --
    -- state is the last PUBLIC A2A task state we observed. cancel_requested_at
    -- is a separate column because a requested cancellation is not a terminal
    -- success: the two facts disagree for as long as a peer takes to answer,
    -- and one column could only record whichever was written last.
    --
    -- last_seq is the ordering high-water mark a resubscribe dedups against.
    -- local_job_id is UNUSED and always NULL. It was reserved for a jobs bridge
    -- that was cut (a remote agent is consulted by a teammate call instead).
    -- The column stays because dropping it is a one-way migration for no gain.
    --
    -- peer_task_id holds the same two things peer_context_id does, for the same
    -- reason and by the same rule: the peer's own task id in the clear under a
    -- paired grant, and the SHA-256 hex of a server-minted id under an open
    -- one. A2A section 3.4.2 makes task ids server-generated anyway, so on the
    -- open route there is no caller spelling to keep. See
    -- a2a/open/visitor-ids.ts.
    CREATE TABLE IF NOT EXISTS a2a_tasks (
      task_key            TEXT PRIMARY KEY,
      context_key         TEXT NOT NULL,
      grant_id            TEXT NOT NULL,
      peer_task_id        TEXT NOT NULL,
      state               TEXT NOT NULL,
      cancel_requested_at INTEGER,
      last_seq            INTEGER,
      local_job_id        TEXT,
      created_at          INTEGER NOT NULL,
      updated_at          INTEGER NOT NULL,
      UNIQUE (grant_id, peer_task_id)
    );

    CREATE INDEX IF NOT EXISTS idx_a2a_tasks_context
      ON a2a_tasks(context_key, updated_at);

    -- Standalone inter-instance sets and their durable per-entry outcomes.
    CREATE TABLE IF NOT EXISTS instance_transfer_sets (
      set_id TEXT PRIMARY KEY,
      direction TEXT NOT NULL,
      peer_id TEXT NOT NULL,
      purpose_kind TEXT NOT NULL,
      purpose_ref TEXT NOT NULL,
      state TEXT NOT NULL,
      manifest_sha256 TEXT NOT NULL,
      file_count INTEGER NOT NULL,
      total_bytes INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL DEFAULT 0,
      receipt_state TEXT NOT NULL DEFAULT 'none',
      manifest TEXT,
      ref TEXT,
      revision INTEGER NOT NULL DEFAULT 0,
      data TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_instance_transfer_pending
      ON instance_transfer_sets(direction, state, next_attempt_at);
    -- Old rows get a conservative retention epoch at their first upgraded boot.
    UPDATE instance_transfer_sets SET data=json_set(data, '$.updatedAt', CAST(unixepoch('subsec') * 1000 AS INTEGER))
      WHERE json_type(data, '$.updatedAt') IS NULL;
    CREATE INDEX IF NOT EXISTS idx_instance_transfer_updated
      ON instance_transfer_sets(json_extract(data, '$.updatedAt') DESC, set_id DESC);
    CREATE INDEX IF NOT EXISTS idx_instance_transfer_peer
      ON instance_transfer_sets(peer_id, json_extract(data, '$.updatedAt') DESC, set_id DESC);
    CREATE INDEX IF NOT EXISTS idx_instance_transfer_purpose
      ON instance_transfer_sets(purpose_kind, purpose_ref, json_extract(data, '$.updatedAt') DESC, set_id DESC);
    CREATE INDEX IF NOT EXISTS idx_instance_transfer_direction
      ON instance_transfer_sets(direction, json_extract(data, '$.updatedAt') DESC, set_id DESC);
    CREATE INDEX IF NOT EXISTS idx_instance_transfer_receipt_due
      ON instance_transfer_sets(direction, receipt_state, json_extract(data, '$.receiptNextAt'));
    CREATE INDEX IF NOT EXISTS idx_instance_transfer_expiry
      ON instance_transfer_sets(state, json_extract(data, '$.expiresAt'));
    CREATE TABLE IF NOT EXISTS instance_transfer_files (
      set_id TEXT NOT NULL REFERENCES instance_transfer_sets(set_id) ON DELETE CASCADE,
      file_index INTEGER NOT NULL,
      relative_path TEXT NOT NULL,
      length INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      state TEXT NOT NULL,
      bytes_done INTEGER NOT NULL DEFAULT 0,
      failure_token TEXT,
      data TEXT NOT NULL,
      PRIMARY KEY(set_id, file_index)
    );

    -- One file crossing between two instances, from the offer to the outcome.
    --
    -- THE ROW IS THE TRANSFER. Everything that used to live in the call that
    -- started one is here: what was offered, where it is meant to land, how far
    -- it got, why it stopped, and whether the other side has confirmed it. A
    -- restart used to lose all of that, so neither chat could be told the truth
    -- afterwards and a boot had nothing to resume.
    --
    -- transfer_key is <grant_id>:<content_grant_id>:<sha256>, the same three
    -- facts the partial file is named after, and for the same reasons: the
    -- digest is what makes a resume unable to continue into a version its bytes
    -- do not belong to, and the CONNECTION is the fact this instance owns --
    -- the share id is a string the PEER chose and nothing makes it unique
    -- across connections. The receipt is idempotent on the last two, which is
    -- the ruling's pair, and the connection only ever narrows that.
    --
    -- direction says whose half this row is. 'inbound' is a file this instance
    -- is fetching; 'outbound' is one it offered and is waiting to hear about.
    -- Both sides keep a row because both chats are told, and the outbound half
    -- is where a receipt lands and is deduplicated.
    --
    -- state is the transfer's own lifecycle and is deliberately NOT the notice
    -- vocabulary: 'offered', 'downloading', 'received', 'failed'. Whether a
    -- chat should hear "recovered" is a fact about what it was told LAST
    -- (notified_state), not about the file, and collapsing the two would make a
    -- retried transfer unable to say it had recovered.
    --
    -- attempts and next_attempt_at are the retry bound. Nothing in chunk B
    -- retried at all, so a retryable refusal had no ceiling and no backoff
    -- anywhere; a sweep that asked again without either is a loop against a
    -- peer that has already said no.
    CREATE TABLE IF NOT EXISTS a2a_file_transfers (
      transfer_key         TEXT PRIMARY KEY,
      grant_id             TEXT NOT NULL,
      context_key          TEXT NOT NULL,
      local_session_key    TEXT NOT NULL,
      direction            TEXT NOT NULL,
      content_grant_id     TEXT NOT NULL,
      sha256               TEXT NOT NULL,
      length_bytes         INTEGER NOT NULL,
      file_name            TEXT,
      media_type           TEXT,
      uri                  TEXT,
      state                TEXT NOT NULL,
      failure_reason       TEXT,
      attempts             INTEGER NOT NULL DEFAULT 0,
      next_attempt_at      INTEGER,
      -- Where a verified file lands, under whose authority. Null on the
      -- outbound half, which publishes nothing here.
      destination_workspace_id TEXT,
      destination_directory    TEXT,
      local_actor_agent_id     TEXT,
      published_path       TEXT,
      -- The key this transfer's delivery notices are a SEQUENCE under, so a
      -- boot sweep continues the same sequence instead of opening a second
      -- conversation about one file.
      notice_key           TEXT NOT NULL,
      -- The last state a chat was told about, which is what makes 'recovered'
      -- expressible: a transfer that reaches 'received' having already said
      -- 'failed' has recovered, and one that never said anything has not.
      notified_state       TEXT,
      -- Set once, when a receipt for this exact (share, digest) has been sent
      -- (inbound) or acted on (outbound). The ruling's idempotency, durable.
      receipt_at           INTEGER,
      created_at           INTEGER NOT NULL,
      updated_at           INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_a2a_file_transfers_context
      ON a2a_file_transfers(context_key, updated_at);

    CREATE INDEX IF NOT EXISTS idx_a2a_file_transfers_state
      ON a2a_file_transfers(direction, state, next_attempt_at);

    -- One local actor's decision to hand one peer ONE version of ONE file.
    --
    -- NOT an authority. grant_id is, and it is the only one on the row: the
    -- peer and the publication are read from the connection grant, so revoking
    -- that grant stops every share under it without anything walking this
    -- table. A URL or a content hash authorizes nothing (docs/files.md); every
    -- request proves the signed profile and the connection grant first.
    --
    -- The content columns PIN the bytes as they were at share time: the whole
    -- file's sha256, its length, and a fixed-size chunk manifest the sender
    -- verifies against before it puts any byte on the wire. source_mtime /
    -- source_device / source_inode are the cheap identity check that refuses a
    -- substituted file before a read; the manifest is the one that cannot be
    -- fooled. Changed or missing content FAILS -- there is no silent
    -- substitution of a newer file, and this is content pinning rather than a
    -- promise to retain an old snapshot.
    --
    -- owned_temp_path is the reaper's whole branch: a runtime-owned temporary
    -- copy may be deleted when the grant expires, and a NULL means the source
    -- is the user's own file and is never touched.
    CREATE TABLE IF NOT EXISTS a2a_content_grants (
      content_grant_id    TEXT PRIMARY KEY,
      grant_id            TEXT NOT NULL,
      context_key         TEXT,
      local_actor_agent_id TEXT NOT NULL,
      source_kind         TEXT NOT NULL,
      source_workspace_id TEXT NOT NULL,
      source_path         TEXT NOT NULL,
      file_name           TEXT NOT NULL,
      media_type          TEXT NOT NULL,
      content_sha256      TEXT NOT NULL,
      size_bytes          INTEGER NOT NULL CHECK (size_bytes >= 0),
      chunk_bytes         INTEGER NOT NULL CHECK (chunk_bytes > 0),
      chunk_hashes        TEXT NOT NULL,
      chunk_count         INTEGER NOT NULL CHECK (chunk_count >= 0),
      source_mtime        INTEGER NOT NULL,
      source_device       INTEGER,
      source_inode        INTEGER,
      owned_temp_path     TEXT,
      state               TEXT NOT NULL CHECK (state IN ('active', 'revoked')),
      expires_at          INTEGER NOT NULL,
      revoked_at          INTEGER,
      created_at          INTEGER NOT NULL,
      updated_at          INTEGER NOT NULL
    );

    -- Revoking a connection grant ends every share under it, in one statement.
    CREATE INDEX IF NOT EXISTS idx_a2a_content_grants_grant
      ON a2a_content_grants(grant_id, state);
    -- The reaper's sweep, and nothing else reads by expiry.
    CREATE INDEX IF NOT EXISTS idx_a2a_content_grants_expiry
      ON a2a_content_grants(expires_at);
  `);

  const transferColumns = db.prepare("PRAGMA table_info(instance_transfer_sets)").all() as Array<{ name: string }>;
  if (!transferColumns.some((column) => column.name === "manifest")) {
    db.exec("ALTER TABLE instance_transfer_sets ADD COLUMN manifest TEXT");
  }
  db.exec(`UPDATE instance_transfer_sets SET manifest=json_extract(data, '$.manifest'), data=json_remove(data, '$.manifest')
    WHERE json_type(data, '$.manifest') IS NOT NULL`);
  // Follow-up 13: a consumer's reference, looked up among one peer's sets for one purpose.
  if (!transferColumns.some((column) => column.name === "ref")) {
    db.exec("ALTER TABLE instance_transfer_sets ADD COLUMN ref TEXT");
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_instance_transfer_ref
    ON instance_transfer_sets(peer_id, purpose_kind, purpose_ref, ref) WHERE ref IS NOT NULL`);
  ensureApiKeyStorePreviewColumn(db);
  ensureApiKeyContactColumn(db);
  ensureApiKeyPoolAndModelsColumns(db);
  ensureA2aPairingRequesterColumns(db);
  ensureA2aPairingCodeSaltColumn(db);
  ensureA2aPublicationProjectColumn(db);
  ensureA2aPairingSasColumns(db);
  ensureA2aPairingProofColumns(db);
  ensureA2aPairingClaimedColumns(db);
  ensureA2aContextChainColumns(db);
  ensureA2aContextReplyPokeColumn(db);
  ensureA2aLateSendColumns(db);
  ensureA2aGrantReturnOriginColumn(db);
  ensureA2aShareProfileColumns(db);
  ensureShareTables(db);
  ensureShareKindTables(db);
  ensureShareReadonlyTable(db);
  ensureA2aTaskDeliveryColumns(db);
  ensureProjectAvatarColumns(db);
  ensureProjectPinnedColumn(db);
  ensureProjectDefaultWorkspaceColumn(db);
  ensureProjectPoolColumns(db);
  ensureProjectLinkAccessColumn(db);
  ensureProjectParentsSchema(db);
  ensureAgentProfilesSchema(db);
  ensureAgentHarnessSchema(db);
  ensureAgentMcpServersSchema(db);
  ensureTeamsSchema(db);
  ensureLocksSchema(db);
  ensureMachinesSchema(db);
  ensureSeatKeysSchema(db);
  ensureMemoryAccountsSchema(db);
  ensureMemoryCopiesSchema(db);
  ensureSkillNoteWritersSchema(db);
  ensureArcDivisionsSchema(db);
  ensureChatHistoryColumns(db);
  ensureSessionReportRepairColumns(db);
  ensureCompactionReportColumns(db);
  ensureSessionIndexMetadataColumns(db);
  const { alreadyPresent: hadLastReplyColumns } = ensureSessionLastReplyColumns(db);
  ensureSessionPictureColumns(db);
  ensureSessionOperatorLastSchema(db);
  ensureComposerQueueSchema(db);
  rebuildChatFolderAssignments(db);
  ensureFoldSourceIdentityColumns(db);
  ensureFoldSourceAvailabilityColumns(db);
  ensureEngramTargetBindingColumns(db);
  ensureEngramFailureColumns(db);
  ensureEngramRunHistory(db);
  ensureEngramCleanupCadence(db);
  ensureEngramBaselineMaintenanceColumns(db);
  reconcileFoldSourceIdentities(db);
  // After the Fold source identity columns and the knowledge settings' search
  // mode, both of which it reads.
  ensureMemorySpacesSchema(db);

  db.exec("BEGIN IMMEDIATE");
  try {
    // Global access is only meaningful for shared Memory Spaces and
    // non-agent Workspaces. Drop stale rows written by the short-lived generic
    // implementation; the resource-owning service enforces the finer subtype.
    db.exec("DELETE FROM global_links WHERE entity_type NOT IN ('workspace', 'memory');");
    repairSingleProjectLinks(db);
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_project_links_single_project
        ON project_links(entity_type, entity_id)
        WHERE entity_type IN ('job', 'scheduled_task');
    `);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  const now = new Date().toISOString();
  const previousSchemaVersion = readStoredPlayerOneDbSchemaVersion(db) ?? 0;
  db.prepare(
    `INSERT OR IGNORE INTO projects (id, name, description, created_at, updated_at)
     VALUES (?, ?, NULL, ?, ?)`,
  ).run(DEFAULT_PROJECT_ID, DEFAULT_PROJECT_NAME, now, now);
  db.prepare(
    `UPDATE session_projects
        SET project_id = ?, updated_at = ?
      WHERE lower(trim(session_key)) LIKE ? AND project_id <> ?`,
  ).run(DEFAULT_PROJECT_ID, now, `agent:${ENGRAM_AGENT_ID}:%`, DEFAULT_PROJECT_ID);
  db.prepare("UPDATE projects SET name = ?, updated_at = ? WHERE id = ? AND name <> ?").run(
    DEFAULT_PROJECT_NAME,
    now,
    DEFAULT_PROJECT_ID,
    DEFAULT_PROJECT_NAME,
  );
  db.prepare(
    `INSERT OR IGNORE INTO project_links
       (project_id, entity_type, entity_id, created_at, access)
     VALUES (?, 'agent', ?, ?, 'use')`,
  ).run(DEFAULT_PROJECT_ID, DEFAULT_AGENT_ID, now);
  if (!Number.isFinite(previousSchemaVersion) || previousSchemaVersion < 13) {
    const seedAgent = db.prepare(
      `INSERT OR IGNORE INTO project_links
         (project_id, entity_type, entity_id, created_at, access)
       SELECT id, 'agent', ?, ?, 'use' FROM projects`,
    );
    for (const agentId of DEFAULT_PROJECT_AGENT_IDS) {
      seedAgent.run(agentId, now);
    }
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    const lockedSchemaVersion = readStoredPlayerOneDbSchemaVersion(db) ?? 0;
    if (previousSchemaVersion === 0) {
      // Brand-new install: mark existing update notices done so only upgraded installs see them.
      for (const key of [
        RELEASE_UPDATE_NOTICE_META_KEY,
        RIBBON_UPDATE_NOTICE_META_KEY,
        RELEASE_421_UPDATE_NOTICE_META_KEY,
        RELEASE_426_UPDATE_NOTICE_META_KEY,
      ]) {
        db.prepare("INSERT OR IGNORE INTO player_one_meta (key, value) VALUES (?, ?)").run(key, now);
      }
    }
    if (previousSchemaVersion > 0 && previousSchemaVersion <= MACHINES_USER_RULE_SCHEMA_VERSION) {
      // Leaving a schema whose child chats predate the operator-cover mark: when
      // that happened dates them, before any chat can start on this build.
      db.prepare("INSERT OR IGNORE INTO player_one_meta (key, value) VALUES (?, ?)").run(
        INHERITED_POOL_MARK_SINCE_META_KEY,
        now,
      );
    }
    if (
      hadLastReplyColumns &&
      Number.isFinite(lockedSchemaVersion) &&
      lockedSchemaVersion > 0 &&
      lockedSchemaVersion < SESSION_LIST_ROW_SCHEMA_VERSION
    ) {
      // An older build ran on this database after it already carried the
      // last-reply columns: replies, deletes, and redactions made there never
      // updated `lastReply`. Empty the stale values and drop the fill markers
      // atomically with stamping `schema_version`, so the fill runs again and a
      // broken-off start either rolls back cleanly or resumes without old words.
      db.exec(
        `UPDATE session_index
            SET lastReply = NULL, lastReplyAt = NULL
          WHERE lastReply IS NOT NULL OR lastReplyAt IS NOT NULL`,
      );
      db.prepare("DELETE FROM player_one_meta WHERE key IN (?, ?)").run(
        LAST_REPLY_FILL_DONE_META_KEY,
        LAST_REPLY_FILL_CURSOR_META_KEY,
      );
    }
    db.prepare(
      `INSERT INTO player_one_meta (key, value) VALUES ('schema_version', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(String(PLAYER_ONE_DB_SCHEMA_VERSION));
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
