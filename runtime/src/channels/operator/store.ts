/**
 * Operator channel configuration backed by the primary operator contact card
 * (`contacts` + `contact_channels` + `operator_channel_routing` in
 * `orchestration.db`, D1 / N-05).
 *
 * Legacy `operator.json` is read AT MOST ONCE by `migrateOperatorJsonToContactCard`
 * (never written, moved, or deleted, so a rollback to an older image still
 * routes from `operator.json`). After migration, nothing reads `operator.json`
 * for routing or targets: `readOperatorChannelConfig` and
 * `writeOperatorChannelConfig` read and write the primary operator contact card
 * and `operator_channel_routing` (which N-06 reads to seed the `Current` mode).
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { playerOneConfigHomePath, playerOneStatePath } from "../../canon/paths.js";
import { AGENT_CARD_CHANNEL } from "../../flowdown/runtime/agent-card-names.js";
import { emitContactsChanged } from "../../flowdown/runtime/contact-events.js";
import { getPrimaryContact, MAIN_LIST_ID, OPERATOR_VERIFIER } from "../../flowdown/runtime/contacts.js";
import { ensureOperatorCard } from "../../flowdown/runtime/operator-card.js";
import {
  buildCurrentModeRouting,
  contactRowToNotificationTarget,
  emitContactModesChanged,
  extractNotificationTargetFields,
  getNotificationChannel,
  normalizeNotificationAddress,
  normalizeNotificationChannelId,
  normalizeTargetMetadata,
  SELF_REGISTERED_CHANNEL_ADDRESS,
  type NotificationChannelCapabilities,
} from "../../notifications/index.js";
import { getOrchestrationDb as getDb, sqlParams } from "../../player-one-db/orchestration-store.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { textFromUnknown } from "../../shared/unknown-text.js";
import { normalizeStoredInboxHoldSettings, type InboxHoldSettings } from "./held-questions.js";

export type OperatorChannelConfigDocument = {
  channels?: unknown;
  routing?: Record<string, string[]>;
  inboxHoldMinutes?: number;
  inboxHoldMaxMinutes?: number;
};

type CachedInboxHoldSettings = {
  db: ReturnType<typeof getDb>;
  settings: InboxHoldSettings;
};

const HOLD_SETTINGS_CACHE_KEY = Symbol.for("player-one.operator-channel.hold-settings-cache");
const holdSettingsCache = resolveGlobalSingleton<{ entry: CachedInboxHoldSettings | null }>(
  HOLD_SETTINGS_CACHE_KEY,
  () => ({ entry: null }),
);

function readInboxHoldSettingsFromDb(db: ReturnType<typeof getDb>, contactId: string): InboxHoldSettings {
  const row = db
    .prepare("SELECT inboxHoldMinutes, inboxHoldMaxMinutes FROM operator_channel_routing WHERE contactId = ?")
    .get(contactId) as { inboxHoldMinutes?: number | null; inboxHoldMaxMinutes?: number | null } | undefined;
  return normalizeStoredInboxHoldSettings(row);
}

/**
 * Read the effective live-question hold settings (`inboxHoldMinutes`,
 * `inboxHoldMaxMinutes`) with a DB-handle-keyed process cache so per-turn
 * participation updates perform zero extra reads on the hot path.
 */
export function readInboxHoldSettings(): InboxHoldSettings {
  const db = getDb();
  const cached = holdSettingsCache.entry;
  if (cached && cached.db === db) {
    return cached.settings;
  }
  const card = getPrimaryContact({ listId: MAIN_LIST_ID }, "operator");
  const settings = card ? readInboxHoldSettingsFromDb(db, card.id) : normalizeStoredInboxHoldSettings();
  holdSettingsCache.entry = { db, settings };
  return settings;
}

/** Invalidate the cached hold settings (used after config writes or in tests). */
export function resetInboxHoldSettingsCache(): void {
  holdSettingsCache.entry = null;
}

export type UnverifiedOperatorChannelRow = {
  readonly id: string;
  readonly channel: string;
  readonly address: string;
  readonly account: string | null;
  readonly label: string | null;
  readonly verified: boolean;
  readonly verifiedBy: string | null;
  readonly carriesRouting: boolean;
};

export type OperatorChannelConfigPaths = {
  canonical: string;
  legacy: string;
};

export type OperatorJsonMigrationResult = {
  readonly contactId: string;
  readonly alreadyMigrated: boolean;
  readonly addedChannels: number;
  readonly updatedChannels: number;
  readonly skippedCollisions: number;
  readonly routingTiers: number;
};

