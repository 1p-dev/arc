import { createHmac, randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { normalizeLegacyVaultPrincipalId } from "../canon/legacy-names.js";
import { resolveStateDir } from "../config/paths.js";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { copyStoreBeforeMigration, readSettingsSchema } from "../player-one-db/store-pre-migration-copy.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  decryptVaultRecord,
  encryptVaultRecord,
  rewrapVaultRecordKey,
  type EncryptedVaultRecord,
  type VaultRecordContext,
} from "./crypto.js";
import { parseFlowWebhookPrincipalId } from "./flow-webhook-principal.js";
import type { VaultKeyProvider } from "./key-provider.js";
import { isPlatformManagedVaultItem } from "./managed-items.js";
import { vaultItemExposureOf } from "./provenance.js";
import { isVaultCapabilityId, isVaultReadAudit } from "./types.js";
import type {
  VaultAccessEvent,
  VaultAccessEventType,
  VaultAccessMode,
  VaultAccessRequest,
  VaultAccessRequestStatus,
  VaultAction,
  VaultActorRef,
  VaultAuditRecord,
  VaultAuthorizationContext,
  VaultCapabilityGrant,
  VaultCapabilityId,
  VaultCapabilityRequest,
  VaultGrant,
  VaultItemMetadata,
  VaultPrincipalType,
  VaultStoredItem,
  VaultStoreStatus,
  VaultUseBinding,
  VaultUseBindingRevokedReason,
  VaultUseLimits,
  VaultUsePolicy,
  VaultUseRequest,
  VaultUseRequestStatus,
} from "./types.js";
import {
  normalizeVaultUseLimits,
  normalizeVaultUsePolicy,
  normalizeVaultUseTimeouts,
  resolveVaultUseBindingExpiry,
} from "./use-policy.js";

const SCHEMA_VERSION = 8;
const readVaultSchema = readSettingsSchema("vault_metadata", "value");
const FINGERPRINT_KEY_NAME = "fingerprint-key";
const MAX_METADATA_BYTES = 64 * 1024;
export const MAX_VAULT_MATERIAL_BYTES = 1024 * 1024;
const VAULT_WAL_SIZE_LIMIT_BYTES = 8 * 1024 * 1024;

const log = createSubsystemLogger("vault");

/**
 * Whether a use binding's own lifetime is enforced from its recorded timeouts.
 *
 * Only `command` bindings are. They are minted per exec invocation
 * (`vault/exec-use.ts:287` calls `requestUse` once per `vault:{id}` ref in the
 * command), settle with the process, and their ids never reach the model, so
 * nothing holds one and letting them age out costs no working caller. This is
 * the class the shakedown found still active twelve days on.
 *
 * Every other shape is held across time by something that would break:
 *  - `http`/`structured` is the only shape a compiled Flowdown artefact can pin.
 *    A build seals `{name, bindingId, consumer, purpose}` into `manifest.json`
 *    or `FLOWDOWN_VAULT_BINDINGS_JSON`, and `resolveFlowVaultBindingDefinition`
 *    (flowdown/runtime/artifact-runner.ts:555) hands that id straight to
 *    `openUseSession` with no re-mint branch.
 *  - `http`/`proxy` is persisted in configuration by the ACP harnesses: the
 *    acpx extension's config module keeps approved binding ids per harness
 *    under `vaultBindings`, and its runtime resolves one for every ACP session,
 *    indefinitely, from a single operator setup.
 *
 * (Those two are named by extension and symbol rather than by file path on
 * purpose: `channel-import-guardrails` greps core sources for a quoted
 * extension-private source path, and it reads prose as well as imports.)
 *
 * So the exemption is not a soft edge on a security control, it is the census:
 * expiry stays "a bounded recovery path" (`docs/technical/subsystems/vault.md`)
 * for the shape that is re-minted automatically, and the shapes a caller pins
 * are reported instead of revoked. `flowdown/credential-identity.ts:148`
 * documents the sealed form as the supported long-tail-service credential.
 */
function isExpiringUseBindingPolicy(policy: VaultUsePolicy): boolean {
  return policy.protocol === "command";
}

/**
 * The row's policy class, as `protocol` or `protocol/transport` -- the label the
 * kept-binding notice carries so an operator can tell a flow-pinned binding
 * (`http/structured`) from a harness-pinned one (`http/proxy`) without opening
 * the row.
 */
function useBindingPolicyClass(row: UseBindingRow): string {
  try {
    const policy = JSON.parse(row.policy_json) as { protocol?: unknown; transport?: unknown };
    const protocol = typeof policy.protocol === "string" ? policy.protocol : "unknown";
    return typeof policy.transport === "string" ? `${protocol}/${policy.transport}` : protocol;
  } catch {
    return "unreadable";
  }
}

/**
 * Bindings already reported as past their recorded timeouts, so the notice is
 * one line per binding per boot rather than one per read.
 *
 * On the global singleton, not the module: this file is inside the
 * `player-one/plugin-sdk/vault` graph, the plugin loader evaluates that graph a
 * second time, and a module-scoped Set would let each graph report the same
 * binding once.
 */
const KEPT_BINDING_NOTICES = Symbol.for("player-one.vault.keptUseBindingTimeoutNotices");

function noteKeptUseBindingPastTimeout(
  bindingId: string,
  policyClass: string,
  reason: VaultUseBindingRevokedReason,
): void {
  const seen = resolveGlobalSingleton(KEPT_BINDING_NOTICES, () => new Set<string>());
  if (seen.has(bindingId)) {
    return;
  }
  seen.add(bindingId);
  log.info(
    `sealed binding ${bindingId} (${policyClass}) past its recorded ` +
      `${reason === "expired_idle" ? "idle" : "absolute"} timeout; kept by design because a compiled flow ` +
      "or a stored harness configuration may pin it",
  );
}

/** Test-only: the notice set is process-wide, so a suite that varies it must clear it. */
export function clearKeptUseBindingNoticesForTests(): void {
  resolveGlobalSingleton(KEPT_BINDING_NOTICES, () => new Set<string>()).clear();
}

/** One item as a backup restores it: `VaultStore.importItem`'s input. */
export interface VaultItemImport {
  /** The source item's id, kept. */
  id: string;
  /** Owning project, if any. */
  projectId?: string;
  /** Who may change sharing. */
  accessMode: VaultAccessMode;
  /** Who created it at the source. */
  creator: VaultActorRef;
  /** Usable or disabled, as at the source. */
  status: "active" | "disabled";
  /** Searchable, non-secret metadata. */
  metadata: VaultItemMetadata;
  /** Current material; the store copies it and zeroes its copy. */
  material: Uint8Array;
  /** Expiry in epoch milliseconds, if any. */
  expiresAt?: number;
  /** Grants to recreate, same principals and projects. */
  grants: Array<{
    principalType: VaultPrincipalType;
    principalId?: string;
    projectId?: string;
    effect: "allow" | "deny";
    actions: VaultAction[];
    expiresAt?: number;
  }>;
  /** Who the grants are recorded as created by; the backup's operator actor by default. */
  importedBy?: VaultActorRef;
}

/** What `importItem` did: restored, left alone because the id is taken, or refused as platform-managed. */
export type VaultItemImportResult =
  | { status: "imported"; item: VaultStoredItem }
  | { status: "exists" }
  | { status: "managed" };

type VaultStoreOptions = {
  dbPath?: string;
  keyProvider?: VaultKeyProvider;
  now?: () => number;
};

type ItemRow = {
  id: string;
  project_id: string | null;
  access_mode: string;
  creator_type: string;
  creator_id: string;
  creator_project_id: string;
  status: string;
  current_version: number;
  policy_epoch: number;
  created_at: number;
  updated_at: number;
  expires_at: number | null;
};

type GrantRow = {
  id: string;
  item_id: string;
  principal_type: string;
  principal_id: string;
  project_id: string;
  effect: string;
  actions_json: string;
  created_by_type: string;
  created_by_id: string;
  created_by_project_id: string;
  created_at: number;
  expires_at: number | null;
};

type AccessRequestRow = {
  id: string;
  item_id: string;
  requester_type: string;
  requester_id: string;
  requester_project_id: string;
  target_type: string;
  target_id: string;
  target_project_id: string;
  effect: string;
  actions_json: string;
  reason: string;
  status: string;
  created_at: number;
  expires_at: number;
  decided_at: number | null;
  decided_by_type: string;
  decided_by_id: string;
  decided_by_project_id: string;
  decision_reason: string;
  grant_id: string;
  /**
   * Chat that raised the request, so a decision can resume it. Internal
   * routing only: `#accessRequestFromRow` maps the public fields explicitly
   * and deliberately never copies this one, so it cannot reach the public
   * `VaultAccessRequest`, the Vault UI, notification context or audit detail.
   * Empty for an operator or integration request with no originating chat.
   */
  session_key: string;
};

type CapabilityGrantRow = {
  id: string;
  capability_id: string;
  principal_type: string;
  principal_id: string;
  project_id: string;
  effect: string;
  created_by_type: string;
  created_by_id: string;
  created_by_project_id: string;
  created_at: number;
  expires_at: number | null;
};

type CapabilityRequestRow = {
  id: string;
  capability_id: string;
  requester_type: string;
  requester_id: string;
  requester_project_id: string;
  target_type: string;
  target_id: string;
  target_project_id: string;
  effect: string;
  reason: string;
  status: string;
  /** Chat that raised the request, so a decision can resume it. Never public. */
  session_key: string;
  created_at: number;
  expires_at: number;
  decided_at: number | null;
  decided_by_type: string;
  decided_by_id: string;
  decided_by_project_id: string;
  decision_reason: string;
  grant_id: string;
};

type AccessEventRow = {
  id: string;
  item_id: string;
  event_type: string;
  actor_type: string;
  actor_id: string;
  actor_project_id: string;
  target_type: string;
  target_id: string;
  target_project_id: string;
  effect: string;
  actions_json: string;
  request_id: string;
  grant_id: string;
  timestamp: number;
  detail: string;
};

type VersionRow = {
  item_id: string;
  version: number;
  payload_algorithm: string;
  nonce: Uint8Array;
  authentication_tag: Uint8Array;
  ciphertext: Uint8Array;
  key_provider: string;
  key_id: string;
  key_algorithm: string;
  wrapped_key: Uint8Array;
  fingerprint: string;
};

type SystemSecretRow = Omit<VersionRow, "item_id" | "fingerprint"> & { name: string };

type UseBindingRow = {
  id: string;
  item_id: string;
  created_item_version: number;
  policy_epoch: number;
  revision: number;
  project_id: string;
  principal_type: string;
  principal_id: string;
  consumer: string;
  purpose: string;
  policy_json: string;
  limits_json: string;
  idle_timeout_ms: number;
  absolute_timeout_ms: number;
  created_at: number;
  expires_at: number | null;
  last_used_at: number | null;
  revoked_at: number | null;
  revoked_reason: string | null;
};

type UseRequestRow = {
  id: string;
  item_id: string;
  project_id: string;
  principal_type: string;
  principal_id: string;
  agent_id: string;
  consumer: string;
  purpose: string;
  policy_json: string;
  limits_json: string;
  idle_timeout_ms: number;
  absolute_timeout_ms: number;
  status: string;
  created_at: number;
  expires_at: number;
  decided_at: number | null;
  decided_by: string;
  decision_reason: string;
  binding_id: string;
};

type SerializedItem = {
  metadata: VaultItemMetadata;
  material: string;
};

/** Where the read-audit trim's next batch starts: after this row of the timestamp order. */
export type VaultAuditTrimCursor = { readonly timestamp: number; readonly rowid: number };

/** A vault file's size: logical (pages), free pages, pages in use, and the database and WAL files on disk. */
export type VaultFileSize = { fileBytes: number; freeBytes: number; liveBytes: number; diskBytes?: number };

export type VaultAutoVacuumConversion =
  | { status: "converted"; durationMs: number; before: VaultFileSize; after: VaultFileSize }
  | {
      status: "skipped";
      reason: "already_incremental" | "auto_vacuum_full" | "too_little_free" | "too_much_live";
      before: VaultFileSize;
    };

export class VaultLockedError extends Error {
  constructor(message = "Vault is locked") {
    super(message);
    this.name = "VaultLockedError";
  }
}

export class VaultIntegrityError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "VaultIntegrityError";
  }
}

function defaultDbPath(): string {
  if (process.env.VITEST || process.env.PLAYER_ONE_TEST_FAST === "1") {
    return ":memory:";
  }
  return path.join(resolveStateDir(), "vault.db");
}