/**
 * Thrown when legacy `operator.json` exists on disk but cannot be read or
 * parsed (and no valid fallback exists) during one-time migration, or when
 * stored `operator_channel_routing.routing` JSON is corrupt.
 *
 * `readMigratedOperatorRouting` lets this throw (so N-06 never seeds an empty
 * mode), while `setup.ts`'s delivery-path config reader catches it, logs
 * loudly, and falls back to in-app delivery only so D5 holds.
 */
export class OperatorConfigMigrationReadError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "OperatorConfigMigrationReadError";
  }
}

const SELF_REGISTERED_LEGACY_CHANNELS = new Set(["in-app", "push"]);

export function resolveOperatorChannelConfigPaths(): OperatorChannelConfigPaths {
  return {
    canonical: playerOneStatePath("operator.json"),
    legacy: playerOneConfigHomePath("operator.json"),
  };
}

type ParsedDocument =
  | { status: "valid"; document: OperatorChannelConfigDocument }
  | { status: "missing" }
  | { status: "error"; error: Error };

function parseDocument(file: string): ParsedDocument {
  try {
    const raw = fs.readFileSync(file, "utf8");
    if (!raw.trim()) {
      return { status: "error", error: new Error(`operator config file is empty: ${file}`) };
    }
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? { status: "valid", document: parsed as OperatorChannelConfigDocument }
      : { status: "error", error: new Error(`operator config file is not a JSON object: ${file}`) };
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      return { status: "missing" };
    }
    return {
      status: "error",
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }
}

/**
 * Read the legacy `operator.json` document strictly read-only. Checks the
 * canonical state copy first, falling back to the historical config-home copy
 * when canonical is missing or malformed. Returns `{}` if neither copy is
 * readable. Never writes, moves, or deletes either file.
 */
export function readLegacyOperatorJsonDocument(
  paths: OperatorChannelConfigPaths = resolveOperatorChannelConfigPaths(),
): OperatorChannelConfigDocument {
  const canonical = parseDocument(paths.canonical);
  if (canonical.status === "valid") {
    return canonical.document;
  }
  const legacy = parseDocument(paths.legacy);
  if (legacy.status === "valid") {
    return legacy.document;
  }
  return {};
}

/**
 * Strict read of legacy `operator.json` for migration (P2-2): returns `{}` only
 * when both canonical and historical files are absent (`ENOENT`). If a file
 * exists on disk but fails to read or parse and no valid fallback exists,
 * throws so the migration does not permanently freeze empty routing.
 */
function readLegacyOperatorJsonDocumentStrict(
  paths: OperatorChannelConfigPaths = resolveOperatorChannelConfigPaths(),
): OperatorChannelConfigDocument {
  const canonical = parseDocument(paths.canonical);
  if (canonical.status === "valid") {
    return canonical.document;
  }
  const legacy = parseDocument(paths.legacy);
  if (legacy.status === "valid") {
    return legacy.document;
  }
  if (canonical.status === "error") {
    throw new OperatorConfigMigrationReadError(
      `failed to read legacy operator config (${paths.canonical}): ${canonical.error.message}`,
      { cause: canonical.error },
    );
  }
  if (legacy.status === "error") {
    throw new OperatorConfigMigrationReadError(
      `failed to read legacy operator config (${paths.legacy}): ${legacy.error.message}`,
      { cause: legacy.error },
    );
  }
  return {};
}

function normaliseRawChannels(raw: unknown): Record<string, Array<Record<string, string>>> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const out: Record<string, Array<Record<string, string>>> = {};
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    const items = Array.isArray(value) ? value : value && typeof value === "object" ? [value] : [];
    const targets: Array<Record<string, string>> = [];
    for (const item of items) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        continue;
      }
      const target: Record<string, string> = {};
      for (const [k, v] of Object.entries(item as Record<string, unknown>)) {
        if (typeof v === "string") {
          target[k] = v;
        } else if (v != null) {
          target[k] = textFromUnknown(v);
        }
      }
      targets.push(target);
    }
    if (targets.length > 0) {
      out[id] = targets;
    }
  }
  return out;
}

function normaliseRoutingMap(raw: unknown): Record<string, string[]> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const out: Record<string, string[]> = {};
  for (const [tier, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(value)) {
      continue;
    }
    const seen = new Set<string>();
    const list: string[] = [];
    for (const item of value) {
      if (typeof item !== "string") {
        continue;
      }
      const normalized = normalizeNotificationChannelId(item);
      if (normalized && !seen.has(normalized)) {
        seen.add(normalized);
        list.push(normalized);
      }
    }
    out[tier] = list;
  }
  return out;
}

function readChannelAddressingCapabilities(
  channelId: string,
): Pick<NotificationChannelCapabilities, "addressing"> | null {
  const registered = getNotificationChannel(channelId);
  if (!registered) {
    return null;
  }
  try {
    return registered.declare();
  } catch {
    return null;
  }
}

function isSelfRegisteredChannelId(channelId: string): boolean {
  if (SELF_REGISTERED_LEGACY_CHANNELS.has(channelId)) {
    return true;
  }
  return readChannelAddressingCapabilities(channelId)?.addressing.kind === "self-registered";
}

/**
 * True when a persisted `contact_channels` row was vouched for by the operator
 * (`verified = 1` and `verifiedBy = "operator"`). Only operator-owned rows
 * count as operator identities (exec approval, reply-settles-request, delivery
 * targets) and only operator-owned rows may be removed by legacy config writers
 * (`operator_channel_config` / `operator.setConfig`).
 */
function isOperatorOwnedRow(row: Pick<PersistedRow, "verified" | "verifiedBy">): boolean {
  return Number(row.verified) === 1 && row.verifiedBy === OPERATOR_VERIFIER;
}

function safeParseJsonObject(raw: unknown): Record<string, string> | null {
  if (typeof raw !== "string" || !raw.trim()) {
    return null;
  }
  try {
    return normalizeTargetMetadata(JSON.parse(raw)) ?? null;
  } catch {
    return null;
  }
}

function serializeMetadata(meta: Record<string, string> | null): string | null {
  const cleaned = normalizeTargetMetadata(meta);
  return cleaned ? JSON.stringify(cleaned) : null;
}

function shallowEqualRecord(a: Record<string, string> | null, b: Record<string, string> | null): boolean {
  if (!a && !b) {
    return true;
  }
  if (!a || !b) {
    return false;
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) {
    return false;
  }
  return keysA.every((k) => a[k] === b[k]);
}

type PersistedRow = {
  id: string;
  channel: string;
  account: string | null;
  address: string;
  label: string | null;
  targetMetadata: string | null;
  position: number | null;
  verified: number;
  verifiedBy: string | null;
  verifiedAt: string | null;
};

/** True when `operator_channel_routing` already holds the migrated record for the primary operator card. */
export function hasMigratedOperatorRouting(): boolean {
  const card = getPrimaryContact({ listId: MAIN_LIST_ID }, "operator");
  if (!card) {
    return false;
  }
  const row = getDb().prepare("SELECT 1 FROM operator_channel_routing WHERE contactId = ? LIMIT 1").get(card.id);
  return Boolean(row);
}

/**
 * One-time, idempotent migration of `operator.json` onto the primary operator
 * contact card (`contact_channels` + `operator_channel_routing`).
 *
 * - Safe to call multiple times: once `operator_channel_routing` has a row for
 *   the primary operator card, returns immediately without reading `operator.json`.
 * - Strictly read-only on `operator.json`: never writes, moves, or deletes it.
 * - Merges matching `(contactId, channel, normalizedAddress)` rows in place:
 *   upgrades `verified = 1`, `verifiedBy = "operator"`, preserves existing
 *   `account` when `operator.json` omits it, and applies `label`/`targetMetadata`.
 * - Leaves non-matching pre-existing rows on the card untouched (preserving
 *   their verification state and position).
 */