function hardenDatabaseFiles(file: string): void {
  if (file === ":memory:" || process.platform === "win32") {
    return;
  }
  for (const candidate of [file, `${file}-wal`, `${file}-shm`]) {
    try {
      fs.chmodSync(candidate, 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
  }
}

function migrate(db: DatabaseSync): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS vault_metadata (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS vault_items (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        access_mode TEXT NOT NULL DEFAULT 'owner-managed',
        creator_type TEXT NOT NULL DEFAULT 'agent',
        creator_id TEXT NOT NULL DEFAULT 'main',
        creator_project_id TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        current_version INTEGER NOT NULL,
        policy_epoch INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS vault_versions (
        item_id TEXT NOT NULL REFERENCES vault_items(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        payload_algorithm TEXT NOT NULL,
        nonce BLOB NOT NULL,
        authentication_tag BLOB NOT NULL,
        ciphertext BLOB NOT NULL,
        key_provider TEXT NOT NULL,
        key_id TEXT NOT NULL,
        key_algorithm TEXT NOT NULL,
        wrapped_key BLOB NOT NULL,
        fingerprint TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (item_id, version)
      );
      CREATE TABLE IF NOT EXISTS vault_system_secrets (
        name TEXT PRIMARY KEY,
        version INTEGER NOT NULL,
        payload_algorithm TEXT NOT NULL,
        nonce BLOB NOT NULL,
        authentication_tag BLOB NOT NULL,
        ciphertext BLOB NOT NULL,
        key_provider TEXT NOT NULL,
        key_id TEXT NOT NULL,
        key_algorithm TEXT NOT NULL,
        wrapped_key BLOB NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS vault_grants (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL REFERENCES vault_items(id) ON DELETE CASCADE,
        principal_type TEXT NOT NULL,
        principal_id TEXT NOT NULL,
        project_id TEXT NOT NULL DEFAULT '',
        effect TEXT NOT NULL DEFAULT 'allow',
        actions_json TEXT NOT NULL,
        created_by_type TEXT NOT NULL DEFAULT 'agent',
        created_by_id TEXT NOT NULL DEFAULT 'main',
        created_by_project_id TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        expires_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS vault_audit (
        id TEXT PRIMARY KEY,
        timestamp INTEGER NOT NULL,
        item_id TEXT,
        action TEXT NOT NULL,
        principal_type TEXT NOT NULL,
        principal_id TEXT NOT NULL,
        consumer TEXT NOT NULL,
        outcome TEXT NOT NULL,
        detail_code TEXT
      );
      CREATE TABLE IF NOT EXISTS vault_use_bindings (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL REFERENCES vault_items(id) ON DELETE CASCADE,
        created_item_version INTEGER NOT NULL,
        policy_epoch INTEGER NOT NULL DEFAULT 1,
        revision INTEGER NOT NULL DEFAULT 1,
        project_id TEXT NOT NULL,
        principal_type TEXT NOT NULL,
        principal_id TEXT NOT NULL,
        consumer TEXT NOT NULL,
        purpose TEXT NOT NULL,
        policy_json TEXT NOT NULL,
        limits_json TEXT NOT NULL DEFAULT '{"maxConcurrentRequests":1}',
        idle_timeout_ms INTEGER NOT NULL DEFAULT 300000,
        absolute_timeout_ms INTEGER NOT NULL DEFAULT 900000,
        created_at INTEGER NOT NULL,
        expires_at INTEGER,
        last_used_at INTEGER,
        revoked_at INTEGER,
        revoked_reason TEXT
      );
      CREATE TABLE IF NOT EXISTS vault_use_requests (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL REFERENCES vault_items(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL,
        principal_type TEXT NOT NULL,
        principal_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        consumer TEXT NOT NULL,
        purpose TEXT NOT NULL,
        policy_json TEXT NOT NULL,
        limits_json TEXT NOT NULL,
        idle_timeout_ms INTEGER NOT NULL,
        absolute_timeout_ms INTEGER NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        decided_at INTEGER,
        decided_by TEXT NOT NULL DEFAULT '',
        decision_reason TEXT NOT NULL DEFAULT '',
        binding_id TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS vault_access_requests (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL REFERENCES vault_items(id) ON DELETE CASCADE,
        requester_type TEXT NOT NULL,
        requester_id TEXT NOT NULL,
        requester_project_id TEXT NOT NULL DEFAULT '',
        target_type TEXT NOT NULL,
        target_id TEXT NOT NULL DEFAULT '',
        target_project_id TEXT NOT NULL DEFAULT '',
        effect TEXT NOT NULL,
        actions_json TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        decided_at INTEGER,
        decided_by_type TEXT NOT NULL DEFAULT '',
        decided_by_id TEXT NOT NULL DEFAULT '',
        decided_by_project_id TEXT NOT NULL DEFAULT '',
        decision_reason TEXT NOT NULL DEFAULT '',
        grant_id TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS vault_access_events (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL REFERENCES vault_items(id) ON DELETE CASCADE,
        event_type TEXT NOT NULL,
        actor_type TEXT NOT NULL,
        actor_id TEXT NOT NULL DEFAULT '',
        actor_project_id TEXT NOT NULL DEFAULT '',
        target_type TEXT NOT NULL DEFAULT '',
        target_id TEXT NOT NULL DEFAULT '',
        target_project_id TEXT NOT NULL DEFAULT '',
        effect TEXT NOT NULL DEFAULT '',
        actions_json TEXT NOT NULL DEFAULT '[]',
        request_id TEXT NOT NULL DEFAULT '',
        grant_id TEXT NOT NULL DEFAULT '',
        timestamp INTEGER NOT NULL,
        detail TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS vault_capability_grants (
        id TEXT PRIMARY KEY,
        capability_id TEXT NOT NULL,
        principal_type TEXT NOT NULL,
        principal_id TEXT NOT NULL DEFAULT '',
        project_id TEXT NOT NULL DEFAULT '',
        effect TEXT NOT NULL DEFAULT 'allow',
        created_by_type TEXT NOT NULL DEFAULT 'operator',
        created_by_id TEXT NOT NULL DEFAULT '',
        created_by_project_id TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        expires_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS vault_capability_requests (
        id TEXT PRIMARY KEY,
        capability_id TEXT NOT NULL,
        requester_type TEXT NOT NULL,
        requester_id TEXT NOT NULL DEFAULT '',
        requester_project_id TEXT NOT NULL DEFAULT '',
        target_type TEXT NOT NULL,
        target_id TEXT NOT NULL DEFAULT '',
        target_project_id TEXT NOT NULL DEFAULT '',
        effect TEXT NOT NULL DEFAULT 'allow',
        reason TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        session_key TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        decided_at INTEGER,
        decided_by_type TEXT NOT NULL DEFAULT '',
        decided_by_id TEXT NOT NULL DEFAULT '',
        decided_by_project_id TEXT NOT NULL DEFAULT '',
        decision_reason TEXT NOT NULL DEFAULT '',
        grant_id TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS vault_item_redirects (
        source_item_id TEXT PRIMARY KEY,
        target_item_id TEXT NOT NULL REFERENCES vault_items(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL,
        CHECK (source_item_id != target_item_id)
      );
      CREATE TABLE IF NOT EXISTS vault_migrations (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        owner_id TEXT,
        started_at INTEGER,
        completed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_vault_items_status ON vault_items(status);
      CREATE INDEX IF NOT EXISTS idx_vault_versions_fingerprint ON vault_versions(fingerprint);
      CREATE INDEX IF NOT EXISTS idx_vault_grants_item ON vault_grants(item_id);
      CREATE INDEX IF NOT EXISTS idx_vault_use_bindings_item
        ON vault_use_bindings(item_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_vault_use_bindings_principal
        ON vault_use_bindings(principal_type, principal_id, project_id);
      CREATE INDEX IF NOT EXISTS idx_vault_use_requests_item
        ON vault_use_requests(item_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_vault_use_requests_status
        ON vault_use_requests(status, project_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_vault_access_requests_status
        ON vault_access_requests(status, requester_project_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_vault_access_requests_grant
        ON vault_access_requests(grant_id);
      CREATE INDEX IF NOT EXISTS idx_vault_access_events_item
        ON vault_access_events(item_id, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_vault_item_redirects_target
        ON vault_item_redirects(target_item_id);
      CREATE INDEX IF NOT EXISTS idx_vault_capability_grants_capability
        ON vault_capability_grants(capability_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_vault_capability_requests_status
        ON vault_capability_requests(status, requester_project_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_vault_audit_timestamp ON vault_audit(timestamp DESC);
    `);
    const itemColumns = db.prepare("PRAGMA table_info(vault_items)").all() as Array<{
      name: string;
    }>;
    if (!itemColumns.some((column) => column.name === "project_id")) {
      db.exec("ALTER TABLE vault_items ADD COLUMN project_id TEXT");
    }
    if (!itemColumns.some((column) => column.name === "policy_epoch")) {
      db.exec("ALTER TABLE vault_items ADD COLUMN policy_epoch INTEGER NOT NULL DEFAULT 1");
    }
    if (!itemColumns.some((column) => column.name === "access_mode")) {
      db.exec("ALTER TABLE vault_items ADD COLUMN access_mode TEXT NOT NULL DEFAULT 'owner-managed'");
    }
    if (!itemColumns.some((column) => column.name === "creator_type")) {
      db.exec("ALTER TABLE vault_items ADD COLUMN creator_type TEXT NOT NULL DEFAULT 'agent'");
    }
    if (!itemColumns.some((column) => column.name === "creator_id")) {
      db.exec("ALTER TABLE vault_items ADD COLUMN creator_id TEXT NOT NULL DEFAULT 'main'");
    }
    if (!itemColumns.some((column) => column.name === "creator_project_id")) {
      db.exec("ALTER TABLE vault_items ADD COLUMN creator_project_id TEXT NOT NULL DEFAULT ''");
    }
    db.exec(`
      UPDATE vault_items
      SET creator_project_id = COALESCE(project_id, '')
      WHERE creator_type = 'agent'
        AND creator_id = 'main'
        AND creator_project_id = ''
    `);
    const grantColumns = db.prepare("PRAGMA table_info(vault_grants)").all() as Array<{
      name: string;
    }>;
    if (!grantColumns.some((column) => column.name === "project_id")) {
      db.exec("ALTER TABLE vault_grants ADD COLUMN project_id TEXT NOT NULL DEFAULT ''");
    }
    if (!grantColumns.some((column) => column.name === "effect")) {
      db.exec("ALTER TABLE vault_grants ADD COLUMN effect TEXT NOT NULL DEFAULT 'allow'");
    }
    if (!grantColumns.some((column) => column.name === "created_by_type")) {
      db.exec("ALTER TABLE vault_grants ADD COLUMN created_by_type TEXT NOT NULL DEFAULT 'agent'");
    }
    if (!grantColumns.some((column) => column.name === "created_by_id")) {
      db.exec("ALTER TABLE vault_grants ADD COLUMN created_by_id TEXT NOT NULL DEFAULT 'main'");
    }
    if (!grantColumns.some((column) => column.name === "created_by_project_id")) {
      db.exec("ALTER TABLE vault_grants ADD COLUMN created_by_project_id TEXT NOT NULL DEFAULT ''");
    }
    const bindingColumns = db.prepare("PRAGMA table_info(vault_use_bindings)").all() as Array<{
      name: string;
    }>;
    if (!bindingColumns.some((column) => column.name === "policy_epoch")) {
      db.exec("ALTER TABLE vault_use_bindings ADD COLUMN policy_epoch INTEGER NOT NULL DEFAULT 1");
    }
    if (!bindingColumns.some((column) => column.name === "revision")) {
      db.exec("ALTER TABLE vault_use_bindings ADD COLUMN revision INTEGER NOT NULL DEFAULT 1");
    }
    if (!bindingColumns.some((column) => column.name === "limits_json")) {
      db.exec(
        `ALTER TABLE vault_use_bindings ADD COLUMN limits_json TEXT NOT NULL DEFAULT '{"maxConcurrentRequests":1}'`,
      );
    }
    if (!bindingColumns.some((column) => column.name === "idle_timeout_ms")) {
      db.exec("ALTER TABLE vault_use_bindings ADD COLUMN idle_timeout_ms INTEGER NOT NULL DEFAULT 300000");
    }
    if (!bindingColumns.some((column) => column.name === "absolute_timeout_ms")) {
      db.exec("ALTER TABLE vault_use_bindings ADD COLUMN absolute_timeout_ms INTEGER NOT NULL DEFAULT 900000");
    }
    // Both stay NULL for existing rows on purpose. A NULL last_used_at reads as
    // "never used", so the idle clock runs from created_at; the effective expiry
    // of a row written before the timeouts were enforced is computed from that
    // row's own created_at on the first read (see #settleUseBindingRow).
    if (!bindingColumns.some((column) => column.name === "last_used_at")) {
      db.exec("ALTER TABLE vault_use_bindings ADD COLUMN last_used_at INTEGER");
    }
    if (!bindingColumns.some((column) => column.name === "revoked_reason")) {
      db.exec("ALTER TABLE vault_use_bindings ADD COLUMN revoked_reason TEXT");
    }
    const accessRequestColumns = db.prepare("PRAGMA table_info(vault_access_requests)").all() as Array<{
      name: string;
    }>;
    if (!accessRequestColumns.some((column) => column.name === "session_key")) {
      // Existing pending requests keep an empty key: there is no way to
      // recover which chat raised them, and inventing a target would resume
      // an unrelated conversation.
      db.exec("ALTER TABLE vault_access_requests ADD COLUMN session_key TEXT NOT NULL DEFAULT ''");
    }
    db.exec(`
      UPDATE vault_grants
      SET project_id = COALESCE(
        CASE
          WHEN principal_type = 'project' THEN NULLIF(principal_id, '')
          WHEN principal_type IN ('agent', 'main-agent')
            THEN (SELECT project_id FROM vault_items WHERE vault_items.id = vault_grants.item_id)
          ELSE NULL
        END,
        ''
      )
      WHERE project_id = '' AND principal_type IN ('project', 'agent', 'main-agent')
    `);
    const aclBackfill = db.prepare("SELECT value FROM vault_metadata WHERE key = 'acl_v1_backfilled'").get() as
      | { value: string }
      | undefined;
    if (!aclBackfill) {
      const existingItems = db.prepare("SELECT id, project_id FROM vault_items").all() as Array<{
        id: string;
        project_id: string | null;
      }>;
      const insertOwner = db.prepare(
        `INSERT INTO vault_grants
          (id, item_id, principal_type, principal_id, project_id, effect, actions_json,
           created_by_type, created_by_id, created_by_project_id, created_at, expires_at)
         VALUES (?, ?, 'agent', 'main', ?, 'allow', ?, 'operator', 'schema-migration', '', ?, NULL)`,
      );
      const ownerCandidates = db.prepare(
        `SELECT effect, actions_json FROM vault_grants
         WHERE item_id = ? AND principal_type = 'agent' AND principal_id = 'main'
           AND project_id = ?`,
      );
      const now = Date.now();
      for (const item of existingItems) {
        const ownerActions = ownerCandidates.all(item.id, item.project_id ?? "") as Array<{
          effect: string;
          actions_json: string;
        }>;
        if (
          ownerActions.some((candidate) => {
            if (candidate.effect !== "allow") {
              return false;
            }
            try {
              const actions = JSON.parse(candidate.actions_json) as string[];
              return ["discover", "use", "manage", "share", "delete"].every((action) => actions.includes(action));
            } catch {
              return false;
            }
          })
        ) {
          continue;
        }
        insertOwner.run(
          randomUUID(),
          item.id,
          item.project_id ?? "",
          JSON.stringify(["discover", "use", "read", "manage", "share", "delete"]),
          now,
        );
      }
      db.prepare("INSERT INTO vault_metadata (key, value) VALUES ('acl_v1_backfilled', '1')").run();
    }
    db.exec("CREATE INDEX IF NOT EXISTS idx_vault_items_project ON vault_items(project_id)");
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_vault_grants_principal ON vault_grants(principal_type, principal_id, project_id, effect)",
    );
    db.prepare(
      `INSERT INTO vault_metadata (key, value) VALUES ('schema_version', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(String(SCHEMA_VERSION));
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function encryptedFromRow(row: VersionRow | SystemSecretRow): EncryptedVaultRecord {
  return {
    algorithm: row.payload_algorithm,
    nonce: Buffer.from(row.nonce),
    authenticationTag: Buffer.from(row.authentication_tag),
    ciphertext: Buffer.from(row.ciphertext),
    wrappedKey: {
      provider: row.key_provider,
      keyId: row.key_id,
      algorithm: row.key_algorithm,
      data: Buffer.from(row.wrapped_key),
    },
  };
}

function normalizeMetadata(metadata: VaultItemMetadata): VaultItemMetadata {
  const title = metadata.title.trim();
  if (!title || title.length > 200) {
    throw new Error("Vault item title must contain 1 to 200 characters");
  }
  if (metadata.kind.length > 64) {
    throw new Error("Vault item kind is too long");
  }
  if ((metadata.description?.length ?? 0) > 4000) {
    throw new Error("Vault item description is too long");
  }
  const tags = [...new Set(metadata.tags.map((value) => value.trim()).filter(Boolean))];
  const aliases = [...new Set(metadata.aliases.map((value) => value.trim()).filter(Boolean))];
  if (tags.length > 32 || tags.some((value) => value.length > 64)) {
    throw new Error("Vault item tags exceed the supported limit");
  }
  if (aliases.length > 32 || aliases.some((value) => value.length > 128)) {
    throw new Error("Vault item aliases exceed the supported limit");
  }
  const exposure = vaultItemExposureOf(metadata);
  if (exposure !== "secure-only" && exposure !== "legacy-exposed") {
    throw new Error("Vault item exposure is invalid");
  }
  const normalized = { ...metadata, exposure, title, tags, aliases };
  if (Buffer.byteLength(JSON.stringify(normalized)) > MAX_METADATA_BYTES) {
    throw new Error("Vault item metadata exceeds the size limit");
  }
  return normalized;
}

const VAULT_PRINCIPAL_TYPES = new Set<VaultPrincipalType>([
  "operator",
  "main-agent",
  "agent",
  "project",
  "trusted-agents",
  "integration",
  "harness",
]);

function normalizeActor(actor: VaultActorRef, fallbackProjectId?: string): VaultActorRef {
  if (!VAULT_PRINCIPAL_TYPES.has(actor.principalType)) {
    throw new Error("Vault access principal type is invalid");
  }
  const principalId = actor.principalId?.trim() || undefined;
  const projectId = actor.projectId?.trim() || fallbackProjectId?.trim() || undefined;
  if (principalId && principalId.length > 200) {
    throw new Error("Vault access principal ID is too long");
  }
  if (projectId && projectId.length > 200) {
    throw new Error("Vault access project ID is too long");
  }
  return { principalType: actor.principalType, principalId, projectId };
}

export class VaultStore {
  readonly #db: DatabaseSync;
  readonly #dbPath: string;
  readonly #now: () => number;
  readonly #vaultId: string;
  #keyProvider?: VaultKeyProvider;
  #unlockState: "unknown" | "unlocked" | "locked" = "unknown";
  #fingerprintKey?: Buffer;
  #fingerprintKeyPromise?: Promise<Buffer>;
  #fullSyncDepth = 0;
  #closed = false;

  constructor(options: VaultStoreOptions = {}) {
    this.#dbPath = options.dbPath ?? defaultDbPath();
    this.#keyProvider = options.keyProvider;
    this.#now = options.now ?? Date.now;
    if (this.#dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(this.#dbPath), { recursive: true, mode: 0o700 });
    }
    const sqlite = requireNodeSqlite();
    const db = new sqlite.DatabaseSync(this.#dbPath);
    // A vault this build would migrate is copied first, as it is: its secrets
    // are encrypted column by column under a key kept elsewhere, so the copy
    // holds the same ciphertext and nothing is decrypted. A copy that cannot be
    // made leaves the file unmigrated and throws from here.
    try {
      copyStoreBeforeMigration({
        db,
        file: this.#dbPath,
        codeVersion: SCHEMA_VERSION,
        readStoredVersion: readVaultSchema,
      });
    } catch (error) {
      db.close();
      throw error;
    }
    this.#db = db;
    // auto_vacuum first: it takes effect only on a new file, before anything
    // (the WAL switch included) writes its header, and is ignored on an
    // existing one. A vault created now can then give back the pages the audit
    // trim frees, in steps (`reclaimFreePages`); an older one is turned over
    // once, by the audit trim's sweep and never here at boot
    // (`convertToIncrementalAutoVacuum`).
    // synchronous = NORMAL matches 1p.db, usage.db, journal.db, sessions.db,
    // orchestration.db, and resource-store: in WAL mode NORMAL cannot corrupt
    // the file and a process crash loses nothing, while removing an inline
    // fdatasync from every vault_audit and grant commit on the event loop (a
    // host power cut may lose the last few audit/grant commits). Rare
    // item-material and key writes (`createItem`, `importItem`, `replaceItem`,
    // `rewrapDataKeys`, and system fingerprint key creation) temporarily switch
    // to `synchronous = FULL` via `#withFullSynchronous` so rotated OAuth
    // refresh tokens and keys survive a power cut.
    this.#db.exec(
      "PRAGMA auto_vacuum = INCREMENTAL; PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA secure_delete = ON; PRAGMA busy_timeout = 5000;",
    );
    // A WAL that grew for a large write (the audit trim's first pass, the
    // one-off rewrite in `convertToIncrementalAutoVacuum`) is cut back to this
    // when it next restarts, instead of keeping its largest size on disk.
    this.#db.exec(`PRAGMA journal_size_limit = ${VAULT_WAL_SIZE_LIMIT_BYTES}`);
    migrate(this.#db);
    this.#vaultId = this.#loadOrCreateVaultId();
    hardenDatabaseFiles(this.#dbPath);
  }

  get vaultId(): string {
    return this.#vaultId;
  }

  close(): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#fingerprintKey?.fill(0);
    this.#fingerprintKey = undefined;
    this.#fingerprintKeyPromise = undefined;
    this.#keyProvider?.dispose?.();
    this.#keyProvider = undefined;
    this.#db.close();
    hardenDatabaseFiles(this.#dbPath);
  }

  lock(): void {
    this.#keyProvider?.dispose?.();
    this.#keyProvider = undefined;
    this.#unlockState = "locked";
    this.#fingerprintKey?.fill(0);
    this.#fingerprintKey = undefined;
    this.#fingerprintKeyPromise = undefined;
  }

  async unlock(keyProvider: VaultKeyProvider): Promise<void> {
    const previous = this.#keyProvider;
    this.#keyProvider = keyProvider;
    this.#unlockState = "unknown";
    this.#fingerprintKey?.fill(0);
    this.#fingerprintKey = undefined;
    this.#fingerprintKeyPromise = undefined;
    try {
      await this.#requireUnlocked();
    } catch (error) {
      this.#keyProvider = previous;
      this.#unlockState = previous ? "unknown" : "locked";
      keyProvider.dispose?.();
      throw error;
    }
    if (previous !== keyProvider) {
      previous?.dispose?.();
    }
  }

  countItems(): number {
    return (this.#db.prepare("SELECT COUNT(*) AS count FROM vault_items").get() as { count: number }).count;
  }

  resolveItemId(value: string): string | undefined {
    let itemId = value.trim();
    if (!itemId) {
      return undefined;
    }
    const visited = new Set<string>();
    for (let depth = 0; depth < 32; depth += 1) {
      if (this.#getItemRow(itemId)) {
        return itemId;
      }
      if (visited.has(itemId)) {
        throw new VaultIntegrityError("Vault item redirect cycle detected");
      }
      visited.add(itemId);
      const redirect = this.#db
        .prepare("SELECT target_item_id FROM vault_item_redirects WHERE source_item_id = ?")
        .get(itemId) as { target_item_id: string } | undefined;
      if (!redirect) {
        return undefined;
      }
      itemId = redirect.target_item_id;
    }
    throw new VaultIntegrityError("Vault item redirect depth exceeded");
  }

  listRedirectSourceIds(targetItemId: string): string[] {
    const target = this.resolveItemId(targetItemId);
    if (!target) {
      return [];
    }
    return (
      this.#db
        .prepare(
          `SELECT source_item_id FROM vault_item_redirects
           WHERE target_item_id = ? ORDER BY source_item_id`,
        )
        .all(target) as Array<{ source_item_id: string }>
    ).map((row) => row.source_item_id);
  }

  /**
   * Retires an exact duplicate while preserving its UUID as a durable alias.
   * Callers must verify material, scope and effective policy before merging.
   */
  mergeItemInto(sourceItemId: string, targetItemId: string): boolean {
    const sourceId = sourceItemId.trim();
    const targetId = this.resolveItemId(targetItemId);
    if (!sourceId || !targetId || sourceId === targetId) {
      return false;
    }
    const source = this.#getItemRow(sourceId);
    const target = this.#getItemRow(targetId);
    if (!source || !target) {
      return false;
    }
    const now = this.#now();
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#db
        .prepare(
          `UPDATE vault_use_bindings
           SET item_id = ?, created_item_version = ?, policy_epoch = ?,
               revision = revision + 1, revoked_at = COALESCE(revoked_at, ?)
           WHERE item_id = ?`,
        )
        .run(targetId, target.current_version, target.policy_epoch, now, sourceId);
      this.#db.prepare("UPDATE vault_use_requests SET item_id = ? WHERE item_id = ?").run(targetId, sourceId);
      this.#db.prepare("UPDATE vault_access_requests SET item_id = ? WHERE item_id = ?").run(targetId, sourceId);
      this.#db.prepare("UPDATE vault_access_events SET item_id = ? WHERE item_id = ?").run(targetId, sourceId);
      this.#db
        .prepare("UPDATE vault_item_redirects SET target_item_id = ? WHERE target_item_id = ?")
        .run(targetId, sourceId);
      this.#db
        .prepare(
          `INSERT INTO vault_item_redirects (source_item_id, target_item_id, created_at)
           VALUES (?, ?, ?)
           ON CONFLICT(source_item_id) DO UPDATE SET
             target_item_id = excluded.target_item_id,
             created_at = excluded.created_at`,
        )
        .run(sourceId, targetId, now);
      const deleted = this.#db.prepare("DELETE FROM vault_items WHERE id = ?").run(sourceId);
      if (Number(deleted.changes) !== 1) {
        throw new Error("Vault duplicate item disappeared");
      }
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
    this.#db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    hardenDatabaseFiles(this.#dbPath);
    return true;
  }

  isMigrationComplete(id: string): boolean {
    const migrationId = this.#migrationId(id);
    return Boolean(
      this.#db.prepare("SELECT 1 FROM vault_migrations WHERE id = ? AND status = 'complete'").get(migrationId),
    );
  }

  claimMigration(id: string, ownerId: string, staleAfterMs = 15 * 60 * 1000): "acquired" | "complete" | "busy" {
    const migrationId = this.#migrationId(id);
    const owner = this.#migrationOwner(ownerId);
    const now = this.#now();
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.#db
        .prepare("SELECT status, owner_id, started_at FROM vault_migrations WHERE id = ?")
        .get(migrationId) as { status: string; owner_id: string | null; started_at: number | null } | undefined;
      if (row?.status === "complete") {
        this.#db.exec("COMMIT");
        return "complete";
      }
      if (
        row?.status === "running" &&
        row.owner_id !== owner &&
        row.started_at !== null &&
        now - row.started_at < staleAfterMs
      ) {
        this.#db.exec("COMMIT");
        return "busy";
      }
      this.#db
        .prepare(
          `INSERT INTO vault_migrations (id, status, owner_id, started_at, completed_at)
           VALUES (?, 'running', ?, ?, NULL)
           ON CONFLICT(id) DO UPDATE SET
             status = 'running', owner_id = excluded.owner_id,
             started_at = excluded.started_at, completed_at = NULL`,
        )
        .run(migrationId, owner, now);
      this.#db.exec("COMMIT");
      return "acquired";
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  completeMigration(id: string, ownerId: string): void {
    const result = this.#db
      .prepare(
        `UPDATE vault_migrations
         SET status = 'complete', owner_id = NULL, completed_at = ?
         WHERE id = ? AND status = 'running' AND owner_id = ?`,
      )
      .run(this.#now(), this.#migrationId(id), this.#migrationOwner(ownerId));
    if (Number(result.changes) !== 1) {
      throw new Error("Vault migration claim was lost before completion");
    }
  }

  releaseMigration(id: string, ownerId: string): void {
    this.#db
      .prepare("DELETE FROM vault_migrations WHERE id = ? AND status = 'running' AND owner_id = ?")
      .run(this.#migrationId(id), this.#migrationOwner(ownerId));
  }

  async getStatus(): Promise<VaultStoreStatus> {
    const itemCount = this.countItems();
    if (!this.#keyProvider) {
      return { state: "locked", itemCount, reason: "key_provider_unavailable" };
    }
    try {
      await this.#verifyProvider();
      return {
        state: "unlocked",
        itemCount,
        protection: this.#keyProvider.protection,
        activeKeyId: await this.#keyProvider.getActiveKeyId(),
      };
    } catch (error) {
      const reason = error instanceof VaultIntegrityError ? "integrity_failure" : "key_unwrap_failed";
      return { state: "locked", itemCount, reason };
    }
  }

  async createItem(input: {
    projectId?: string;
    accessMode?: VaultAccessMode;
    creator?: VaultActorRef;
    metadata: VaultItemMetadata;
    material: Uint8Array;
    expiresAt?: number;
  }): Promise<VaultStoredItem> {
    const metadata = normalizeMetadata(input.metadata);
    const material = this.#validateMaterial(input.material);
    await this.#requireUnlocked();
    const fingerprint = await this.fingerprintMaterial(material);
    const projectId = input.projectId?.trim() || undefined;
    if (projectId && projectId.length > 200) {
      throw new Error("Vault item project ID is too long");
    }
    const accessMode = input.accessMode ?? "owner-managed";
    if (accessMode !== "owner-managed" && accessMode !== "operator-managed") {
      throw new Error("Vault access mode is invalid");
    }
    const creator = normalizeActor(input.creator ?? { principalType: "agent", principalId: "main" }, projectId);
    const id = randomUUID();
    const now = this.#now();
    const encrypted = await this.#encryptItem(id, 1, metadata, material);
    this.#withFullSynchronous(() => {
      this.#db.exec("BEGIN IMMEDIATE");
      try {
        this.#db
          .prepare(
            `INSERT INTO vault_items
               (id, project_id, access_mode, creator_type, creator_id, creator_project_id, status,
                current_version, policy_epoch, created_at, updated_at, expires_at)
             VALUES (?, ?, ?, ?, ?, ?, 'active', 1, 1, ?, ?, ?)`,
          )
          .run(
            id,
            projectId ?? null,
            accessMode,
            creator.principalType,
            creator.principalId ?? "",
            creator.projectId ?? "",
            now,
            now,
            input.expiresAt ?? null,
          );
        this.#insertVersion(id, 1, encrypted, fingerprint, now);
        this.#db.exec("COMMIT");
      } catch (error) {
        this.#db.exec("ROLLBACK");
        throw error;
      }
    });
    hardenDatabaseFiles(this.#dbPath);
    return {
      id,
      projectId,
      accessMode,
      creator,
      status: "active",
      currentVersion: 1,
      materialFingerprint: fingerprint,
      policyEpoch: 1,
      createdAt: now,
      updatedAt: now,
      expiresAt: input.expiresAt,
      metadata,
    };
  }

  /**
   * Restores one item from a backup under its source id, so every `vault:{id}`
   * reference in the restored config resolves unchanged. Unlike `createItem`,
   * which always mints a new id, the id is the input's. The material is
   * re-encrypted under this vault's own key and fingerprinted with its own
   * fingerprint key; the source's key ring never travels. The grants are
   * written as new grant rows for the same principals and projects.
   *
   * Never overwrites: an id this vault already holds, as an item or as a
   * redirect, is left alone (`exists`). A platform-managed credential is never
   * written (`managed`): the target keeps its own.
   */
  async importItem(input: VaultItemImport): Promise<VaultItemImportResult> {
    const id = input.id.trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(id)) {
      throw new Error("Vault item ID is invalid");
    }
    if (isPlatformManagedVaultItem(input.metadata)) {
      return { status: "managed" };
    }
    if (this.resolveItemId(id)) {
      return { status: "exists" };
    }
    const metadata = normalizeMetadata(input.metadata);
    const material = this.#validateMaterial(input.material);
    try {
      await this.#requireUnlocked();
      const projectId = input.projectId?.trim() || undefined;
      if (projectId && projectId.length > 200) {
        throw new Error("Vault item project ID is too long");
      }
      if (input.accessMode !== "owner-managed" && input.accessMode !== "operator-managed") {
        throw new Error("Vault access mode is invalid");
      }
      if (input.status !== "active" && input.status !== "disabled") {
        throw new Error("Vault item status is invalid");
      }
      const creator = normalizeActor(input.creator, projectId);
      const importedBy = normalizeActor(
        input.importedBy ?? { principalType: "operator", principalId: "system:backup" },
      );
      const fingerprint = await this.fingerprintMaterial(material);
      const encrypted = await this.#encryptItem(id, 1, metadata, material);
      const now = this.#now();
      this.#withFullSynchronous(() => {
        this.#db.exec("BEGIN IMMEDIATE");
        try {
          this.#db
            .prepare(
              `INSERT INTO vault_items
                 (id, project_id, access_mode, creator_type, creator_id, creator_project_id, status,
                  current_version, policy_epoch, created_at, updated_at, expires_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?)`,
            )
            .run(
              id,
              projectId ?? null,
              input.accessMode,
              creator.principalType,
              creator.principalId ?? "",
              creator.projectId ?? "",
              input.status,
              now,
              now,
              input.expiresAt ?? null,
            );
          this.#insertVersion(id, 1, encrypted, fingerprint, now);
          for (const grant of input.grants) {
            const built = this.#buildGrant({ ...grant, itemId: id, createdBy: importedBy });
            this.#writeGrantRow(built.grant, built.principal);
          }
          this.#db.exec("COMMIT");
        } catch (error) {
          this.#db.exec("ROLLBACK");
          throw error;
        }
      });
    } finally {
      material.fill(0);
    }
    hardenDatabaseFiles(this.#dbPath);
    const item = await this.getItem(id);
    if (!item) {
      throw new VaultIntegrityError("Imported vault item disappeared");
    }
    return { status: "imported", item };
  }

  async replaceItem(
    id: string,
    input: {
      metadata: VaultItemMetadata;
      material: Uint8Array;
      expiresAt?: number;
      /** Optional compare-and-swap guard supplied by validation/link callers. */
      expectedCurrentVersion?: number;
    },
  ): Promise<VaultStoredItem> {
    const current = await this.getItem(id);
    if (!current) {
      throw new Error("Vault item not found");
    }
    if (input.expectedCurrentVersion !== undefined && current.currentVersion !== input.expectedCurrentVersion) {
      throw new Error("Vault item changed during replacement");
    }
    const metadata = normalizeMetadata(input.metadata);
    const material = this.#validateMaterial(input.material);
    const version = current.currentVersion + 1;
    const now = this.#now();
    const itemId = current.id;
    const encrypted = await this.#encryptItem(itemId, version, metadata, material);
    const fingerprint = await this.fingerprintMaterial(material);
    this.#withFullSynchronous(() => {
      this.#db.exec("BEGIN IMMEDIATE");
      try {
        this.#insertVersion(itemId, version, encrypted, fingerprint, now);
        const result = this.#db
          .prepare(
            `UPDATE vault_items SET current_version = ?, updated_at = ?, expires_at = ?
             WHERE id = ? AND current_version = ?`,
          )
          .run(version, now, input.expiresAt ?? null, itemId, input.expectedCurrentVersion ?? current.currentVersion);
        if (result.changes !== 1) {
          throw new Error("Vault item changed during replacement");
        }
        this.#db.exec("COMMIT");
      } catch (error) {
        this.#db.exec("ROLLBACK");
        throw error;
      }
    });
    return {
      ...current,
      currentVersion: version,
      materialFingerprint: fingerprint,
      updatedAt: now,
      expiresAt: input.expiresAt,
      metadata,
    };
  }

  async setItemStatus(id: string, status: "active" | "disabled"): Promise<VaultStoredItem> {
    const current = await this.getItem(id);
    if (!current) {
      throw new Error("Vault item not found");
    }
    const now = this.#now();
    const result = this.#db
      .prepare("UPDATE vault_items SET status = ?, updated_at = ? WHERE id = ?")
      .run(status, now, current.id);
    if (result.changes !== 1) {
      throw new Error("Vault item not found");
    }
    return { ...current, status, updatedAt: now };
  }

  async setItemAccessMode(id: string, accessMode: VaultAccessMode, actor?: VaultActorRef): Promise<VaultStoredItem> {
    const current = await this.getItem(id);
    if (!current) {
      throw new Error("Vault item not found");
    }
    if (accessMode !== "owner-managed" && accessMode !== "operator-managed") {
      throw new Error("Vault access mode is invalid");
    }
    if (current.accessMode === accessMode) {
      return current;
    }
    const itemId = current.id;
    const now = this.#now();
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = this.#db
        .prepare("UPDATE vault_items SET access_mode = ?, policy_epoch = policy_epoch + 1, updated_at = ? WHERE id = ?")
        .run(accessMode, now, itemId);
      if (result.changes !== 1) {
        throw new Error("Vault item not found");
      }
      this.#appendAccessEvent({
        itemId,
        type: "access-mode-changed",
        actor: normalizeActor(actor ?? { principalType: "agent", principalId: "main" }),
        detail: accessMode,
      });
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
    return {
      ...current,
      accessMode,
      policyEpoch: current.policyEpoch + 1,
      updatedAt: now,
    };
  }

  async deleteItem(id: string): Promise<boolean> {
    const itemId = this.resolveItemId(id);
    if (!itemId) {
      return false;
    }
    const result = this.#db.prepare("DELETE FROM vault_items WHERE id = ?").run(itemId);
    if (result.changes === 0) {
      return false;
    }
    // Values are encrypted, and secure_delete clears deleted SQLite cells.
    // Truncate the WAL so an old encrypted row and wrapped DEK do not linger
    // there after an explicit operator deletion.
    this.#db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    hardenDatabaseFiles(this.#dbPath);
    return true;
  }

  /**
   * The project an item belongs to, from its row alone: the column is plain, so no unlock is needed. Undefined when the
   * item does not exist or belongs to no project.
   */
  itemProjectId(id: string): string | undefined {
    const itemId = this.resolveItemId(id);
    return itemId ? this.#getItemRow(itemId)?.project_id?.trim() || undefined : undefined;
  }

  async getItem(id: string): Promise<VaultStoredItem | undefined> {
    const itemId = this.resolveItemId(id);
    if (!itemId) {
      return undefined;
    }
    const row = this.#getItemRow(itemId);
    if (!row) {
      return undefined;
    }
    await this.#requireUnlocked();
    const payload = await this.#readPayload(itemId, row.current_version);
    return this.#storedItem(row, payload.metadata, payload.fingerprint);
  }

  async listItems(): Promise<VaultStoredItem[]> {
    if (this.countItems() === 0) {
      return [];
    }
    await this.#requireUnlocked();
    const rows = this.#db
      .prepare(`SELECT * FROM vault_items WHERE status != 'deleted' ORDER BY created_at, id`)
      .all() as ItemRow[];
    return Promise.all(
      rows.map(async (row) => {
        const payload = await this.#readPayload(row.id, row.current_version);
        return this.#storedItem(row, payload.metadata, payload.fingerprint);
      }),
    );
  }

  async getMaterial(id: string, version?: number): Promise<Buffer> {
    const itemId = this.resolveItemId(id);
    if (!itemId) {
      throw new Error("Vault item not found");
    }
    const item = this.#getItemRow(itemId);
    if (!item) {
      throw new Error("Vault item not found");
    }
    await this.#requireUnlocked();
    return (await this.#readPayload(itemId, version ?? item.current_version)).material;
  }

  async fingerprintMaterial(material: Uint8Array): Promise<string> {
    await this.#requireUnlocked();
    const fingerprintKey = await this.#getFingerprintKey();
    return createHmac("sha256", fingerprintKey).update(material).digest("base64url");
  }

  findCurrentItemIdsByFingerprint(fingerprint: string): string[] {
    const rows = this.#db
      .prepare(
        `SELECT v.item_id
         FROM vault_versions v
         JOIN vault_items i ON i.id = v.item_id AND i.current_version = v.version
         WHERE v.fingerprint = ? AND i.status != 'deleted'
         ORDER BY i.created_at, i.id`,
      )
      .all(fingerprint) as Array<{ item_id: string }>;
    return rows.map((row) => row.item_id);
  }

  async rewrapDataKeys(): Promise<number> {
    await this.#requireUnlocked();
    const provider = this.#requiredProvider();
    const versionRows = this.#db.prepare("SELECT * FROM vault_versions").all() as VersionRow[];
    const systemRows = this.#db.prepare("SELECT * FROM vault_system_secrets").all() as SystemSecretRow[];
    const versionUpdates = await Promise.all(
      versionRows.map(async (row) => ({
        row,
        wrapped: await rewrapVaultRecordKey({
          context: this.#itemContext(row.item_id, row.version),
          wrappedKey: encryptedFromRow(row).wrappedKey,
          keyProvider: provider,
        }),
      })),
    );
    const systemUpdates = await Promise.all(
      systemRows.map(async (row) => ({
        row,
        wrapped: await rewrapVaultRecordKey({
          context: this.#systemContext(row.name, row.version),
          wrappedKey: encryptedFromRow(row).wrappedKey,
          keyProvider: provider,
        }),
      })),
    );
    this.#withFullSynchronous(() => {
      this.#db.exec("BEGIN IMMEDIATE");
      try {
        const updateVersion = this.#db.prepare(
          `UPDATE vault_versions SET key_provider = ?, key_id = ?, key_algorithm = ?, wrapped_key = ?
           WHERE item_id = ? AND version = ? AND key_id = ?`,
        );
        for (const { row, wrapped } of versionUpdates) {
          updateVersion.run(
            wrapped.provider,
            wrapped.keyId,
            wrapped.algorithm,
            wrapped.data,
            row.item_id,
            row.version,
            row.key_id,
          );
        }
        const updateSystem = this.#db.prepare(
          `UPDATE vault_system_secrets SET key_provider = ?, key_id = ?, key_algorithm = ?, wrapped_key = ?
           WHERE name = ? AND version = ? AND key_id = ?`,
        );
        for (const { row, wrapped } of systemUpdates) {
          updateSystem.run(
            wrapped.provider,
            wrapped.keyId,
            wrapped.algorithm,
            wrapped.data,
            row.name,
            row.version,
            row.key_id,
          );
        }
        this.#db.exec("COMMIT");
      } catch (error) {
        this.#db.exec("ROLLBACK");
        throw error;
      }
    });
    return versionUpdates.length + systemUpdates.length;
  }

  addGrant(input: {
    itemId: string;
    principalType: VaultPrincipalType;
    principalId?: string;
    projectId?: string;
    effect?: "allow" | "deny";
    actions: VaultAction[];
    createdBy?: VaultActorRef;
    expiresAt?: number;
  }): VaultGrant {
    const { grant, principal } = this.#buildGrant(input);
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#writeGrantRow(grant, principal);
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
    return grant;
  }

  /** Validate and normalise a grant without writing it. */
  #buildGrant(input: {
    itemId: string;
    principalType: VaultPrincipalType;
    principalId?: string;
    projectId?: string;
    effect?: "allow" | "deny";
    actions: VaultAction[];
    createdBy?: VaultActorRef;
    expiresAt?: number;
  }): { grant: VaultGrant; principal: VaultActorRef } {
    const itemId = this.resolveItemId(input.itemId);
    if (!itemId) {
      throw new Error("Vault item not found");
    }
    const actions = [...new Set(input.actions)];
    if (actions.length === 0) {
      throw new Error("Vault grant must contain at least one action");
    }
    const principal = normalizeActor({
      principalType: input.principalType,
      principalId: input.principalId,
      projectId: input.projectId,
    });
    const createdBy = normalizeActor(input.createdBy ?? { principalType: "agent", principalId: "main" });
    const effect = input.effect ?? "allow";
    if (effect !== "allow" && effect !== "deny") {
      throw new Error("Vault grant effect is invalid");
    }
    const grant: VaultGrant = {
      id: randomUUID(),
      itemId,
      principalType: principal.principalType,
      principalId: principal.principalId,
      projectId: principal.projectId,
      effect,
      actions,
      createdBy,
      createdAt: this.#now(),
      expiresAt: input.expiresAt,
    };
    return { grant, principal };
  }

  /**
   * Write a grant and its history. Opens NO transaction, so a caller that must
   * make the grant atomic with something else (approving the access request
   * that authorised it -- #603) can put both inside one.
   */
  #writeGrantRow(grant: VaultGrant, principal: VaultActorRef): void {
    this.#db
      .prepare(
        `INSERT INTO vault_grants
          (id, item_id, principal_type, principal_id, project_id, effect, actions_json,
           created_by_type, created_by_id, created_by_project_id, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        grant.id,
        grant.itemId,
        grant.principalType,
        grant.principalId ?? "",
        grant.projectId ?? "",
        grant.effect,
        JSON.stringify(grant.actions),
        grant.createdBy.principalType,
        grant.createdBy.principalId ?? "",
        grant.createdBy.projectId ?? "",
        grant.createdAt,
        grant.expiresAt ?? null,
      );
    this.#appendAccessEvent({
      itemId: grant.itemId,
      type: "grant-created",
      actor: grant.createdBy,
      target: principal,
      effect: grant.effect,
      actions: grant.actions,
      grantId: grant.id,
    });
    this.#bumpPolicyEpoch(grant.itemId);
  }

  getGrant(id: string): VaultGrant | undefined {
    const row = this.#db.prepare("SELECT * FROM vault_grants WHERE id = ?").get(id) as GrantRow | undefined;
    return row ? this.#grantFromRow(row) : undefined;
  }

  listGrants(itemId: string): VaultGrant[] {
    const resolvedItemId = this.resolveItemId(itemId);
    if (!resolvedItemId) {
      return [];
    }
    const rows = this.#db
      .prepare("SELECT * FROM vault_grants WHERE item_id = ? ORDER BY created_at, id")
      .all(resolvedItemId) as GrantRow[];
    return rows.map((row) => this.#grantFromRow(row));
  }

  /** Every grant to principals of one type, across items, oldest first. */
  listGrantsForPrincipalType(principalType: string): VaultGrant[] {
    const rows = this.#db
      .prepare("SELECT * FROM vault_grants WHERE principal_type = ? ORDER BY created_at, id")
      .all(principalType) as GrantRow[];
    return rows.map((row) => this.#grantFromRow(row));
  }

  /** Every grant to one principal, across items, oldest first. */
  listGrantsForPrincipal(principalType: string, principalId: string): VaultGrant[] {
    const rows = this.#db
      .prepare("SELECT * FROM vault_grants WHERE principal_type = ? AND principal_id = ? ORDER BY created_at, id")
      .all(principalType, principalId) as GrantRow[];
    return rows.map((row) => this.#grantFromRow(row));
  }

  /**
   * Remove grants, revoke active use bindings, and cancel pending access requests
   * belonging to a flow principal (or all flows in a workspace when `flowName` is omitted).
   */
  forgetFlowPrincipals(input: { workspaceId: string; flowName?: string; actor?: VaultActorRef }): {
    grantsRemoved: number;
    bindingsRevoked: number;
    requestsCancelled: number;
    cancelledRequestIds: string[];
    touchedItemIds: string[];
  } {
    const workspaceId = input.workspaceId.trim();
    if (!workspaceId) {
      return {
        grantsRemoved: 0,
        bindingsRevoked: 0,
        requestsCancelled: 0,
        cancelledRequestIds: [],
        touchedItemIds: [],
      };
    }
    const flowName = input.flowName?.trim() || undefined;
    const flowPrefix = `flow:${workspaceId}:`;
    const exactFlowPrincipal = flowName ? `${flowPrefix}${flowName}` : undefined;
    const matchesFlowAgent = (principalId: string | undefined): boolean =>
      Boolean(
        principalId && (exactFlowPrincipal ? principalId === exactFlowPrincipal : principalId.startsWith(flowPrefix)),
      );
    const matchesFlowWebhook = (principalId: string | undefined): boolean => {
      const parsed = parseFlowWebhookPrincipalId(principalId);
      return (
        parsed !== null &&
        parsed.workspaceId === workspaceId &&
        (flowName === undefined || parsed.flowName === flowName)
      );
    };
    const actor: VaultActorRef = input.actor ?? {
      principalType: "operator",
      principalId: flowName ? "flow-removal" : "workspace-removal",
    };

    const touchedItemIds = new Set<string>();
    let grantsRemoved = 0;
    const agentGrants = exactFlowPrincipal
      ? this.listGrantsForPrincipal("agent", exactFlowPrincipal)
      : (
          this.#db
            .prepare("SELECT * FROM vault_grants WHERE principal_type = 'agent' ORDER BY created_at, id")
            .all() as GrantRow[]
        )
          .map((row) => this.#grantFromRow(row))
          .filter((grant) => matchesFlowAgent(grant.principalId));
    const webhookGrants = (
      this.#db
        .prepare("SELECT * FROM vault_grants WHERE principal_type = 'integration' ORDER BY created_at, id")
        .all() as GrantRow[]
    )
      .map((row) => this.#grantFromRow(row))
      .filter((grant) => matchesFlowWebhook(grant.principalId));

    for (const grant of [...agentGrants, ...webhookGrants]) {
      if (this.removeGrant(grant.id, actor)) {
        grantsRemoved += 1;
        touchedItemIds.add(grant.itemId);
      }
    }

    let bindingsRevoked = 0;
    for (const binding of this.listUseBindings({ activeOnly: true })) {
      const matched =
        (binding.principalType === "agent" && matchesFlowAgent(binding.principalId)) ||
        (binding.principalType === "integration" && matchesFlowWebhook(binding.principalId)) ||
        matchesFlowAgent(binding.consumer);
      if (!matched) {
        continue;
      }
      const revoked = this.revokeUseBinding(binding.id);
      if (revoked?.revokedAt !== undefined) {
        bindingsRevoked += 1;
        touchedItemIds.add(binding.itemId);
      }
    }

    let requestsCancelled = 0;
    const cancelledRequestIds: string[] = [];
    const reason = flowName ? "Flow removed" : "Workspace removed";
    for (const request of this.listAccessRequests({ status: "pending" })) {
      const matched =
        (request.target.principalType === "agent" && matchesFlowAgent(request.target.principalId)) ||
        (request.target.principalType === "integration" && matchesFlowWebhook(request.target.principalId));
      if (!matched) {
        continue;
      }
      const decided = this.decideAccessRequest({
        id: request.id,
        status: "cancelled",
        decidedBy: actor,
        decisionReason: reason,
      });
      if (decided?.status === "cancelled") {
        requestsCancelled += 1;
        cancelledRequestIds.push(request.id);
        touchedItemIds.add(request.itemId);
      }
    }

    return {
      grantsRemoved,
      bindingsRevoked,
      requestsCancelled,
      cancelledRequestIds,
      touchedItemIds: [...touchedItemIds],
    };
  }

  removeGrant(id: string, actor?: VaultActorRef): boolean {
    const grant = this.getGrant(id);
    if (!grant) {
      return false;
    }
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const removed = this.#db.prepare("DELETE FROM vault_grants WHERE id = ?").run(id).changes === 1;
      if (removed) {
        this.#appendAccessEvent({
          itemId: grant.itemId,
          type: "grant-revoked",
          actor: normalizeActor(actor ?? { principalType: "agent", principalId: "main" }),
          target: {
            principalType: grant.principalType,
            principalId: grant.principalId,
            projectId: grant.projectId,
          },
          effect: grant.effect,
          actions: grant.actions,
          grantId: grant.id,
        });
        this.#bumpPolicyEpoch(grant.itemId);
      }
      this.#db.exec("COMMIT");
      return removed;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  addAccessRequest(input: {
    itemId: string;
    requester: VaultActorRef;
    target: VaultActorRef;
    effect?: "allow" | "deny";
    actions: VaultAction[];
    reason?: string;
    expiresAt: number;
    /** Chat to resume on a decision. Internal; never returned to callers. */
    sessionKey?: string;
  }): VaultAccessRequest {
    if (!this.#getItemRow(input.itemId)) {
      throw new Error("Vault item not found");
    }
    const requester = normalizeActor(input.requester);
    const target = normalizeActor(input.target);
    if (!requester.principalId) {
      throw new Error("Vault access requester requires an ID");
    }
    const actions = [...new Set(input.actions)];
    if (actions.length === 0) {
      throw new Error("Vault access request requires an action");
    }
    const effect = input.effect ?? "allow";
    if (effect !== "allow" && effect !== "deny") {
      throw new Error("Vault access request effect is invalid");
    }
    const reason = input.reason?.trim() || undefined;
    if (reason && reason.length > 1000) {
      throw new Error("Vault access request reason is too long");
    }
    const now = this.#now();
    if (!Number.isSafeInteger(input.expiresAt) || input.expiresAt <= now) {
      throw new Error("Vault access request expiry must be in the future");
    }
    const request: VaultAccessRequest = {
      id: randomUUID(),
      itemId: input.itemId,
      requester,
      target,
      effect,
      actions,
      reason,
      status: "pending",
      createdAt: now,
      expiresAt: input.expiresAt,
    };
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#db
        .prepare(
          `INSERT INTO vault_access_requests
            (id, item_id, requester_type, requester_id, requester_project_id, target_type,
             target_id, target_project_id, effect, actions_json, reason, status, created_at,
             expires_at, session_key)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
        )
        .run(
          request.id,
          request.itemId,
          request.requester.principalType,
          request.requester.principalId ?? "",
          request.requester.projectId ?? "",
          request.target.principalType,
          request.target.principalId ?? "",
          request.target.projectId ?? "",
          request.effect,
          JSON.stringify(request.actions),
          request.reason ?? "",
          request.createdAt,
          request.expiresAt,
          input.sessionKey?.trim() || "",
        );
      this.#appendAccessEvent({
        itemId: request.itemId,
        type: "request-created",
        actor: request.requester,
        target: request.target,
        effect: request.effect,
        actions: request.actions,
        requestId: request.id,
        detail: request.reason,
      });
      this.#db.exec("COMMIT");
      return request;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  getAccessRequest(id: string): VaultAccessRequest | undefined {
    this.#expireAccessRequests();
    const row = this.#db.prepare("SELECT * FROM vault_access_requests WHERE id = ?").get(id) as
      | AccessRequestRow
      | undefined;
    return row ? this.#accessRequestFromRow(row) : undefined;
  }

  /**
   * The chat to resume when this request is decided, or undefined when none was
   * recorded. Deliberately a separate accessor rather than a field on
   * `VaultAccessRequest`: the request object is returned to agent tools, the
   * Vault UI and notification context, and a session key does not belong in any
   * of them.
   */
  getAccessRequestSessionKey(id: string): string | undefined {
    const row = this.#db.prepare("SELECT session_key FROM vault_access_requests WHERE id = ?").get(id) as
      | { session_key: string }
      | undefined;
    return row?.session_key?.trim() || undefined;
  }

  /**
   * Point a pending request at the chat that most recently asked for it.
   *
   * Request deduplication merges an identical repeat request onto the existing
   * pending row, so without this the callback would resume whichever chat
   * happened to ask first. Latest wins: the other chat still has its own
   * pending card and the bell notification, and `vault-use` tells agents the
   * rule so they can resolve it with `access_request_status`.
   */
  setAccessRequestSessionKey(id: string, sessionKey: string): void {
    const next = sessionKey.trim();
    if (!next) {
      return;
    }
    this.#db
      .prepare("UPDATE vault_access_requests SET session_key = ? WHERE id = ? AND status = 'pending'")
      .run(next, id);
  }

  listAccessRequests(
    options: {
      itemId?: string;
      requesterProjectId?: string;
      status?: VaultAccessRequestStatus;
    } = {},
  ): VaultAccessRequest[] {
    this.#expireAccessRequests();
    const where: string[] = [];
    const values: string[] = [];
    if (options.itemId) {
      where.push("item_id = ?");
      values.push(options.itemId);
    }
    if (options.requesterProjectId !== undefined) {
      where.push("requester_project_id = ?");
      values.push(options.requesterProjectId);
    }
    if (options.status) {
      where.push("status = ?");
      values.push(options.status);
    }
    const rows = this.#db
      .prepare(
        `SELECT * FROM vault_access_requests${where.length ? ` WHERE ${where.join(" AND ")}` : ""}
         ORDER BY created_at DESC, id DESC`,
      )
      .all(...values) as AccessRequestRow[];
    return rows.map((row) => this.#accessRequestFromRow(row));
  }

  listApprovedAccessRequestsForGrant(grantId: string): VaultAccessRequest[] {
    const normalized = grantId.trim();
    if (!normalized) {
      return [];
    }
    const rows = this.#db
      .prepare(
        `SELECT * FROM vault_access_requests
         WHERE grant_id = ? AND status = 'approved'
         ORDER BY created_at DESC, id DESC`,
      )
      .all(normalized) as AccessRequestRow[];
    return rows.map((row) => this.#accessRequestFromRow(row));
  }

  /**
   * Approve an access request AND create the grant it authorises, in one
   * transaction (#603).
   *
   * These used to be two writes: the service created the grant, then finalised
   * the request. A failure between them left an allow grant live against a row
   * the Vault UI still showed as pending -- the two halves disagreeing in the
   * direction that hands out access rather than withholds it, and denying the
   * request afterwards did not revoke the grant that already existed.
   *
   * Ordering inside the transaction does not matter for atomicity, but the
   * compare-and-set goes first so a losing racer does no grant work at all.
   * Returns undefined when the request was not pending any more, and in that
   * case NOTHING is written -- no grant, no decision, no event.
   */
  approveAccessRequest(input: {
    id: string;
    decidedBy: VaultActorRef;
    decisionReason?: string;
    grant: {
      itemId: string;
      principalType: VaultPrincipalType;
      principalId?: string;
      projectId?: string;
      effect?: "allow" | "deny";
      actions: VaultAction[];
      createdBy?: VaultActorRef;
      expiresAt?: number;
    };
    /** Test seam: run between the request update and the grant write. */
    onBeforeGrantForTests?: () => void;
  }): { request: VaultAccessRequest; grant: VaultGrant } | undefined {
    const actor = normalizeActor(input.decidedBy);
    if (!actor.principalId) {
      throw new Error("Vault access decision requires an actor ID");
    }
    const reason = input.decisionReason?.trim() || undefined;
    if (reason && reason.length > 1000) {
      throw new Error("Vault access decision is too long");
    }
    this.#expireAccessRequests();
    const existing = this.getAccessRequest(input.id);
    if (!existing || existing.status !== "pending") {
      return undefined;
    }

    const { grant, principal } = this.#buildGrant(input.grant);
    const decidedAt = this.#now();
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = this.#db
        .prepare(
          `UPDATE vault_access_requests
           SET status = 'approved', decided_at = ?, decided_by_type = ?, decided_by_id = ?,
               decided_by_project_id = ?, decision_reason = ?, grant_id = ?
           WHERE id = ? AND status = 'pending' AND expires_at > ?`,
        )
        .run(
          decidedAt,
          actor.principalType,
          actor.principalId ?? "",
          actor.projectId ?? "",
          reason ?? "",
          grant.id,
          input.id,
          decidedAt,
        );
      if (result.changes !== 1) {
        this.#db.exec("ROLLBACK");
        return undefined;
      }
      input.onBeforeGrantForTests?.();
      this.#writeGrantRow(grant, principal);
      this.#appendAccessEvent({
        itemId: existing.itemId,
        type: "request-approved",
        actor,
        target: existing.target,
        effect: existing.effect,
        actions: existing.actions,
        requestId: existing.id,
        grantId: grant.id,
        detail: reason,
      });
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
    const request = this.getAccessRequest(input.id);
    return request ? { request, grant } : undefined;
  }

  decideAccessRequest(input: {
    id: string;
    status: "approved" | "denied" | "cancelled";
    decidedBy: VaultActorRef;
    decisionReason?: string;
    grantId?: string;
  }): VaultAccessRequest | undefined {
    const actor = normalizeActor(input.decidedBy);
    if (!actor.principalId) {
      throw new Error("Vault access decision requires an actor ID");
    }
    const reason = input.decisionReason?.trim() || undefined;
    if (reason && reason.length > 1000) {
      throw new Error("Vault access decision is too long");
    }
    this.#expireAccessRequests();
    const request = this.getAccessRequest(input.id);
    if (!request || request.status !== "pending") {
      return request;
    }
    const decidedAt = this.#now();
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = this.#db
        .prepare(
          `UPDATE vault_access_requests
           SET status = ?, decided_at = ?, decided_by_type = ?, decided_by_id = ?,
               decided_by_project_id = ?, decision_reason = ?, grant_id = ?
           WHERE id = ? AND status = 'pending' AND expires_at > ?`,
        )
        .run(
          input.status,
          decidedAt,
          actor.principalType,
          actor.principalId ?? "",
          actor.projectId ?? "",
          reason ?? "",
          input.grantId?.trim() ?? "",
          input.id,
          decidedAt,
        );
      if (result.changes === 1) {
        this.#appendAccessEvent({
          itemId: request.itemId,
          type: input.status === "approved" ? "request-approved" : "request-denied",
          actor,
          target: request.target,
          effect: request.effect,
          actions: request.actions,
          requestId: request.id,
          grantId: input.grantId,
          detail: reason,
        });
      }
      this.#db.exec("COMMIT");
      return this.getAccessRequest(input.id);
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  listAccessEvents(options: { itemId?: string; limit?: number } = {}): VaultAccessEvent[] {
    const limit = Math.max(1, Math.min(Math.trunc(options.limit ?? 200), 1000));
    const rows = options.itemId
      ? (this.#db
          .prepare("SELECT * FROM vault_access_events WHERE item_id = ? ORDER BY timestamp DESC, id DESC LIMIT ?")
          .all(options.itemId, limit) as AccessEventRow[])
      : (this.#db
          .prepare("SELECT * FROM vault_access_events ORDER BY timestamp DESC, id DESC LIMIT ?")
          .all(limit) as AccessEventRow[]);
    return rows.map((row) => this.#accessEventFromRow(row));
  }

  addUseBinding(input: {
    itemId: string;
    projectId?: string;
    principalType: VaultPrincipalType;
    principalId?: string;
    consumer: string;
    purpose: string;
    policy: VaultUsePolicy;
    limits?: Partial<VaultUseLimits>;
    idleTimeoutMs?: number;
    absoluteTimeoutMs?: number;
    expiresAt?: number;
  }): VaultUseBinding {
    const item = this.#getItemRow(input.itemId);
    if (!item) {
      throw new Error("Vault item not found");
    }
    const projectId = input.projectId?.trim() || item.project_id || undefined;
    const principalId = input.principalId?.trim() || undefined;
    if (
      (input.principalType === "agent" || input.principalType === "project" || input.principalType === "integration") &&
      !principalId
    ) {
      throw new Error(`Vault ${input.principalType} use binding requires a principal ID`);
    }
    const consumer = input.consumer.trim();
    const purpose = input.purpose.trim();
    if (!consumer || consumer.length > 200) {
      throw new Error("Vault use binding consumer must contain 1 to 200 characters");
    }
    if (!purpose || purpose.length > 500) {
      throw new Error("Vault use binding purpose must contain 1 to 500 characters");
    }
    if (projectId && projectId.length > 200) {
      throw new Error("Vault use binding project ID is too long");
    }
    if (principalId && principalId.length > 200) {
      throw new Error("Vault use binding principal ID is too long");
    }
    const now = this.#now();
    if (input.expiresAt !== undefined && (!Number.isSafeInteger(input.expiresAt) || input.expiresAt <= now)) {
      throw new Error("Vault use binding expiry must be in the future");
    }
    const policy = normalizeVaultUsePolicy(input.policy);
    const limits = normalizeVaultUseLimits(input.limits);
    const { idleTimeoutMs, absoluteTimeoutMs } = normalizeVaultUseTimeouts(input);
    // The absolute timeout becomes the binding's own expiry rather than only
    // the ceiling on sessions opened from it: a binding whose expires_at stayed
    // NULL outlived both of its declared timeouts for ever. Sealed policies are
    // exempt and keep exactly the expiry the caller asked for -- see
    // #settleUseBindingRow for why.
    const expiresAt = isExpiringUseBindingPolicy(policy)
      ? Math.min(now + absoluteTimeoutMs, input.expiresAt ?? Number.POSITIVE_INFINITY)
      : input.expiresAt;
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.#db.prepare("SELECT policy_epoch FROM vault_items WHERE id = ?").get(item.id) as
        | { policy_epoch: number }
        | undefined;
      if (!current) {
        throw new Error("Vault item not found");
      }
      const policyEpoch = current.policy_epoch;
      const binding: VaultUseBinding = {
        id: randomUUID(),
        itemId: item.id,
        createdItemVersion: item.current_version,
        policyEpoch,
        revision: 1,
        projectId,
        principalType: input.principalType,
        principalId,
        consumer,
        purpose,
        policy,
        limits,
        idleTimeoutMs,
        absoluteTimeoutMs,
        createdAt: now,
        expiresAt,
      };
      this.#db
        .prepare(
          `INSERT INTO vault_use_bindings
            (id, item_id, created_item_version, policy_epoch, revision, project_id,
             principal_type, principal_id, consumer, purpose, policy_json, limits_json,
             idle_timeout_ms, absolute_timeout_ms, created_at, expires_at,
             last_used_at, revoked_at, revoked_reason)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`,
        )
        .run(
          binding.id,
          binding.itemId,
          binding.createdItemVersion,
          binding.policyEpoch,
          binding.revision,
          binding.projectId ?? "",
          binding.principalType,
          binding.principalId ?? "",
          binding.consumer,
          binding.purpose,
          JSON.stringify(binding.policy),
          JSON.stringify(binding.limits),
          binding.idleTimeoutMs,
          binding.absoluteTimeoutMs,
          binding.createdAt,
          binding.expiresAt ?? null,
        );
      this.#db.exec("COMMIT");
      return binding;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  getUseBinding(id: string): VaultUseBinding | undefined {
    const row = this.#db.prepare("SELECT * FROM vault_use_bindings WHERE id = ?").get(id) as UseBindingRow | undefined;
    return row ? this.#bindingFromRow(this.#settleUseBindingRow(row)) : undefined;
  }

  listUseBindings(options: { itemId?: string; activeOnly?: boolean } = {}): VaultUseBinding[] {
    const where: string[] = [];
    const values: Array<string | number> = [];
    if (options.itemId) {
      where.push("item_id = ?");
      values.push(options.itemId);
    }
    if (options.activeOnly) {
      where.push("revoked_at IS NULL");
      where.push("(expires_at IS NULL OR expires_at > ?)");
      values.push(this.#now());
    }
    const rows = this.#db
      .prepare(
        `SELECT * FROM vault_use_bindings${where.length ? ` WHERE ${where.join(" AND ")}` : ""}
         ORDER BY created_at, id`,
      )
      .all(...values) as UseBindingRow[];
    // The SQL above cannot see an idle timeout, and it reads a NULL expires_at
    // as "never expires", so settle each row first and drop the ones that turn
    // out to be dead. This is the read that decides "active".
    const settled = rows.map((row) => this.#settleUseBindingRow(row));
    const live = options.activeOnly ? settled.filter((row) => row.revoked_at === null) : settled;
    return live.map((row) => this.#bindingFromRow(row));
  }

  /**
   * Record that the broker exercised this binding, which restarts its idle clock.
   *
   * Callers stamp use only after a read has already found the binding active, so
   * the `revoked_at IS NULL` guard here is the belt: a binding settled dead by
   * that read cannot be resurrected by a late stamp.
   */
  touchUseBinding(id: string): void {
    const now = this.#now();
    this.#db
      .prepare(
        `UPDATE vault_use_bindings SET last_used_at = ?
         WHERE id = ? AND revoked_at IS NULL AND (last_used_at IS NULL OR last_used_at < ?)`,
      )
      .run(now, id, now);
  }

  /**
   * Turn a binding's recorded timeouts into an answer about whether it is still
   * live, and write that answer back.
   *
   * `idle_timeout_ms` and `absolute_timeout_ms` were recorded on every binding
   * from the start but only ever bounded the sessions opened from it, so a
   * binding whose `expires_at` was NULL -- which is every binding
   * `VaultService.requestUse` creates -- stayed active for ever. An `exec`
   * binding created on 2026-08-23 with a 5-minute idle and 15-minute absolute
   * timeout was still counted active twelve days later, and the only thing that
   * noticed was the credential's delete guard.
   *
   * Two writes, both idempotent and both single statements so this is safe to
   * run inside a caller's transaction:
   *  - backfill `expires_at` to the absolute bound. A row written before this
   *    existed gets it from its own `created_at`, so it reads at its true age.
   *  - when the effective expiry has passed, revoke with the reason. The stamp
   *    is the expiry instant, not now: the row then says when the authority
   *    actually ended.
   *
   * `revision` moves so an outstanding session on that binding reads stale;
   * the item's `policy_epoch` deliberately does NOT, because it is shared by
   * every binding on the item and a lazy read must not invalidate its siblings.
   *
   * Only `command` bindings are enforced; see isExpiringUseBindingPolicy for
   * the census behind that. Every other shape is held across time by a caller
   * that would break, so it is reported here rather than revoked. Whether any
   * live flow or harness actually pins one is a tenant reading, not a code
   * question; until it is settled the gap is logged rather than silent.
   */
  #settleUseBindingRow(row: UseBindingRow): UseBindingRow {
    if (row.revoked_at !== null) {
      return row;
    }
    const expiry = resolveVaultUseBindingExpiry({
      createdAt: row.created_at,
      lastUsedAt: row.last_used_at,
      expiresAt: row.expires_at,
      idleTimeoutMs: row.idle_timeout_ms,
      absoluteTimeoutMs: row.absolute_timeout_ms,
    });
    const absoluteAt = expiry.absoluteAt;
    // An unreadable policy is not a command one, so it is reported rather than
    // revoked: #bindingFromRow parses the same column and would throw on such a
    // row anyway, and a lifetime control must not silently revoke what it
    // cannot read.
    const policyClass = useBindingPolicyClass(row);
    if (policyClass !== "command") {
      if (expiry.at <= this.#now()) {
        noteKeptUseBindingPastTimeout(row.id, policyClass, expiry.reason);
      }
      return row;
    }
    let settled = row;
    if (row.expires_at !== absoluteAt) {
      this.#db
        .prepare("UPDATE vault_use_bindings SET expires_at = ? WHERE id = ? AND revoked_at IS NULL")
        .run(absoluteAt, row.id);
      settled = { ...settled, expires_at: absoluteAt };
    }
    if (expiry.at > this.#now()) {
      return settled;
    }
    const result = this.#db
      .prepare(
        `UPDATE vault_use_bindings
         SET revoked_at = ?, revoked_reason = ?, revision = revision + 1
         WHERE id = ? AND revoked_at IS NULL`,
      )
      .run(expiry.at, expiry.reason, row.id);
    if (result.changes !== 1) {
      return this.#db.prepare("SELECT * FROM vault_use_bindings WHERE id = ?").get(row.id) as UseBindingRow;
    }
    return { ...settled, revoked_at: expiry.at, revoked_reason: expiry.reason, revision: settled.revision + 1 };
  }

  revokeUseBinding(id: string): VaultUseBinding | undefined {
    const binding = this.getUseBinding(id);
    if (!binding) {
      return undefined;
    }
    if (binding.revokedAt !== undefined) {
      return binding;
    }
    const revokedAt = this.#now();
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = this.#db
        .prepare(
          `UPDATE vault_use_bindings
           SET revoked_at = ?, revision = revision + 1
           WHERE id = ? AND revoked_at IS NULL`,
        )
        .run(revokedAt, id);
      if (result.changes !== 1) {
        this.#db.exec("ROLLBACK");
        return this.getUseBinding(id);
      }
      this.#db.exec("COMMIT");
      return { ...binding, revision: binding.revision + 1, revokedAt };
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  addUseRequest(input: {
    itemId: string;
    projectId?: string;
    principalType: VaultPrincipalType;
    principalId?: string;
    agentId?: string;
    consumer: string;
    purpose: string;
    policy: VaultUsePolicy;
    limits?: Partial<VaultUseLimits>;
    idleTimeoutMs?: number;
    absoluteTimeoutMs?: number;
    expiresAt: number;
  }): VaultUseRequest {
    const item = this.#getItemRow(input.itemId);
    if (!item) {
      throw new Error("Vault item not found");
    }
    const projectId = input.projectId?.trim() || item.project_id || undefined;
    const principalId = input.principalId?.trim() || undefined;
    const agentId = input.agentId?.trim() || undefined;
    const consumer = input.consumer.trim();
    const purpose = input.purpose.trim();
    if (!consumer || consumer.length > 200) {
      throw new Error("Vault use request consumer must contain 1 to 200 characters");
    }
    if (!purpose || purpose.length > 500) {
      throw new Error("Vault use request purpose must contain 1 to 500 characters");
    }
    if (projectId && projectId.length > 200) {
      throw new Error("Vault use request project ID is too long");
    }
    if (principalId && principalId.length > 200) {
      throw new Error("Vault use request principal ID is too long");
    }
    if (agentId && agentId.length > 200) {
      throw new Error("Vault use request agent ID is too long");
    }
    const now = this.#now();
    if (!Number.isSafeInteger(input.expiresAt) || input.expiresAt <= now) {
      throw new Error("Vault use request expiry must be in the future");
    }
    const { idleTimeoutMs, absoluteTimeoutMs } = normalizeVaultUseTimeouts(input);
    const request: VaultUseRequest = {
      id: randomUUID(),
      itemId: item.id,
      projectId,
      principalType: input.principalType,
      principalId,
      agentId,
      consumer,
      purpose,
      policy: normalizeVaultUsePolicy(input.policy),
      limits: normalizeVaultUseLimits(input.limits),
      idleTimeoutMs,
      absoluteTimeoutMs,
      status: "pending",
      createdAt: now,
      expiresAt: input.expiresAt,
    };
    this.#db
      .prepare(
        `INSERT INTO vault_use_requests
          (id, item_id, project_id, principal_type, principal_id, agent_id, consumer, purpose,
           policy_json, limits_json, idle_timeout_ms, absolute_timeout_ms, status, created_at,
           expires_at, decided_at, decided_by, decision_reason, binding_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, NULL, '', '', '')`,
      )
      .run(
        request.id,
        request.itemId,
        request.projectId ?? "",
        request.principalType,
        request.principalId ?? "",
        request.agentId ?? "",
        request.consumer,
        request.purpose,
        JSON.stringify(request.policy),
        JSON.stringify(request.limits),
        request.idleTimeoutMs,
        request.absoluteTimeoutMs,
        request.createdAt,
        request.expiresAt,
      );
    return request;
  }

  getUseRequest(id: string): VaultUseRequest | undefined {
    this.#expireUseRequests();
    const row = this.#db.prepare("SELECT * FROM vault_use_requests WHERE id = ?").get(id) as UseRequestRow | undefined;
    return row ? this.#requestFromRow(row) : undefined;
  }

  listUseRequests(
    options: {
      itemId?: string;
      projectId?: string;
      principalId?: string;
      status?: VaultUseRequestStatus;
    } = {},
  ): VaultUseRequest[] {
    this.#expireUseRequests();
    const where: string[] = [];
    const values: string[] = [];
    if (options.itemId) {
      where.push("item_id = ?");
      values.push(options.itemId);
    }
    if (options.projectId !== undefined) {
      where.push("project_id = ?");
      values.push(options.projectId);
    }
    if (options.principalId) {
      where.push("principal_id = ?");
      values.push(options.principalId);
    }
    if (options.status) {
      where.push("status = ?");
      values.push(options.status);
    }
    const rows = this.#db
      .prepare(
        `SELECT * FROM vault_use_requests${where.length ? ` WHERE ${where.join(" AND ")}` : ""}
         ORDER BY created_at DESC, id`,
      )
      .all(...values) as UseRequestRow[];
    return rows.map((row) => this.#requestFromRow(row));
  }

  decideUseRequest(input: {
    id: string;
    status: "approved" | "denied" | "cancelled";
    decidedBy: string;
    decisionReason?: string;
    bindingId?: string;
  }): VaultUseRequest | undefined {
    const decidedBy = input.decidedBy.trim();
    const decisionReason = input.decisionReason?.trim() || undefined;
    if (!decidedBy || decidedBy.length > 200) {
      throw new Error("Vault use request decision principal is invalid");
    }
    if (decisionReason && decisionReason.length > 1000) {
      throw new Error("Vault use request decision reason is too long");
    }
    if (input.status === "approved" && !input.bindingId?.trim()) {
      throw new Error("Approved vault use request requires a binding ID");
    }
    this.#expireUseRequests();
    const decidedAt = this.#now();
    this.#db
      .prepare(
        `UPDATE vault_use_requests
         SET status = ?, decided_at = ?, decided_by = ?, decision_reason = ?, binding_id = ?
         WHERE id = ? AND status = 'pending' AND expires_at > ?`,
      )
      .run(
        input.status,
        decidedAt,
        decidedBy,
        decisionReason ?? "",
        input.bindingId?.trim() ?? "",
        input.id,
        decidedAt,
      );
    return this.getUseRequest(input.id);
  }

  appendAudit(input: {
    itemId?: string;
    action: string;
    context: VaultAuthorizationContext;
    outcome: VaultAuditRecord["outcome"];
    detailCode?: string;
  }): VaultAuditRecord {
    const record: VaultAuditRecord = {
      id: randomUUID(),
      timestamp: this.#now(),
      itemId: input.itemId,
      action: input.action,
      principalType: input.context.principalType,
      principalId: input.context.principalId,
      consumer: input.context.consumer,
      outcome: input.outcome,
      detailCode: input.detailCode,
    };
    this.#db
      .prepare(
        `INSERT INTO vault_audit
          (id, timestamp, item_id, action, principal_type, principal_id, consumer, outcome, detail_code)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.timestamp,
        record.itemId ?? null,
        record.action,
        record.principalType,
        record.principalId,
        record.consumer,
        record.outcome,
        record.detailCode ?? null,
      );
    return record;
  }

  listAudit(limit = 100): VaultAuditRecord[] {
    const boundedLimit = Math.max(1, Math.min(Math.trunc(limit), 1000));
    const rows = this.#db
      // Break same-millisecond timestamp ties by insertion order (`rowid DESC`),
      // not random UUIDv4 `id DESC`, so fast sub-ms commits stay newest-first.
      .prepare("SELECT * FROM vault_audit ORDER BY timestamp DESC, rowid DESC LIMIT ?")
      .all(boundedLimit) as Array<{
      id: string;
      timestamp: number;
      item_id: string | null;
      action: string;
      principal_type: VaultAuthorizationContext["principalType"];
      principal_id: string;
      consumer: string;
      outcome: VaultAuditRecord["outcome"];
      detail_code: string | null;
    }>;
    return rows.map((row) => ({
      id: row.id,
      timestamp: row.timestamp,
      itemId: row.item_id ?? undefined,
      action: row.action,
      principalType: row.principal_type,
      principalId: row.principal_id,
      consumer: row.consumer,
      outcome: row.outcome,
      detailCode: row.detail_code ?? undefined,
    }));
  }

  /**
   * One step of the read-audit trim (`isVaultReadAudit` in types.ts): reads
   * the next `limit` audit rows older than `before`, oldest first, starting
   * after `after`, and deletes the read and resolve rows among them in one
   * short transaction. It walks the timestamp index by (timestamp, rowid), so
   * a row it keeps is read once per pass rather than once per batch, and a
   * batch with nothing to delete writes nothing (no commit, no checkpoint).
   * `next` is where the following batch starts, absent once no older row is
   * left.
   */
  trimReadAuditBatch(input: { after?: VaultAuditTrimCursor; before: number; limit: number }): {
    next?: VaultAuditTrimCursor;
    scanned: number;
    deleted: number;
  } {
    const limit = Math.max(1, Math.trunc(input.limit));
    const fromTimestamp = input.after?.timestamp ?? Number.MIN_SAFE_INTEGER;
    const afterRowid = input.after?.rowid ?? Number.MIN_SAFE_INTEGER;
    const rows = this.#db
      .prepare(
        `SELECT rowid AS row_id, timestamp, action, outcome FROM vault_audit
         WHERE timestamp >= ? AND timestamp < ? AND NOT (timestamp = ? AND rowid <= ?)
         ORDER BY timestamp, rowid
         LIMIT ?`,
      )
      .all(fromTimestamp, input.before, fromTimestamp, afterRowid, limit) as Array<{
      row_id: number;
      timestamp: number;
      action: string;
      outcome: string;
    }>;
    const doomed = rows.filter((row) => isVaultReadAudit(row.action, row.outcome)).map((row) => row.row_id);
    let deleted = 0;
    if (doomed.length > 0) {
      this.#db.exec("BEGIN IMMEDIATE");
      try {
        // The age and outcome again, inside the write: a row that is not the
        // one read above can never qualify, whatever happened in between.
        deleted = Number(
          this.#db
            .prepare(
              `DELETE FROM vault_audit
               WHERE rowid IN (SELECT value FROM json_each(?)) AND outcome = 'allowed' AND timestamp < ?`,
            )
            .run(JSON.stringify(doomed), input.before).changes,
        );
        this.#db.exec("COMMIT");
      } catch (error) {
        this.#db.exec("ROLLBACK");
        throw error;
      }
      // Copy this batch into the database file now, in a step as short as the
      // batch. Left to SQLite's own checkpoint, every few hundred batches one
      // commit copied about 8 MB of WAL and held the loop 135 to 800 ms; a
      // passive checkpoint never waits for a reader.
      this.#db.exec("PRAGMA wal_checkpoint(PASSIVE)");
    }
    const last = rows.at(-1);
    return {
      next: last && rows.length === limit ? { timestamp: last.timestamp, rowid: last.row_id } : undefined,
      scanned: rows.length,
      deleted,
    };
  }

  /**
   * Gives up to `maxPages` free pages back to the file system in one short
   * step, keeping `keepPages` for the rows still to come. Only a database in
   * incremental auto-vacuum can: every vault created since the audit trim,
   * and an older one once `convertToIncrementalAutoVacuum` has turned it
   * over. On any other this reports its mode and writes nothing.
   */
  reclaimFreePages(input: { maxPages: number; keepPages: number }): {
    autoVacuum: "none" | "full" | "incremental";
    freePages: number;
    reclaimedPages: number;
  } {
    const mode = (this.#db.prepare("PRAGMA auto_vacuum").get() as { auto_vacuum: number }).auto_vacuum;
    const autoVacuum = mode === 2 ? "incremental" : mode === 1 ? "full" : "none";
    const freePages = () =>
      (this.#db.prepare("PRAGMA freelist_count").get() as { freelist_count: number }).freelist_count;
    const before = freePages();
    const pages = Math.min(Math.max(0, Math.trunc(input.maxPages)), before - Math.max(0, Math.trunc(input.keepPages)));
    if (autoVacuum !== "incremental" || pages <= 0) {
      return { autoVacuum, freePages: before, reclaimedPages: 0 };
    }
    this.#db.exec(`PRAGMA incremental_vacuum(${pages})`);
    const after = freePages();
    return { autoVacuum, freePages: after, reclaimedPages: before - after };
  }

  /**
   * Turns a vault file made before incremental auto-vacuum over to it, once:
   * sets the mode and rewrites the file with one `VACUUM`, which gives its
   * free pages back to the file system. From then on `reclaimFreePages`
   * returns freed pages in steps. Only when the file is mostly free space and
   * its live content small enough for the rewrite to be short (`limits`):
   * `VACUUM` is one synchronous statement that holds the event loop and the
   * vault's write lock for its whole run. SQLite runs it as one transaction,
   * so a rewrite that fails or is interrupted leaves the file as it was. It
   * may renumber the rowids of tables without an INTEGER PRIMARY KEY; no vault
   * code keeps one across it (the trim's cursor lives inside one pass).
   */
  convertToIncrementalAutoVacuum(limits: {
    minFreeRatio: number;
    minFreeBytes: number;
    maxLiveBytes: number;
  }): VaultAutoVacuumConversion {
    const mode = (this.#db.prepare("PRAGMA auto_vacuum").get() as { auto_vacuum: number }).auto_vacuum;
    const before = this.#fileSize();
    if (mode !== 0) {
      return { status: "skipped", reason: mode === 2 ? "already_incremental" : "auto_vacuum_full", before };
    }
    if (before.freeBytes < limits.minFreeBytes || before.freeBytes < before.fileBytes * limits.minFreeRatio) {
      return { status: "skipped", reason: "too_little_free", before };
    }
    if (before.liveBytes > limits.maxLiveBytes) {
      return { status: "skipped", reason: "too_much_live", before };
    }
    const startedAt = performance.now();
    this.#db.exec("PRAGMA auto_vacuum = INCREMENTAL");
    this.#db.exec("VACUUM");
    // The rewrite sits in the WAL until a checkpoint copies it back and cuts
    // the file; a passive one never waits for a reader.
    this.#db.exec("PRAGMA wal_checkpoint(PASSIVE)");
    const durationMs = Math.round(performance.now() - startedAt);
    hardenDatabaseFiles(this.#dbPath);
    return { status: "converted", durationMs, before, after: this.#fileSize() };
  }

  #fileSize(): VaultFileSize {
    const pageSize = (this.#db.prepare("PRAGMA page_size").get() as { page_size: number }).page_size;
    const pages = (this.#db.prepare("PRAGMA page_count").get() as { page_count: number }).page_count;
    const free = (this.#db.prepare("PRAGMA freelist_count").get() as { freelist_count: number }).freelist_count;
    let diskBytes: number | undefined;
    if (this.#dbPath !== ":memory:") {
      diskBytes = 0;
      for (const file of [this.#dbPath, `${this.#dbPath}-wal`]) {
        try {
          diskBytes += fs.statSync(file).size;
        } catch {
          // No WAL yet.
        }
      }
    }
    return {
      fileBytes: pages * pageSize,
      freeBytes: free * pageSize,
      liveBytes: (pages - free) * pageSize,
      diskBytes,
    };
  }

  #loadOrCreateVaultId(): string {
    const row = this.#db.prepare("SELECT value FROM vault_metadata WHERE key = 'vault_id'").get() as
      | { value: string }
      | undefined;
    if (row?.value) {
      return row.value;
    }
    const itemCount = (this.#db.prepare("SELECT COUNT(*) AS count FROM vault_items").get() as { count: number }).count;
    if (itemCount > 0) {
      throw new VaultIntegrityError("Vault identity is missing");
    }
    const id = randomUUID();
    this.#db.prepare("INSERT INTO vault_metadata (key, value) VALUES ('vault_id', ?)").run(id);
    return id;
  }

  async #verifyProvider(): Promise<void> {
    if (this.#unlockState === "unlocked") {
      return;
    }
    if (!this.#keyProvider) {
      throw new VaultLockedError();
    }
    const row = this.#getSystemSecret(FINGERPRINT_KEY_NAME);
    if (!row) {
      if (this.countItems() > 0) {
        throw new VaultIntegrityError("Vault fingerprint key is missing");
      }
      this.#unlockState = "unlocked";
      return;
    }
    try {
      const value = await decryptVaultRecord({
        context: this.#systemContext(row.name, row.version),
        encrypted: encryptedFromRow(row),
        keyProvider: this.#keyProvider,
      });
      if (value.length !== 32) {
        throw new VaultIntegrityError("Vault fingerprint key is invalid");
      }
      this.#fingerprintKey = value;
      this.#unlockState = "unlocked";
    } catch (error) {
      this.#unlockState = "locked";
      if (error instanceof VaultIntegrityError) {
        throw error;
      }
      throw new VaultLockedError("Vault key could not authenticate stored data");
    }
  }

  async #requireUnlocked(): Promise<void> {
    if (this.#unlockState === "locked") {
      throw new VaultLockedError();
    }
    await this.#verifyProvider();
  }

  #requiredProvider(): VaultKeyProvider {
    if (!this.#keyProvider) {
      throw new VaultLockedError();
    }
    return this.#keyProvider;
  }

  async #getFingerprintKey(): Promise<Buffer> {
    if (this.#fingerprintKey) {
      return this.#fingerprintKey;
    }
    const pending = this.#fingerprintKeyPromise ?? this.#loadOrCreateFingerprintKey();
    this.#fingerprintKeyPromise = pending;
    try {
      return await pending;
    } finally {
      if (this.#fingerprintKeyPromise === pending) {
        this.#fingerprintKeyPromise = undefined;
      }
    }
  }

  async #loadOrCreateFingerprintKey(): Promise<Buffer> {
    const existing = this.#getSystemSecret(FINGERPRINT_KEY_NAME);
    if (existing) {
      await this.#verifyProvider();
      if (this.#fingerprintKey) {
        return this.#fingerprintKey;
      }
      throw new VaultIntegrityError("Vault fingerprint key is unavailable");
    }
    const value = randomBytes(32);
    const context = this.#systemContext(FINGERPRINT_KEY_NAME, 1);
    const encrypted = await encryptVaultRecord({
      context,
      plaintext: value,
      keyProvider: this.#requiredProvider(),
    });
    const now = this.#now();
    this.#withFullSynchronous(() => {
      this.#db
        .prepare(
          `INSERT INTO vault_system_secrets
            (name, version, payload_algorithm, nonce, authentication_tag, ciphertext,
             key_provider, key_id, key_algorithm, wrapped_key, created_at)
           VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          FINGERPRINT_KEY_NAME,
          encrypted.algorithm,
          encrypted.nonce,
          encrypted.authenticationTag,
          encrypted.ciphertext,
          encrypted.wrappedKey.provider,
          encrypted.wrappedKey.keyId,
          encrypted.wrappedKey.algorithm,
          encrypted.wrappedKey.data,
          now,
        );
    });
    this.#fingerprintKey = value;
    return value;
  }

  /**
   * Run a synchronous DB write under `PRAGMA synchronous = FULL` so secret
   * material, rotated OAuth/router credentials, and wrapped keys survive a
   * host power cut, then restore `NORMAL` for routine audit and grant writes.
   *
   * Must run outside any active transaction (SQLite forbids changing
   * `synchronous` inside a transaction) and without `await`, so nothing can
   * interleave while `FULL` is active.
   */
  #withFullSynchronous<T>(fn: () => T): T {
    const switched = this.#fullSyncDepth === 0;
    if (switched) {
      this.#db.exec("PRAGMA synchronous = FULL");
    }
    this.#fullSyncDepth += 1;
    try {
      return fn();
    } finally {
      this.#fullSyncDepth -= 1;
      if (switched) {
        this.#db.exec("PRAGMA synchronous = NORMAL");
      }
    }
  }

  #getSystemSecret(name: string): SystemSecretRow | undefined {
    return this.#db.prepare("SELECT * FROM vault_system_secrets WHERE name = ?").get(name) as
      | SystemSecretRow
      | undefined;
  }

  #getItemRow(id: string): ItemRow | undefined {
    return this.#db.prepare("SELECT * FROM vault_items WHERE id = ?").get(id) as ItemRow | undefined;
  }

  /**
   * Capability grants and requests.
   *
   * A capability has no item row, so these cannot ride `vault_grants` and
   * `vault_access_requests`: both of those declare `item_id ... REFERENCES
   * vault_items(id)` and the connection runs with `foreign_keys = ON`, so a
   * resource that is not an item is rejected at insert. Two additive tables
   * beside them keep the migration a pure `CREATE TABLE IF NOT EXISTS` rather
   * than a rebuild of the two most security-critical tables in the store. The
   * policy that decides them is NOT duplicated: `authorizeVaultCapability`
   * runs the same generic evaluator, with the same deny precedence and the
   * same principal matcher, as an item's grants do.
   */
  addCapabilityGrant(input: {
    capabilityId: VaultCapabilityId;
    principalType: VaultPrincipalType;
    principalId?: string;
    projectId?: string;
    effect?: "allow" | "deny";
    createdBy?: VaultActorRef;
    expiresAt?: number;
  }): VaultCapabilityGrant {
    const grant = this.#buildCapabilityGrant(input);
    this.#writeCapabilityGrantRow(grant);
    return grant;
  }

  #buildCapabilityGrant(input: {
    capabilityId: VaultCapabilityId;
    principalType: VaultPrincipalType;
    principalId?: string;
    projectId?: string;
    effect?: "allow" | "deny";
    createdBy?: VaultActorRef;
    expiresAt?: number;
  }): VaultCapabilityGrant {
    if (!isVaultCapabilityId(input.capabilityId)) {
      throw new Error("Vault capability is unknown");
    }
    const principal = normalizeActor({
      principalType: input.principalType,
      principalId: input.principalId,
      projectId: input.projectId,
    });
    const createdBy = normalizeActor(input.createdBy ?? { principalType: "operator", principalId: "operator-ui" });
    const effect = input.effect ?? "allow";
    if (effect !== "allow" && effect !== "deny") {
      throw new Error("Vault capability grant effect is invalid");
    }
    return {
      id: randomUUID(),
      capabilityId: input.capabilityId,
      principalType: principal.principalType,
      principalId: principal.principalId,
      projectId: principal.projectId,
      effect,
      createdBy,
      createdAt: this.#now(),
      expiresAt: input.expiresAt,
    };
  }

  /** Write a capability grant. Opens NO transaction, so an approval can wrap both. */
  #writeCapabilityGrantRow(grant: VaultCapabilityGrant): void {
    this.#db
      .prepare(
        `INSERT INTO vault_capability_grants
          (id, capability_id, principal_type, principal_id, project_id, effect,
           created_by_type, created_by_id, created_by_project_id, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        grant.id,
        grant.capabilityId,
        grant.principalType,
        grant.principalId ?? "",
        grant.projectId ?? "",
        grant.effect,
        grant.createdBy.principalType,
        grant.createdBy.principalId ?? "",
        grant.createdBy.projectId ?? "",
        grant.createdAt,
        grant.expiresAt ?? null,
      );
  }

  getCapabilityGrant(id: string): VaultCapabilityGrant | undefined {
    const row = this.#db.prepare("SELECT * FROM vault_capability_grants WHERE id = ?").get(id) as
      | CapabilityGrantRow
      | undefined;
    return row ? this.#capabilityGrantFromRow(row) : undefined;
  }

  listCapabilityGrants(capabilityId?: VaultCapabilityId): VaultCapabilityGrant[] {
    const rows = (
      capabilityId
        ? this.#db
            .prepare("SELECT * FROM vault_capability_grants WHERE capability_id = ? ORDER BY created_at, id")
            .all(capabilityId)
        : this.#db.prepare("SELECT * FROM vault_capability_grants ORDER BY created_at, id").all()
    ) as CapabilityGrantRow[];
    return rows.map((row) => this.#capabilityGrantFromRow(row));
  }

  removeCapabilityGrant(id: string): boolean {
    return this.#db.prepare("DELETE FROM vault_capability_grants WHERE id = ?").run(id).changes === 1;
  }

  addCapabilityRequest(input: {
    capabilityId: VaultCapabilityId;
    requester: VaultActorRef;
    target: VaultActorRef;
    reason?: string;
    expiresAt: number;
    /** Chat to resume on a decision. Internal; never returned to callers. */
    sessionKey?: string;
  }): VaultCapabilityRequest {
    if (!isVaultCapabilityId(input.capabilityId)) {
      throw new Error("Vault capability is unknown");
    }
    const requester = normalizeActor(input.requester);
    const target = normalizeActor(input.target);
    if (!requester.principalId) {
      throw new Error("Vault capability requester requires an ID");
    }
    if (!target.principalId || !target.projectId) {
      throw new Error("Vault capability request target requires an ID and a project");
    }
    const reason = input.reason?.trim() || undefined;
    if (reason && reason.length > 1000) {
      throw new Error("Vault capability request reason is too long");
    }
    const now = this.#now();
    if (!Number.isSafeInteger(input.expiresAt) || input.expiresAt <= now) {
      throw new Error("Vault capability request expiry must be in the future");
    }
    const request: VaultCapabilityRequest = {
      id: randomUUID(),
      capabilityId: input.capabilityId,
      requester,
      target,
      effect: "allow",
      reason,
      status: "pending",
      createdAt: now,
      expiresAt: input.expiresAt,
    };
    this.#db
      .prepare(
        `INSERT INTO vault_capability_requests
          (id, capability_id, requester_type, requester_id, requester_project_id,
           target_type, target_id, target_project_id, effect, reason, status,
           session_key, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'allow', ?, 'pending', ?, ?, ?)`,
      )
      .run(
        request.id,
        request.capabilityId,
        request.requester.principalType,
        request.requester.principalId ?? "",
        request.requester.projectId ?? "",
        request.target.principalType,
        request.target.principalId ?? "",
        request.target.projectId ?? "",
        request.reason ?? "",
        input.sessionKey?.trim() || "",
        request.createdAt,
        request.expiresAt,
      );
    return request;
  }

  getCapabilityRequest(id: string): VaultCapabilityRequest | undefined {
    this.#expireCapabilityRequests();
    const row = this.#db.prepare("SELECT * FROM vault_capability_requests WHERE id = ?").get(id) as
      | CapabilityRequestRow
      | undefined;
    return row ? this.#capabilityRequestFromRow(row) : undefined;
  }

  /** Internal routing only, exactly as the item path's session key is. */
  getCapabilityRequestSessionKey(id: string): string | undefined {
    const row = this.#db.prepare("SELECT session_key FROM vault_capability_requests WHERE id = ?").get(id) as
      | { session_key: string }
      | undefined;
    return row?.session_key || undefined;
  }

  setCapabilityRequestSessionKey(id: string, sessionKey: string): void {
    this.#db.prepare("UPDATE vault_capability_requests SET session_key = ? WHERE id = ?").run(sessionKey.trim(), id);
  }

  listCapabilityRequests(
    options: {
      capabilityId?: VaultCapabilityId;
      requesterProjectId?: string;
      status?: VaultAccessRequestStatus;
    } = {},
  ): VaultCapabilityRequest[] {
    this.#expireCapabilityRequests();
    const where: string[] = [];
    const values: string[] = [];
    if (options.capabilityId) {
      where.push("capability_id = ?");
      values.push(options.capabilityId);
    }
    if (options.requesterProjectId !== undefined) {
      where.push("requester_project_id = ?");
      values.push(options.requesterProjectId);
    }
    if (options.status) {
      where.push("status = ?");
      values.push(options.status);
    }
    const rows = this.#db
      .prepare(
        `SELECT * FROM vault_capability_requests${where.length ? ` WHERE ${where.join(" AND ")}` : ""}
         ORDER BY created_at DESC, id DESC`,
      )
      .all(...values) as CapabilityRequestRow[];
    return rows.map((row) => this.#capabilityRequestFromRow(row));
  }

  /**
   * Approve a capability request AND write the grant it authorises in one
   * transaction, for the reason the item path does it (#603): a failure between
   * the two halves must never leave a live grant against a row the Vault UI
   * still shows as pending. Returns undefined when the request was no longer
   * pending, and in that case nothing is written.
   */
  approveCapabilityRequest(input: {
    id: string;
    decidedBy: VaultActorRef;
    decisionReason?: string;
    /** Test seam: run between the request update and the grant write. */
    onBeforeGrantForTests?: () => void;
  }): { request: VaultCapabilityRequest; grant: VaultCapabilityGrant } | undefined {
    const actor = normalizeActor(input.decidedBy);
    if (!actor.principalId) {
      throw new Error("Vault capability decision requires an actor ID");
    }
    const reason = input.decisionReason?.trim() || undefined;
    if (reason && reason.length > 1000) {
      throw new Error("Vault capability decision is too long");
    }
    this.#expireCapabilityRequests();
    const existing = this.getCapabilityRequest(input.id);
    if (!existing || existing.status !== "pending") {
      return undefined;
    }
    const grant = this.#buildCapabilityGrant({
      capabilityId: existing.capabilityId,
      principalType: existing.target.principalType,
      principalId: existing.target.principalId,
      projectId: existing.target.projectId,
      effect: existing.effect,
      createdBy: actor,
    });
    const decidedAt = this.#now();
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = this.#db
        .prepare(
          `UPDATE vault_capability_requests
           SET status = 'approved', decided_at = ?, decided_by_type = ?, decided_by_id = ?,
               decided_by_project_id = ?, decision_reason = ?, grant_id = ?
           WHERE id = ? AND status = 'pending' AND expires_at > ?`,
        )
        .run(
          decidedAt,
          actor.principalType,
          actor.principalId ?? "",
          actor.projectId ?? "",
          reason ?? "",
          grant.id,
          input.id,
          decidedAt,
        );
      if (result.changes !== 1) {
        this.#db.exec("ROLLBACK");
        return undefined;
      }
      input.onBeforeGrantForTests?.();
      this.#writeCapabilityGrantRow(grant);
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
    const request = this.getCapabilityRequest(input.id);
    return request ? { request, grant } : undefined;
  }

  decideCapabilityRequest(input: {
    id: string;
    status: "denied" | "cancelled";
    decidedBy: VaultActorRef;
    decisionReason?: string;
  }): VaultCapabilityRequest | undefined {
    const actor = normalizeActor(input.decidedBy);
    if (!actor.principalId) {
      throw new Error("Vault capability decision requires an actor ID");
    }
    const reason = input.decisionReason?.trim() || undefined;
    if (reason && reason.length > 1000) {
      throw new Error("Vault capability decision is too long");
    }
    this.#expireCapabilityRequests();
    const request = this.getCapabilityRequest(input.id);
    if (!request || request.status !== "pending") {
      return request;
    }
    const decidedAt = this.#now();
    this.#db
      .prepare(
        `UPDATE vault_capability_requests
         SET status = ?, decided_at = ?, decided_by_type = ?, decided_by_id = ?,
             decided_by_project_id = ?, decision_reason = ?
         WHERE id = ? AND status = 'pending' AND expires_at > ?`,
      )
      .run(
        input.status,
        decidedAt,
        actor.principalType,
        actor.principalId ?? "",
        actor.projectId ?? "",
        reason ?? "",
        input.id,
        decidedAt,
      );
    return this.getCapabilityRequest(input.id);
  }

  #expireCapabilityRequests(): void {
    this.#db
      .prepare(
        `UPDATE vault_capability_requests SET status = 'expired'
         WHERE status = 'pending' AND expires_at <= ?`,
      )
      .run(this.#now());
  }

  #capabilityGrantFromRow(row: CapabilityGrantRow): VaultCapabilityGrant {
    return {
      id: row.id,
      capabilityId: row.capability_id as VaultCapabilityId,
      principalType: row.principal_type as VaultPrincipalType,
      principalId: row.principal_id || undefined,
      projectId: row.project_id || undefined,
      effect: row.effect === "deny" ? "deny" : "allow",
      createdBy: {
        principalType: row.created_by_type as VaultPrincipalType,
        principalId: row.created_by_id || undefined,
        projectId: row.created_by_project_id || undefined,
      },
      createdAt: row.created_at,
      expiresAt: row.expires_at ?? undefined,
    };
  }

  #capabilityRequestFromRow(row: CapabilityRequestRow): VaultCapabilityRequest {
    return {
      id: row.id,
      capabilityId: row.capability_id as VaultCapabilityId,
      requester: {
        principalType: row.requester_type as VaultPrincipalType,
        principalId: row.requester_id || undefined,
        projectId: row.requester_project_id || undefined,
      },
      target: {
        principalType: row.target_type as VaultPrincipalType,
        principalId: row.target_id || undefined,
        projectId: row.target_project_id || undefined,
      },
      effect: row.effect === "deny" ? "deny" : "allow",
      reason: row.reason || undefined,
      status: row.status as VaultAccessRequestStatus,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      decidedAt: row.decided_at ?? undefined,
      decidedBy: row.decided_by_type
        ? {
            principalType: row.decided_by_type as VaultPrincipalType,
            principalId: row.decided_by_id || undefined,
            projectId: row.decided_by_project_id || undefined,
          }
        : undefined,
      decisionReason: row.decision_reason || undefined,
      grantId: row.grant_id || undefined,
    };
  }

  #grantFromRow(row: GrantRow): VaultGrant {
    return {
      id: row.id,
      itemId: row.item_id,
      principalType: row.principal_type as VaultPrincipalType,
      // A grant an older build made to a renamed provider's integration
      // reads as that provider's grant now (ruling 45); the row is not rewritten.
      principalId:
        (row.principal_type === "integration" ? normalizeLegacyVaultPrincipalId(row.principal_id) : row.principal_id) ||
        undefined,
      projectId: row.project_id || undefined,
      effect: row.effect === "deny" ? "deny" : "allow",
      actions: JSON.parse(row.actions_json) as VaultAction[],
      createdBy: {
        principalType: row.created_by_type as VaultPrincipalType,
        principalId: row.created_by_id || undefined,
        projectId: row.created_by_project_id || undefined,
      },
      createdAt: row.created_at,
      expiresAt: row.expires_at ?? undefined,
    };
  }

  #accessRequestFromRow(row: AccessRequestRow): VaultAccessRequest {
    return {
      id: row.id,
      itemId: row.item_id,
      requester: {
        principalType: row.requester_type as VaultPrincipalType,
        principalId: row.requester_id || undefined,
        projectId: row.requester_project_id || undefined,
      },
      target: {
        principalType: row.target_type as VaultPrincipalType,
        principalId: row.target_id || undefined,
        projectId: row.target_project_id || undefined,
      },
      effect: row.effect === "deny" ? "deny" : "allow",
      actions: JSON.parse(row.actions_json) as VaultAction[],
      reason: row.reason || undefined,
      status: row.status as VaultAccessRequestStatus,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      decidedAt: row.decided_at ?? undefined,
      decidedBy: row.decided_by_type
        ? {
            principalType: row.decided_by_type as VaultPrincipalType,
            principalId: row.decided_by_id || undefined,
            projectId: row.decided_by_project_id || undefined,
          }
        : undefined,
      decisionReason: row.decision_reason || undefined,
      grantId: row.grant_id || undefined,
    };
  }

  #accessEventFromRow(row: AccessEventRow): VaultAccessEvent {
    return {
      id: row.id,
      itemId: row.item_id,
      type: row.event_type as VaultAccessEventType,
      actor: {
        principalType: row.actor_type as VaultPrincipalType,
        principalId: row.actor_id || undefined,
        projectId: row.actor_project_id || undefined,
      },
      target: row.target_type
        ? {
            principalType: row.target_type as VaultPrincipalType,
            principalId: row.target_id || undefined,
            projectId: row.target_project_id || undefined,
          }
        : undefined,
      effect: row.effect === "allow" || row.effect === "deny" ? row.effect : undefined,
      actions: row.actions_json ? (JSON.parse(row.actions_json) as VaultAction[]) : undefined,
      requestId: row.request_id || undefined,
      grantId: row.grant_id || undefined,
      timestamp: row.timestamp,
      detail: row.detail || undefined,
    };
  }

  #appendAccessEvent(input: {
    itemId: string;
    type: VaultAccessEventType;
    actor: VaultActorRef;
    target?: VaultActorRef;
    effect?: "allow" | "deny";
    actions?: VaultAction[];
    requestId?: string;
    grantId?: string;
    detail?: string;
  }): VaultAccessEvent {
    const actor = normalizeActor(input.actor);
    const target = input.target ? normalizeActor(input.target) : undefined;
    const detail = input.detail?.trim() || undefined;
    const event: VaultAccessEvent = {
      id: randomUUID(),
      itemId: input.itemId,
      type: input.type,
      actor,
      target,
      effect: input.effect,
      actions: input.actions ? [...input.actions] : undefined,
      requestId: input.requestId?.trim() || undefined,
      grantId: input.grantId?.trim() || undefined,
      timestamp: this.#now(),
      detail,
    };
    this.#db
      .prepare(
        `INSERT INTO vault_access_events
          (id, item_id, event_type, actor_type, actor_id, actor_project_id, target_type,
           target_id, target_project_id, effect, actions_json, request_id, grant_id, timestamp,
           detail)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.id,
        event.itemId,
        event.type,
        event.actor.principalType,
        event.actor.principalId ?? "",
        event.actor.projectId ?? "",
        event.target?.principalType ?? "",
        event.target?.principalId ?? "",
        event.target?.projectId ?? "",
        event.effect ?? "",
        JSON.stringify(event.actions ?? []),
        event.requestId ?? "",
        event.grantId ?? "",
        event.timestamp,
        event.detail ?? "",
      );
    return event;
  }

  #expireAccessRequests(): void {
    this.#db
      .prepare(
        `UPDATE vault_access_requests SET status = 'expired'
         WHERE status = 'pending' AND expires_at <= ?`,
      )
      .run(this.#now());
  }

  #bindingFromRow(row: UseBindingRow): VaultUseBinding {
    return {
      id: row.id,
      itemId: row.item_id,
      createdItemVersion: row.created_item_version,
      policyEpoch: row.policy_epoch,
      revision: row.revision,
      projectId: row.project_id || undefined,
      principalType: row.principal_type as VaultPrincipalType,
      principalId: row.principal_id || undefined,
      consumer: row.consumer,
      purpose: row.purpose,
      policy: normalizeVaultUsePolicy(JSON.parse(row.policy_json) as VaultUsePolicy),
      limits: normalizeVaultUseLimits(JSON.parse(row.limits_json) as Partial<VaultUseLimits>),
      idleTimeoutMs: row.idle_timeout_ms,
      absoluteTimeoutMs: row.absolute_timeout_ms,
      createdAt: row.created_at,
      expiresAt: row.expires_at ?? undefined,
      lastUsedAt: row.last_used_at ?? undefined,
      revokedAt: row.revoked_at ?? undefined,
      revokedReason: (row.revoked_reason as VaultUseBindingRevokedReason | null) ?? undefined,
    };
  }

  #requestFromRow(row: UseRequestRow): VaultUseRequest {
    return {
      id: row.id,
      itemId: row.item_id,
      projectId: row.project_id || undefined,
      principalType: row.principal_type as VaultPrincipalType,
      principalId: row.principal_id || undefined,
      agentId: row.agent_id || undefined,
      consumer: row.consumer,
      purpose: row.purpose,
      policy: normalizeVaultUsePolicy(JSON.parse(row.policy_json) as VaultUsePolicy),
      limits: normalizeVaultUseLimits(JSON.parse(row.limits_json) as Partial<VaultUseLimits>),
      idleTimeoutMs: row.idle_timeout_ms,
      absoluteTimeoutMs: row.absolute_timeout_ms,
      status: row.status as VaultUseRequestStatus,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      decidedAt: row.decided_at ?? undefined,
      decidedBy: row.decided_by || undefined,
      decisionReason: row.decision_reason || undefined,
      bindingId: row.binding_id || undefined,
    };
  }

  #expireUseRequests(): void {
    this.#db
      .prepare(
        `UPDATE vault_use_requests
         SET status = 'expired'
         WHERE status = 'pending' AND expires_at <= ?`,
      )
      .run(this.#now());
  }

  async #readPayload(
    id: string,
    version: number,
  ): Promise<{ metadata: VaultItemMetadata; material: Buffer; fingerprint: string }> {
    const row = this.#db.prepare("SELECT * FROM vault_versions WHERE item_id = ? AND version = ?").get(id, version) as
      | VersionRow
      | undefined;
    if (!row) {
      throw new VaultIntegrityError("Vault item version is missing");
    }
    try {
      const plaintext = await decryptVaultRecord({
        context: this.#itemContext(id, version),
        encrypted: encryptedFromRow(row),
        keyProvider: this.#requiredProvider(),
      });
      const parsed = JSON.parse(plaintext.toString("utf8")) as SerializedItem;
      return {
        metadata: normalizeMetadata(parsed.metadata),
        material: Buffer.from(parsed.material, "base64"),
        fingerprint: row.fingerprint,
      };
    } catch (error) {
      throw new VaultIntegrityError("Vault item integrity check failed", { cause: error });
    }
  }

  async #encryptItem(
    id: string,
    version: number,
    metadata: VaultItemMetadata,
    material: Buffer,
  ): Promise<EncryptedVaultRecord> {
    const plaintext = Buffer.from(
      JSON.stringify({ metadata, material: material.toString("base64") } satisfies SerializedItem),
    );
    try {
      return await encryptVaultRecord({
        context: this.#itemContext(id, version),
        plaintext,
        keyProvider: this.#requiredProvider(),
      });
    } finally {
      plaintext.fill(0);
    }
  }

  #insertVersion(id: string, version: number, encrypted: EncryptedVaultRecord, fingerprint: string, now: number): void {
    this.#db
      .prepare(
        `INSERT INTO vault_versions
          (item_id, version, payload_algorithm, nonce, authentication_tag, ciphertext,
           key_provider, key_id, key_algorithm, wrapped_key, fingerprint, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        version,
        encrypted.algorithm,
        encrypted.nonce,
        encrypted.authenticationTag,
        encrypted.ciphertext,
        encrypted.wrappedKey.provider,
        encrypted.wrappedKey.keyId,
        encrypted.wrappedKey.algorithm,
        encrypted.wrappedKey.data,
        fingerprint,
        now,
      );
  }

  #storedItem(row: ItemRow, metadata: VaultItemMetadata, materialFingerprint: string): VaultStoredItem {
    return {
      id: row.id,
      projectId: row.project_id ?? undefined,
      accessMode: row.access_mode as VaultAccessMode,
      creator: {
        principalType: row.creator_type as VaultPrincipalType,
        principalId: row.creator_id || undefined,
        projectId: row.creator_project_id || undefined,
      },
      status: row.status as VaultStoredItem["status"],
      currentVersion: row.current_version,
      materialFingerprint,
      policyEpoch: row.policy_epoch,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      expiresAt: row.expires_at ?? undefined,
      metadata,
    };
  }

  #bumpPolicyEpoch(itemId: string): number {
    const result = this.#db.prepare("UPDATE vault_items SET policy_epoch = policy_epoch + 1 WHERE id = ?").run(itemId);
    if (result.changes !== 1) {
      throw new Error("Vault item not found");
    }
    return (
      this.#db.prepare("SELECT policy_epoch FROM vault_items WHERE id = ?").get(itemId) as {
        policy_epoch: number;
      }
    ).policy_epoch;
  }

  #migrationId(value: string): string {
    const id = value.trim();
    if (!/^[a-z0-9][a-z0-9._-]{0,127}$/u.test(id)) {
      throw new Error("Vault migration ID is invalid");
    }
    return id;
  }

  #migrationOwner(value: string): string {
    const owner = value.trim();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u.test(owner)) {
      throw new Error("Vault migration owner is invalid");
    }
    return owner;
  }

  #validateMaterial(value: Uint8Array): Buffer {
    const material = Buffer.from(value);
    if (material.length > MAX_VAULT_MATERIAL_BYTES) {
      throw new Error("Vault material exceeds the size limit");
    }
    return material;
  }

  #itemContext(id: string, version: number): VaultRecordContext {
    return { vaultId: this.#vaultId, recordType: "item", recordId: id, version };
  }

  #systemContext(name: string, version: number): VaultRecordContext {
    return { vaultId: this.#vaultId, recordType: "system", recordId: name, version };
  }
}