export function migrateOperatorJsonToContactCard(
  paths: OperatorChannelConfigPaths = resolveOperatorChannelConfigPaths(),
): OperatorJsonMigrationResult {
  const card = ensureOperatorCard();
  const db = getDb();
  const already = db.prepare("SELECT 1 FROM operator_channel_routing WHERE contactId = ? LIMIT 1").get(card.id);
  if (already) {
    return {
      contactId: card.id,
      alreadyMigrated: true,
      addedChannels: 0,
      updatedChannels: 0,
      skippedCollisions: 0,
      routingTiers: 0,
    };
  }

  const doc = readLegacyOperatorJsonDocumentStrict(paths);
  const rawChannels = normaliseRawChannels(doc.channels);
  const routing = normaliseRoutingMap(doc.routing);
  const now = new Date().toISOString();

  let addedChannels = 0;
  let updatedChannels = 0;
  let skippedCollisions = 0;

  db.exec("BEGIN IMMEDIATE");
  try {
    const raced = db.prepare("SELECT 1 FROM operator_channel_routing WHERE contactId = ? LIMIT 1").get(card.id);
    if (raced) {
      db.exec("COMMIT");
      return {
        contactId: card.id,
        alreadyMigrated: true,
        addedChannels: 0,
        updatedChannels: 0,
        skippedCollisions: 0,
        routingTiers: 0,
      };
    }

    const existingRows = db
      .prepare(
        `SELECT id, channel, account, address, label, targetMetadata, position, verified, verifiedBy, verifiedAt
           FROM contact_channels
          WHERE contactId = ?
          ORDER BY COALESCE(position, 2147483647) ASC, priority DESC, createdAt ASC, id ASC`,
      )
      .all(card.id) as PersistedRow[];

    let nextPosition = 0;
    for (const row of existingRows) {
      if (row.position != null && Number.isFinite(Number(row.position)) && Number(row.position) >= nextPosition) {
        nextPosition = Number(row.position) + 1;
      }
    }

    const byKey = new Map<string, PersistedRow>();
    for (const row of existingRows) {
      const ch = normalizeNotificationChannelId(row.channel);
      const addr = normalizeNotificationAddress(ch, row.address);
      byKey.set(`${ch}\0${addr}`, row);
    }

    const listRows = db
      .prepare("SELECT contactId, channel, address FROM contact_channels WHERE listId = ? AND contactId != ?")
      .all(...sqlParams(card.listId, card.id)) as Array<{
      contactId: string;
      channel: string;
      address: string;
    }>;
    const foreignAddressKeys = new Set<string>();
    for (const row of listRows) {
      const ch = normalizeNotificationChannelId(row.channel);
      foreignAddressKeys.add(`${ch}\0${normalizeNotificationAddress(ch, row.address)}`);
      foreignAddressKeys.add(`${ch}\0${row.address}`);
    }

    for (const [rawChannel, targets] of Object.entries(rawChannels)) {
      const channel = normalizeNotificationChannelId(rawChannel);
      if (!channel || channel === AGENT_CARD_CHANNEL || isSelfRegisteredChannelId(channel)) {
        continue;
      }
      const declaration = readChannelAddressingCapabilities(channel);
      for (const target of targets) {
        const extracted = extractNotificationTargetFields(channel, target, declaration);
        if (!extracted) {
          continue;
        }
        const key = `${channel}\0${extracted.address}`;
        const existing = byKey.get(key);
        if (existing) {
          const existingMeta = safeParseJsonObject(existing.targetMetadata);
          const mergedMeta =
            existingMeta || extracted.targetMetadata ? { ...existingMeta, ...extracted.targetMetadata } : null;
          const nextAccount = extracted.account ?? existing.account;
          const nextLabel = extracted.label ?? existing.label;
          db.prepare(
            `UPDATE contact_channels
                SET account = ?, label = ?, targetMetadata = ?, verified = 1, verifiedBy = ?, verifiedAt = ?, updatedAt = ?
              WHERE id = ?`,
          ).run(
            ...sqlParams(
              nextAccount,
              nextLabel,
              serializeMetadata(mergedMeta),
              OPERATOR_VERIFIER,
              now,
              now,
              existing.id,
            ),
          );
          existing.account = nextAccount;
          existing.label = nextLabel;
          existing.targetMetadata = serializeMetadata(mergedMeta);
          existing.verified = 1;
          existing.verifiedBy = OPERATOR_VERIFIER;
          existing.verifiedAt = now;
          updatedChannels += 1;
          continue;
        }

        if (foreignAddressKeys.has(key)) {
          console.warn(
            `[operator-config] skipped migrating channel '${channel}' because another contact in list '${card.listId}' already holds that address`,
          );
          skippedCollisions += 1;
          continue;
        }

        const id = `cch_${randomUUID().replace(/-/g, "")}`;
        const metaJson = serializeMetadata(extracted.targetMetadata);
        const position = nextPosition++;
        db.prepare(
          `INSERT INTO contact_channels
             (id, contactId, listId, channel, account, address, urgencies, priority, verified, verifiedBy, verifiedAt, notifyVia, position, label, targetMetadata, createdAt, updatedAt)
             VALUES (?, ?, ?, ?, ?, ?, '[]', 0, 1, ?, ?, NULL, ?, ?, ?, ?, ?)`,
        ).run(
          ...sqlParams(
            id,
            card.id,
            card.listId,
            channel,
            extracted.account,
            extracted.address,
            OPERATOR_VERIFIER,
            now,
            position,
            extracted.label,
            metaJson,
            now,
            now,
          ),
        );
        byKey.set(key, {
          id,
          channel,
          account: extracted.account,
          address: extracted.address,
          label: extracted.label,
          targetMetadata: metaJson,
          position,
          verified: 1,
          verifiedBy: OPERATOR_VERIFIER,
          verifiedAt: now,
        });
        addedChannels += 1;
      }
    }

    db.prepare(
      `INSERT INTO operator_channel_routing (contactId, routing, migratedAt, updatedAt)
       VALUES (?, ?, ?, ?)`,
    ).run(...sqlParams(card.id, JSON.stringify(routing), now, now));

    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  if (addedChannels > 0 || updatedChannels > 0) {
    emitContactsChanged([card.id]);
  }

  return {
    contactId: card.id,
    alreadyMigrated: false,
    addedChannels,
    updatedChannels,
    skippedCollisions,
    routingTiers: Object.keys(routing).length,
  };
}

/** Ensure the one-time `operator.json` -> contact card migration has run (fast no-op after first run). */
export function ensureOperatorChannelConfigMigrated(
  paths: OperatorChannelConfigPaths = resolveOperatorChannelConfigPaths(),
): OperatorJsonMigrationResult {
  return migrateOperatorJsonToContactCard(paths);
}

/**
 * Read the migrated operator routing map from `orchestration.db` (never from
 * `operator.json` after migration). Consumed by N-06 to seed `Current` mode.
 *
 * Fails closed (P2-2): ensures migration has completed first and throws on any
 * read or JSON parse error rather than returning empty routing, so a failed
 * read can never freeze `Current` without the operator's existing channels.
 */
export function readMigratedOperatorRouting(
  paths: OperatorChannelConfigPaths = resolveOperatorChannelConfigPaths(),
): Record<string, string[]> | null {
  const { contactId } = ensureOperatorChannelConfigMigrated(paths);
  const row = getDb()
    .prepare("SELECT routing FROM operator_channel_routing WHERE contactId = ? LIMIT 1")
    .get(contactId) as { routing?: unknown } | undefined;
  if (!row) {
    return null;
  }
  if (typeof row.routing !== "string") {
    throw new OperatorConfigMigrationReadError(
      `operator_channel_routing.routing for '${contactId}' is not a JSON string`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.routing);
  } catch (err) {
    throw new OperatorConfigMigrationReadError(
      `operator_channel_routing.routing for '${contactId}' is corrupt JSON: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new OperatorConfigMigrationReadError(
      `operator_channel_routing.routing for '${contactId}' is not a JSON object`,
    );
  }
  return normaliseRoutingMap(parsed);
}

/**
 * Rewrite the operator's seeded `current` mode routing table inside the caller's
 * SQLite transaction whenever legacy routing is updated (contract §2.3 / #676 P2-4).
 * Returns true when an existing `current` mode row was updated.
 */
function syncCurrentModeRoutingInTx(
  db: ReturnType<typeof getDb>,
  contactId: string,
  normalizedRouting: Record<string, string[]>,
  now: string,
): boolean {
  const currentRouting = buildCurrentModeRouting(normalizedRouting);
  const result = db
    .prepare(
      `UPDATE contact_modes
          SET routing = ?, updatedAt = ?
        WHERE contactId = ? AND id = 'current'`,
    )
    .run(...sqlParams(JSON.stringify(currentRouting), now, contactId));
  return Number(result.changes) > 0;
}

function emitCurrentModeSynced(db: ReturnType<typeof getDb>, contactId: string, fallbackSetAt: string): void {
  const active = db
    .prepare("SELECT modeId, modeName, setAt, endsAt FROM contact_active_modes WHERE contactId = ? LIMIT 1")
    .get(...sqlParams(contactId)) as
    | { modeId?: unknown; modeName?: unknown; setAt?: unknown; endsAt?: unknown }
    | undefined;
  const endsAt = active?.endsAt != null && textFromUnknown(active.endsAt) ? textFromUnknown(active.endsAt) : undefined;
  emitContactModesChanged({
    contactId,
    activeModeId: active?.modeId == null ? null : textFromUnknown(active.modeId),
    modeName: active?.modeName == null ? "" : textFromUnknown(active.modeName),
    setAt: active?.setAt != null && textFromUnknown(active.setAt) ? textFromUnknown(active.setAt) : fallbackSetAt,
    ...(endsAt ? { endsAt } : {}),
  });
}

/**
 * Persist the operator routing map to `orchestration.db` (never writing `operator.json`),
 * and rewrite the operator's `current` mode in the same transaction when it exists (P2-4).
 */
export function writeMigratedOperatorRouting(routing: Record<string, string[]>): void {
  const card = ensureOperatorCard();
  const db = getDb();
  const now = new Date().toISOString();
  const normalized = normaliseRoutingMap(routing);
  let currentModeUpdated = false;

  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(
      `INSERT INTO operator_channel_routing (contactId, routing, migratedAt, updatedAt)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(contactId) DO UPDATE SET routing = excluded.routing, updatedAt = excluded.updatedAt`,
    ).run(...sqlParams(card.id, JSON.stringify(normalized), now, now));
    currentModeUpdated = syncCurrentModeRoutingInTx(db, card.id, normalized, now);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  if (currentModeUpdated) {
    emitCurrentModeSynced(db, card.id, now);
    emitContactsChanged([card.id]);
  }
}

/**
 * Read the operator's channel targets and routing from the primary operator
 * contact card (`contact_channels` + `operator_channel_routing`). Runs the
 * one-time migration from `operator.json` on first read; after migration,
 * `operator.json` is never read again.
 *
 * Only card rows vouched for by the operator (`verified = 1` and
 * `verifiedBy = "operator"`) are surfaced as operator channel targets, so
 * unverified or agent-filed contact rows never grant operator identity
 * (exec approval, reply settlement) or become unexpected alert targets.
 */
export function readOperatorChannelConfig(
  paths: OperatorChannelConfigPaths = resolveOperatorChannelConfigPaths(),
): OperatorChannelConfigDocument {
  const { contactId } = ensureOperatorChannelConfigMigrated(paths);
  const rows = getDb()
    .prepare(
      `SELECT id, channel, account, address, label, targetMetadata, position, verified, verifiedBy, verifiedAt
         FROM contact_channels
        WHERE contactId = ?
        ORDER BY COALESCE(position, 2147483647) ASC, priority DESC, createdAt ASC, id ASC`,
    )
    .all(contactId) as PersistedRow[];

  const capabilitiesByChannel = new Map<string, Pick<NotificationChannelCapabilities, "addressing"> | null>();
  const channels: Record<string, Array<Record<string, string>>> = {};
  for (const row of rows) {
    if (!isOperatorOwnedRow(row)) {
      continue;
    }
    const channel = normalizeNotificationChannelId(row.channel);
    if (!channel || channel === AGENT_CARD_CHANNEL || row.address === SELF_REGISTERED_CHANNEL_ADDRESS) {
      continue;
    }
    let declaration = capabilitiesByChannel.get(channel);
    if (declaration === undefined) {
      declaration = readChannelAddressingCapabilities(channel);
      capabilitiesByChannel.set(channel, declaration);
    }
    if (SELF_REGISTERED_LEGACY_CHANNELS.has(channel) || declaration?.addressing.kind === "self-registered") {
      continue;
    }
    const targetMetadata = safeParseJsonObject(row.targetMetadata);
    const target = contactRowToNotificationTarget(
      {
        address: row.address,
        account: row.account,
        label: row.label,
        targetMetadata,
      },
      declaration,
    );
    const list = channels[channel] ?? [];
    list.push(target);
    channels[channel] = list;
  }
  const routing = readMigratedOperatorRouting(paths) ?? {};
  const hold = readInboxHoldSettingsFromDb(getDb(), contactId);
  holdSettingsCache.entry = { db: getDb(), settings: hold };
  return {
    channels,
    routing,
    inboxHoldMinutes: hold.inboxHoldMinutes,
    inboxHoldMaxMinutes: hold.inboxHoldMaxMinutes,
  };
}

export type WriteOperatorChannelConfigOptions = {
  /**
   * Who vouches for newly inserted or modified `contact_channels` rows.
   * Only operator-authenticated UI writes pass `OPERATOR_VERIFIER` ("operator");
   * agent tools pass `agentVerifier(agentId)` ("agent:<id>") so the row is added
   * without vouching for it as operator-owned.
   */
  verifiedBy?: string;
};

/**
 * Persist operator channel targets and routing onto the primary operator
 * contact card (`contact_channels` + `operator_channel_routing`).
 *
 * Preserves existing row ids and positions, keeps self-registered order marker
 * rows, and NEVER deletes non-operator-owned contact card rows (rows without
 * `verified = 1, verifiedBy = "operator"`). When `options.verifiedBy` is not
 * `"operator"`, untouched operator-owned rows keep their `"operator"` vouch
 * while newly inserted or modified rows are stamped with `options.verifiedBy`.
 * Never writes, moves, or deletes `operator.json`.
 */
export async function writeOperatorChannelConfig(
  document: OperatorChannelConfigDocument,
  paths: OperatorChannelConfigPaths = resolveOperatorChannelConfigPaths(),
  options?: WriteOperatorChannelConfigOptions,
): Promise<void> {
  const { contactId } = ensureOperatorChannelConfigMigrated(paths);
  const card = ensureOperatorCard();
  const db = getDb();
  const now = new Date().toISOString();
  const verifier = options?.verifiedBy?.trim() || OPERATOR_VERIFIER;
  const isOperatorWrite = verifier === OPERATOR_VERIFIER;
  let channelsChanged = false;
  let currentModeUpdated = false;

  db.exec("BEGIN IMMEDIATE");
  try {
    if (document.channels !== undefined) {
      const desiredChannels = normaliseRawChannels(document.channels);
      const existingRows = db
        .prepare(
          `SELECT id, channel, account, address, label, targetMetadata, position, verified, verifiedBy, verifiedAt
             FROM contact_channels
            WHERE contactId = ?
            ORDER BY COALESCE(position, 2147483647) ASC, priority DESC, createdAt ASC, id ASC`,
        )
        .all(contactId) as PersistedRow[];

      let nextPosition = 0;
      const keptIds = new Set<string>();
      const existingConfiguredByKey = new Map<string, PersistedRow>();
      for (const row of existingRows) {
        if (row.position != null && Number.isFinite(Number(row.position)) && Number(row.position) >= nextPosition) {
          nextPosition = Number(row.position) + 1;
        }
        const ch = normalizeNotificationChannelId(row.channel);
        if (
          ch === AGENT_CARD_CHANNEL ||
          row.address === SELF_REGISTERED_CHANNEL_ADDRESS ||
          isSelfRegisteredChannelId(ch)
        ) {
          keptIds.add(row.id);
          continue;
        }
        // Only operator-owned rows (`verified=1, verifiedBy="operator"`) are
        // managed by legacy config writers; every other card row is preserved.
        if (!isOperatorOwnedRow(row)) {
          keptIds.add(row.id);
        }
        existingConfiguredByKey.set(`${ch}\0${normalizeNotificationAddress(ch, row.address)}`, row);
      }

      for (const [rawChannel, targets] of Object.entries(desiredChannels)) {
        const channel = normalizeNotificationChannelId(rawChannel);
        if (!channel || channel === AGENT_CARD_CHANNEL || isSelfRegisteredChannelId(channel)) {
          continue;
        }
        const declaration = readChannelAddressingCapabilities(channel);
        for (const target of targets) {
          const extracted = extractNotificationTargetFields(channel, target, declaration);
          if (!extracted) {
            continue;
          }
          const key = `${channel}\0${extracted.address}`;
          const existing = existingConfiguredByKey.get(key);
          if (existing) {
            keptIds.add(existing.id);
            const existingMeta = safeParseJsonObject(existing.targetMetadata);
            const fieldsUnchanged =
              existing.account === extracted.account &&
              existing.label === extracted.label &&
              shallowEqualRecord(existingMeta, extracted.targetMetadata);
            // Operator writes promote non-operator rows to "operator"; agent writes
            // preserve untouched operator-owned rows rather than downgrading them.
            const verifierSatisfied = isOperatorWrite
              ? isOperatorOwnedRow(existing)
              : isOperatorOwnedRow(existing) || (Number(existing.verified) === 1 && existing.verifiedBy === verifier);
            const unchanged = verifierSatisfied && fieldsUnchanged;
            if (!unchanged) {
              db.prepare(
                `UPDATE contact_channels
                    SET account = ?, label = ?, targetMetadata = ?, verified = 1, verifiedBy = ?, verifiedAt = ?, updatedAt = ?
                  WHERE id = ?`,
              ).run(
                ...sqlParams(
                  extracted.account,
                  extracted.label,
                  serializeMetadata(extracted.targetMetadata),
                  verifier,
                  now,
                  now,
                  existing.id,
                ),
              );
              existing.account = extracted.account;
              existing.label = extracted.label;
              existing.targetMetadata = serializeMetadata(extracted.targetMetadata);
              existing.verified = 1;
              existing.verifiedBy = verifier;
              existing.verifiedAt = now;
              channelsChanged = true;
            }
          } else {
            const id = `cch_${randomUUID().replace(/-/g, "")}`;
            const metaJson = serializeMetadata(extracted.targetMetadata);
            const position = nextPosition++;
            db.prepare(
              `INSERT INTO contact_channels
                 (id, contactId, listId, channel, account, address, urgencies, priority, verified, verifiedBy, verifiedAt, notifyVia, position, label, targetMetadata, createdAt, updatedAt)
                 VALUES (?, ?, ?, ?, ?, ?, '[]', 0, 1, ?, ?, NULL, ?, ?, ?, ?, ?)`,
            ).run(
              ...sqlParams(
                id,
                contactId,
                card.listId,
                channel,
                extracted.account,
                extracted.address,
                verifier,
                now,
                position,
                extracted.label,
                metaJson,
                now,
                now,
              ),
            );
            keptIds.add(id);
            existingConfiguredByKey.set(key, {
              id,
              channel,
              account: extracted.account,
              address: extracted.address,
              label: extracted.label,
              targetMetadata: metaJson,
              position,
              verified: 1,
              verifiedBy: verifier,
              verifiedAt: now,
            });
            channelsChanged = true;
          }
        }
      }

      for (const row of existingRows) {
        if (!keptIds.has(row.id)) {
          db.prepare("DELETE FROM contact_channels WHERE id = ?").run(row.id);
          channelsChanged = true;
        }
      }
    }

    if (document.routing !== undefined) {
      const normalized = normaliseRoutingMap(document.routing);
      db.prepare(
        `INSERT INTO operator_channel_routing (contactId, routing, migratedAt, updatedAt)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(contactId) DO UPDATE SET routing = excluded.routing, updatedAt = excluded.updatedAt`,
      ).run(...sqlParams(contactId, JSON.stringify(normalized), now, now));
      currentModeUpdated = syncCurrentModeRoutingInTx(db, contactId, normalized, now);
    }

    let nextHoldSettings: InboxHoldSettings | null = null;
    if (document.inboxHoldMinutes !== undefined || document.inboxHoldMaxMinutes !== undefined) {
      const existingHold = readInboxHoldSettingsFromDb(db, contactId);
      nextHoldSettings = normalizeStoredInboxHoldSettings({
        inboxHoldMinutes: document.inboxHoldMinutes ?? existingHold.inboxHoldMinutes,
        inboxHoldMaxMinutes: document.inboxHoldMaxMinutes ?? existingHold.inboxHoldMaxMinutes,
      });
      db.prepare(
        `INSERT INTO operator_channel_routing (contactId, routing, migratedAt, updatedAt, inboxHoldMinutes, inboxHoldMaxMinutes)
         VALUES (?, '{}', ?, ?, ?, ?)
         ON CONFLICT(contactId) DO UPDATE SET
           inboxHoldMinutes = excluded.inboxHoldMinutes,
           inboxHoldMaxMinutes = excluded.inboxHoldMaxMinutes,
           updatedAt = excluded.updatedAt`,
      ).run(...sqlParams(contactId, now, now, nextHoldSettings.inboxHoldMinutes, nextHoldSettings.inboxHoldMaxMinutes));
    }

    db.exec("COMMIT");
    if (nextHoldSettings) {
      holdSettingsCache.entry = { db, settings: nextHoldSettings };
    }
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  if (currentModeUpdated) {
    emitCurrentModeSynced(db, contactId, now);
  }
  if (channelsChanged || currentModeUpdated) {
    emitContactsChanged([contactId]);
  }
}

/**
 * List primary operator card channel rows that are NOT operator-vouched
 * (`!(verified && verifiedBy === "operator")`). Under the notification router's
 * trust boundary, alerts to the operator never go to these rows until the
 * operator verifies them.
 *
 * Used at startup (`setup.ts`) and on the Alerts page (`operator.getConfig`) so
 * day-one exclusions are always visible and never silent.
 */
export function listUnverifiedOperatorChannelRows(): UnverifiedOperatorChannelRow[] {
  const card = getPrimaryContact({ listId: MAIN_LIST_ID }, "operator");
  if (!card) {
    return [];
  }
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT id, channel, account, address, label, urgencies, verified, verifiedBy
       FROM contact_channels
       WHERE contactId = ?
       ORDER BY position ASC, priority DESC, createdAt ASC`,
    )
    .all(card.id) as Array<{
    id: string;
    channel: string;
    account: string | null;
    address: string;
    label: string | null;
    urgencies: string | null;
    verified: number;
    verifiedBy: string | null;
  }>;

  const routedChannels = new Set<string>();
  const routingRow = db.prepare("SELECT routing FROM operator_channel_routing WHERE contactId = ?").get(card.id) as
    | { routing?: string | null }
    | undefined;
  if (typeof routingRow?.routing === "string" && routingRow.routing.trim()) {
    try {
      const parsed = JSON.parse(routingRow.routing) as Record<string, unknown>;
      for (const value of Object.values(parsed)) {
        if (Array.isArray(value)) {
          for (const ch of value) {
            if (typeof ch === "string" && ch.trim()) {
              routedChannels.add(normalizeNotificationChannelId(ch));
            }
          }
        }
      }
    } catch {
      // Ignore malformed routing JSON here; readOperatorChannelConfig surfaces it separately.
    }
  }

  const unverified: UnverifiedOperatorChannelRow[] = [];
  for (const row of rows) {
    const channelId = normalizeNotificationChannelId(row.channel);
    if (
      !channelId ||
      channelId === AGENT_CARD_CHANNEL ||
      SELF_REGISTERED_LEGACY_CHANNELS.has(channelId) ||
      row.address === SELF_REGISTERED_CHANNEL_ADDRESS
    ) {
      continue;
    }
    const verified = Number(row.verified) === 1;
    const verifiedBy = row.verifiedBy ?? null;
    if (verified && verifiedBy === OPERATOR_VERIFIER) {
      continue;
    }
    let hasLegacyUrgencies = false;
    if (typeof row.urgencies === "string" && row.urgencies.trim()) {
      try {
        const parsed = JSON.parse(row.urgencies) as unknown;
        hasLegacyUrgencies = Array.isArray(parsed) && parsed.length > 0;
      } catch {
        hasLegacyUrgencies = false;
      }
    }
    unverified.push({
      id: String(row.id),
      channel: channelId,
      address: String(row.address),
      account: row.account ?? null,
      label: typeof row.label === "string" && row.label.trim() ? row.label.trim() : null,
      verified,
      verifiedBy,
      carriesRouting: hasLegacyUrgencies || routedChannels.has(channelId),
    });
  }
  return unverified;
}
