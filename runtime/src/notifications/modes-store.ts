/**
 * SQLite persistence, starting-set seeding, and timed expiry for contact
 * notification modes (`contact_modes` and `contact_active_modes` in
 * `orchestration.db`; notifications plan Round 2, N-06).
 */

import { randomUUID } from "node:crypto";
import { createDeadlineTimer, type DeadlineTimer } from "../channels/operator/deadline-timer.js";
import {
  ensureOperatorChannelConfigMigrated,
  readMigratedOperatorRouting,
  type OperatorChannelConfigPaths,
} from "../channels/operator/store.js";
import { emitContactsChanged } from "../flowdown/runtime/contact-events.js";
import {
  getContact,
  getPrimaryContact,
  listContactCardChannelRows,
  MAIN_LIST_ID,
  OPERATOR_VERIFIER,
} from "../flowdown/runtime/contacts.js";
import { ensureOperatorCard } from "../flowdown/runtime/operator-card.js";
import { getOrchestrationDb as getDb, runOrchestrationWrite, sqlParams } from "../player-one-db/orchestration-store.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import type { ContactChannelCardRow } from "./card-rows.js";
import {
  BUILT_IN_MODE_IDS,
  buildStartingModesSeed,
  evaluateModeWarnings,
  validateModeRoutingTable,
  type ActiveContactMode,
  type ContactModesChangedPayload,
  type ContactNotificationMode,
  type LegacyOperatorRouting,
  type ModeActor,
  type ModeResolvableCardRow,
  type ModeRoutingTable,
  type ModeWarning,
} from "./modes-contract.js";
import { emitContactModesChanged } from "./modes-events.js";

export const MODE_NAME_MAX_LENGTH = 100;
export const MODE_INSTRUCTIONS_MAX_LENGTH = 4_000;

export type ContactModeErrorCode =
  | "contact_not_found"
  | "mode_not_found"
  | "mode_name_required"
  | "mode_name_too_long"
  | "mode_name_exists"
  | "mode_instructions_too_long"
  | "invalid_mode_channel_ref"
  | "invalid_mode_strategy"
  | "invalid_mode_routing"
  | "mode_is_active"
  | "invalid_ends_at"
  | "invalid_mode_switch"
  | "invalid_mode_actor";

export class ContactModeError extends Error {
  readonly code: ContactModeErrorCode;

  constructor(code: ContactModeErrorCode, message: string) {
    super(message);
    this.name = "ContactModeError";
    this.code = code;
  }
}

export type ModeOverrideInput = {
  readonly name?: string;
  readonly routing: unknown;
  readonly instructions?: string;
};

export type CreateContactModeInput = {
  readonly contactId?: string;
  readonly name: string;
  readonly routing: unknown;
  readonly instructions?: string;
  readonly cardRows?: readonly ModeResolvableCardRow[];
  readonly now?: number;
};

export type UpdateContactModeInput = {
  readonly contactId?: string;
  readonly modeId: string;
  readonly name?: string;
  readonly routing?: unknown;
  readonly instructions?: string;
  readonly cardRows?: readonly ModeResolvableCardRow[];
  readonly now?: number;
};

export type DeleteContactModeInput = {
  readonly contactId?: string;
  readonly modeId: string;
  readonly now?: number;
};

export type SwitchContactModeInput = {
  readonly contactId?: string;
  readonly modeId?: string;
  readonly override?: ModeOverrideInput;
  readonly endsAt?: string;
  readonly setBy?: ModeActor;
  readonly cardRows?: readonly ModeResolvableCardRow[];
  readonly now?: number;
};

export type EndContactModeInput = {
  readonly contactId?: string;
  readonly setBy?: ModeActor;
  readonly now?: number;
};

export type ListContactModesResult = {
  readonly contactId: string;
  readonly modes: readonly ContactNotificationMode[];
  readonly active: ActiveContactMode | null;
};

export type GetContactModeResult = {
  readonly contactId: string;
  readonly mode: ContactNotificationMode | null;
  readonly active: ActiveContactMode | null;
};

export type SaveContactModeResult = {
  readonly mode: ContactNotificationMode;
  readonly warnings: readonly ModeWarning[];
};

export type SwitchContactModeResult = {
  readonly active: ActiveContactMode;
  readonly previous: ActiveContactMode | null;
  readonly warnings: readonly ModeWarning[];
};

export type EndContactModeResult = {
  readonly active: ActiveContactMode | null;
  readonly ended: boolean;
};

const MIGRATION_ACTOR: ModeActor = {
  kind: "system",
  id: "migration",
  label: "Existing routing",
};

const EXPIRY_ACTOR: ModeActor = {
  kind: "system",
  id: "mode-expiry",
  label: "Mode ended",
};

const DEFAULT_OPERATOR_ACTOR: ModeActor = {
  kind: "operator",
  label: "You",
};

const BUILT_IN_ORDER = new Map<string, number>(BUILT_IN_MODE_IDS.map((id, index) => [id, index]));

type DbRow = Record<string, unknown>;

function runImmediateTransaction<T>(fn: () => T): T {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* ignore rollback failure */
    }
    throw error;
  }
}

function isUniqueConstraintError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return msg.includes("UNIQUE constraint failed");
}

function parseJsonOrThrow(raw: unknown, label: string): unknown {
  const text = textFromUnknown(raw);
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new Error(`Invalid JSON in ${label}: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
}

function rowToMode(row: DbRow): ContactNotificationMode {
  return {
    id: textFromUnknown(row.id),
    contactId: textFromUnknown(row.contactId),
    name: textFromUnknown(row.name),
    builtIn: Number(row.builtIn) === 1,
    routing: parseJsonOrThrow(row.routing, "contact_modes.routing") as ModeRoutingTable,
    instructions: textFromUnknown(row.instructions),
    createdAt: textFromUnknown(row.createdAt),
    updatedAt: textFromUnknown(row.updatedAt),
  };
}

function rowToActiveMode(row: DbRow): ActiveContactMode {
  const modeId = row.modeId === null || row.modeId === undefined ? null : textFromUnknown(row.modeId);
  const overrideRouting =
    row.overrideRouting === null || row.overrideRouting === undefined
      ? undefined
      : (parseJsonOrThrow(row.overrideRouting, "contact_active_modes.overrideRouting") as ModeRoutingTable);
  const overrideInstructions =
    row.overrideInstructions === null || row.overrideInstructions === undefined
      ? undefined
      : textFromUnknown(row.overrideInstructions);
  const endsAt =
    row.endsAt === null || row.endsAt === undefined || !textFromUnknown(row.endsAt)
      ? undefined
      : textFromUnknown(row.endsAt);
  const previousModeId =
    row.previousModeId === null || row.previousModeId === undefined ? null : textFromUnknown(row.previousModeId);
  const previousEndsAt =
    row.previousEndsAt === null || row.previousEndsAt === undefined || !textFromUnknown(row.previousEndsAt)
      ? undefined
      : textFromUnknown(row.previousEndsAt);
  return {
    contactId: textFromUnknown(row.contactId),
    modeId,
    modeName: textFromUnknown(row.modeName),
    ...(overrideRouting ? { overrideRouting } : {}),
    ...(overrideInstructions !== undefined ? { overrideInstructions } : {}),
    setBy: parseJsonOrThrow(row.setBy, "contact_active_modes.setBy") as ModeActor,
    setAt: textFromUnknown(row.setAt),
    ...(endsAt ? { endsAt } : {}),
    ...(previousModeId !== null ? { previousModeId } : {}),
    ...(previousEndsAt ? { previousEndsAt } : {}),
  };
}

function normalizeModeName(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new ContactModeError("mode_name_required", "mode name is required");
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new ContactModeError("mode_name_required", "mode name is required");
  }
  if (trimmed.length > MODE_NAME_MAX_LENGTH) {
    throw new ContactModeError("mode_name_too_long", `mode name must be at most ${MODE_NAME_MAX_LENGTH} characters`);
  }
  return trimmed;
}

function normalizeModeInstructions(raw: unknown): string {
  if (raw === undefined || raw === null) {
    return "";
  }
  if (typeof raw !== "string") {
    throw new ContactModeError("invalid_mode_routing", "instructions must be a string");
  }
  if (raw.length > MODE_INSTRUCTIONS_MAX_LENGTH) {
    throw new ContactModeError(
      "mode_instructions_too_long",
      `instructions must be at most ${MODE_INSTRUCTIONS_MAX_LENGTH} characters`,
    );
  }
  return raw;
}

function normalizeModeActor(raw: unknown, fallback: ModeActor = DEFAULT_OPERATOR_ACTOR): ModeActor {
  if (raw === undefined || raw === null) {
    return fallback;
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new ContactModeError("invalid_mode_actor", "setBy must be an object with kind: operator | agent | system");
  }
  const record = raw as Record<string, unknown>;
  if (record.kind !== "operator" && record.kind !== "agent" && record.kind !== "system") {
    throw new ContactModeError("invalid_mode_actor", "setBy.kind must be operator, agent, or system");
  }
  const id = typeof record.id === "string" && record.id.trim() ? record.id.trim() : undefined;
  const label = typeof record.label === "string" && record.label.trim() ? record.label.trim() : undefined;
  return {
    kind: record.kind,
    ...(id ? { id } : {}),
    ...(label ? { label } : {}),
  };
}

function normalizeEndsAt(raw: unknown, nowMs: number): string | undefined {
  if (raw === undefined || raw === null || raw === "") {
    return undefined;
  }
  if (typeof raw !== "string") {
    throw new ContactModeError("invalid_ends_at", "endsAt must be an ISO 8601 timestamp string");
  }
  const parsed = Date.parse(raw.trim());
  if (!Number.isFinite(parsed)) {
    throw new ContactModeError("invalid_ends_at", `endsAt is not a valid ISO 8601 timestamp: ${raw}`);
  }
  if (parsed <= nowMs) {
    throw new ContactModeError("invalid_ends_at", "endsAt must be in the future");
  }
  return new Date(parsed).toISOString();
}

function validateRoutingOrThrow(raw: unknown): ModeRoutingTable {
  const checked = validateModeRoutingTable(raw);
  if (!checked.ok) {
    throw new ContactModeError(checked.error, checked.message);
  }
  return checked.routing;
}

function isPrimaryOperatorContact(contactId: string): boolean {
  const primary = getPrimaryContact({ listId: MAIN_LIST_ID }, "operator");
  return primary?.id === contactId;
}

/**
 * Resolve an optional contactId (row id or short handle) to a live contact row id.
 * Defaults to the primary operator contact when omitted.
 */
export function resolveModeContactId(contactId?: string): string {
  const trimmed = typeof contactId === "string" ? contactId.trim() : "";
  if (!trimmed) {
    return ensureOperatorCard().id;
  }
  const contact = getContact(trimmed);
  if (!contact) {
    throw new ContactModeError("contact_not_found", `Contact '${trimmed}' not found`);
  }
  return contact.id;
}

/**
 * Return the channel rows eligible for mode ref resolution and
 * `urgent_goes_nowhere` warning evaluation on a contact's card, in card order
 * (via N-05's `listContactCardChannelRows`).
 *
 * On the primary operator contact card, only operator-vouched persisted rows
 * (`verified && verifiedBy === "operator"`) plus self-registered rows are
 * included (contract §3 / #680 P1-1 / #676 P2-5). Non-operator contacts keep
 * all their card rows.
 */
export function listModeCardRowsForContact(contactId: string): ContactChannelCardRow[] {
  const rows = listContactCardChannelRows(contactId);
  if (rows.length === 0) {
    return rows;
  }
  const resolvedId = rows[0].contactId;
  if (!isPrimaryOperatorContact(resolvedId)) {
    return rows;
  }
  return rows.filter((row) => row.selfRegistered || (row.verified && row.verifiedBy === OPERATOR_VERIFIER));
}

function readModeRow(contactId: string, modeId: string): ContactNotificationMode | null {
  const row = getDb()
    .prepare("SELECT * FROM contact_modes WHERE contactId = ? AND id = ?")
    .get(...sqlParams(contactId, modeId)) as DbRow | undefined;
  return row ? rowToMode(row) : null;
}

function readActiveModeRow(contactId: string): ActiveContactMode | null {
  const row = getDb()
    .prepare("SELECT * FROM contact_active_modes WHERE contactId = ?")
    .get(...sqlParams(contactId)) as DbRow | undefined;
  return row ? rowToActiveMode(row) : null;
}

function sortModes(modes: ContactNotificationMode[]): ContactNotificationMode[] {
  return modes.toSorted((a, b) => {
    const aOrder = BUILT_IN_ORDER.get(a.id);
    const bOrder = BUILT_IN_ORDER.get(b.id);
    if (aOrder !== undefined && bOrder !== undefined) {
      return aOrder - bOrder;
    }
    if (aOrder !== undefined) {
      return -1;
    }
    if (bOrder !== undefined) {
      return 1;
    }
    const byCreated = a.createdAt.localeCompare(b.createdAt);
    if (byCreated !== 0) {
      return byCreated;
    }
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });
}

function readAllModeRows(contactId: string): ContactNotificationMode[] {
  const rows = getDb()
    .prepare("SELECT * FROM contact_modes WHERE contactId = ?")
    .all(...sqlParams(contactId)) as DbRow[];
  return sortModes(rows.map(rowToMode));
}

function buildChangePayload(
  contactId: string,
  active: ActiveContactMode | null,
  fallbackSetAt: string,
): ContactModesChangedPayload {
  return {
    contactId,
    activeModeId: active?.modeId ?? null,
    modeName: active?.modeName ?? "",
    setAt: active?.setAt ?? fallbackSetAt,
    ...(active?.endsAt ? { endsAt: active.endsAt } : {}),
  };
}

function notifyModeChange(contactId: string, active: ActiveContactMode | null, nowIso: string): void {
  emitContactModesChanged(buildChangePayload(contactId, active, nowIso));
  emitContactsChanged([contactId]);
}

/**
 * Seed the six starting modes (`Current`, `Work`, `Home`, `Travelling`, `Away`, `Sleep`)
 * idempotently for the primary operator contact, with `Current` active on day one (A5).
 * Non-operator contacts are never seeded (A6).
 *
 * Seeds `Current` only after N-05's `ensureOperatorChannelConfigMigrated()` has
 * completed, reading the migrated routing map via `readMigratedOperatorRouting()`.
 * Migration or read errors propagate (P2-2) so a failed read can never freeze
 * `Current` without the operator's existing channels.
 *
 * Returns true if seeding actually inserted rows; false if already seeded or non-operator.
 */
export function ensureOperatorModesSeeded(
  contactId?: string,
  options?: {
    readonly legacyRouting?: LegacyOperatorRouting;
    readonly operatorConfigPaths?: OperatorChannelConfigPaths;
    readonly now?: number;
  },
): boolean {
  const resolvedContactId = resolveModeContactId(contactId);
  if (!isPrimaryOperatorContact(resolvedContactId)) {
    return false;
  }
  const db = getDb();
  const hasMode = db
    .prepare("SELECT 1 FROM contact_modes WHERE contactId = ? LIMIT 1")
    .get(...sqlParams(resolvedContactId));
  const hasActive = db
    .prepare("SELECT 1 FROM contact_active_modes WHERE contactId = ? LIMIT 1")
    .get(...sqlParams(resolvedContactId));
  if (hasMode || hasActive) {
    return false;
  }

  let operatorRouting: LegacyOperatorRouting | undefined;
  if (options?.legacyRouting !== undefined) {
    operatorRouting = options.legacyRouting;
  } else {
    ensureOperatorChannelConfigMigrated(options?.operatorConfigPaths);
    operatorRouting = readMigratedOperatorRouting(options?.operatorConfigPaths) ?? undefined;
  }
  const seed = buildStartingModesSeed(operatorRouting);
  const nowIso = new Date(options?.now ?? Date.now()).toISOString();

  return runImmediateTransaction(() => {
    const againMode = db
      .prepare("SELECT 1 FROM contact_modes WHERE contactId = ? LIMIT 1")
      .get(...sqlParams(resolvedContactId));
    const againActive = db
      .prepare("SELECT 1 FROM contact_active_modes WHERE contactId = ? LIMIT 1")
      .get(...sqlParams(resolvedContactId));
    if (againMode || againActive) {
      return false;
    }

    const insertMode = db.prepare(`
      INSERT OR IGNORE INTO contact_modes (
        id, contactId, name, builtIn, routing, instructions, createdAt, updatedAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const mode of seed) {
      insertMode.run(
        ...sqlParams(
          mode.id,
          resolvedContactId,
          mode.name,
          mode.builtIn ? 1 : 0,
          JSON.stringify(mode.routing),
          mode.instructions,
          nowIso,
          nowIso,
        ),
      );
    }

    db.prepare(`
      INSERT OR IGNORE INTO contact_active_modes (
        contactId, modeId, modeName, overrideRouting, overrideInstructions,
        setBy, setAt, endsAt, previousModeId, previousEndsAt, updatedAt
      ) VALUES (?, ?, ?, NULL, NULL, ?, ?, NULL, NULL, NULL, ?)
    `).run(...sqlParams(resolvedContactId, "current", "Current", JSON.stringify(MIGRATION_ACTOR), nowIso, nowIso));
    return true;
  });
}

function resolveFallbackTarget(contactId: string): ContactNotificationMode | null {
  const current = readModeRow(contactId, "current");
  if (current) {
    return current;
  }
  const all = readAllModeRows(contactId);
  return all[0] ?? null;
}

function resolveRevertTarget(
  contactId: string,
  previousModeId: string | null | undefined,
  previousEndsAt: string | null | undefined,
  nowMs: number,
): { readonly mode: ContactNotificationMode; readonly endsAt: string | null } | null {
  if (previousModeId) {
    const prev = readModeRow(contactId, previousModeId);
    if (prev) {
      if (previousEndsAt) {
        const prevEndsMs = Date.parse(previousEndsAt);
        if (Number.isFinite(prevEndsMs) && prevEndsMs > nowMs) {
          return { mode: prev, endsAt: new Date(prevEndsMs).toISOString() };
        }
        // Outer timed mode already expired while the inner mode was active: fall back to Current.
        const fallback = resolveFallbackTarget(contactId);
        return fallback ? { mode: fallback, endsAt: null } : null;
      }
      return { mode: prev, endsAt: null };
    }
  }
  const fallback = resolveFallbackTarget(contactId);
  return fallback ? { mode: fallback, endsAt: null } : null;
}

function applyRevertInTransaction(
  contactId: string,
  previousModeId: string | null | undefined,
  previousEndsAt: string | null | undefined,
  actor: ModeActor,
  nowMs: number,
): ActiveContactMode | null {
  const db = getDb();
  const nowIso = new Date(nowMs).toISOString();
  const resolved = resolveRevertTarget(contactId, previousModeId, previousEndsAt, nowMs);
  if (!resolved) {
    db.prepare("DELETE FROM contact_active_modes WHERE contactId = ?").run(...sqlParams(contactId));
    return null;
  }
  db.prepare(`
    INSERT INTO contact_active_modes (
      contactId, modeId, modeName, overrideRouting, overrideInstructions,
      setBy, setAt, endsAt, previousModeId, previousEndsAt, updatedAt
    ) VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, NULL, NULL, ?)
    ON CONFLICT(contactId) DO UPDATE SET
      modeId = excluded.modeId,
      modeName = excluded.modeName,
      overrideRouting = NULL,
      overrideInstructions = NULL,
      setBy = excluded.setBy,
      setAt = excluded.setAt,
      endsAt = excluded.endsAt,
      previousModeId = NULL,
      previousEndsAt = NULL,
      updatedAt = excluded.updatedAt
  `).run(
    ...sqlParams(
      contactId,
      resolved.mode.id,
      resolved.mode.name,
      JSON.stringify(actor),
      nowIso,
      resolved.endsAt,
      nowIso,
    ),
  );
  clearSkippedCorruptModeExpiry(contactId);
  return readActiveModeRow(contactId);
}

/**
 * If `contactId` has an active mode whose `endsAt <= nowMs`, revert it to its
 * previous mode (restoring `previousEndsAt` if still in the future, else falling back)
 * with no replay (A4), emit change events, and re-arm the timer.
 */
function expireContactModeIfDue(contactId: string, nowMs: number): ActiveContactMode | null {
  const current = readActiveModeRow(contactId);
  if (!current?.endsAt) {
    return current;
  }
  const endsAtMs = Date.parse(current.endsAt);
  if (!Number.isFinite(endsAtMs) || endsAtMs > nowMs) {
    return current;
  }
  const nowIso = new Date(nowMs).toISOString();
  let reverted = false;
  const nextActive = runImmediateTransaction(() => {
    const fresh = readActiveModeRow(contactId);
    if (!fresh?.endsAt) {
      return fresh;
    }
    const freshEndsAtMs = Date.parse(fresh.endsAt);
    if (!Number.isFinite(freshEndsAtMs) || freshEndsAtMs > nowMs) {
      return fresh;
    }
    reverted = true;
    return applyRevertInTransaction(contactId, fresh.previousModeId, fresh.previousEndsAt, EXPIRY_ACTOR, nowMs);
  });
  if (reverted) {
    armContactModeExpiryTimer();
    notifyModeChange(contactId, nextActive, nowIso);
  }
  return nextActive;
}

/**
 * Read the active mode for a contact without seeding or writing to SQLite.
 * Used by pure read paths such as prompt construction (`readOperatorCardFactsFromStore`).
 * If a timed mode has already elapsed (`endsAt <= now`), returns the previous mode
 * (if resolvable) without mutating the store.
 */
export function peekActiveContactMode(contactId: string, now: number = Date.now()): ActiveContactMode | null {
  const active = readActiveModeRow(contactId);
  if (!active) {
    return null;
  }
  if (active.endsAt) {
    const endMs = Date.parse(active.endsAt);
    if (Number.isFinite(endMs) && endMs <= now) {
      if (active.previousModeId) {
        const previous = readModeRow(contactId, active.previousModeId);
        if (previous) {
          return {
            contactId,
            modeId: previous.id,
            modeName: previous.name,
            setBy: EXPIRY_ACTOR,
            setAt: active.endsAt,
            ...(active.previousEndsAt ? { endsAt: active.previousEndsAt } : {}),
            ...(previous.instructions ? { overrideInstructions: previous.instructions } : {}),
          };
        }
      }
      return null;
    }
  }
  return active;
}

/**
 * Read the active mode for a contact, seeding the operator's starting set on first read
 * and applying any due timed expiry synchronously before returning (A4).
 */
export function getActiveContactMode(contactId?: string, now: number = Date.now()): ActiveContactMode | null {
  const resolvedContactId = resolveModeContactId(contactId);
  ensureOperatorModesSeeded(resolvedContactId, { now });
  return expireContactModeIfDue(resolvedContactId, now);
}

/**
 * List all modes and the active mode for a contact.
 */
export function listContactModes(contactId?: string, options?: { readonly now?: number }): ListContactModesResult {
  const now = options?.now ?? Date.now();
  const resolvedContactId = resolveModeContactId(contactId);
  ensureOperatorModesSeeded(resolvedContactId, { now });
  const active = expireContactModeIfDue(resolvedContactId, now);
  const modes = readAllModeRows(resolvedContactId);
  return { contactId: resolvedContactId, modes, active };
}

/**
 * Read a specific mode (when `modeId` is provided) or the active named mode (when omitted).
 */
export function getContactMode(
  contactId?: string,
  modeId?: string,
  options?: { readonly now?: number },
): GetContactModeResult {
  const now = options?.now ?? Date.now();
  const resolvedContactId = resolveModeContactId(contactId);
  ensureOperatorModesSeeded(resolvedContactId, { now });
  const active = expireContactModeIfDue(resolvedContactId, now);
  const targetId = typeof modeId === "string" && modeId.trim() ? modeId.trim() : (active?.modeId ?? undefined);
  const mode = targetId ? readModeRow(resolvedContactId, targetId) : null;
  return { contactId: resolvedContactId, mode, active };
}

/**
 * Find a contact's mode by exact id or case-insensitive name (used by N-09's agent tool).
 */
export function findContactModeByIdOrName(contactId: string, idOrName: string): ContactNotificationMode | null {
  const trimmed = idOrName.trim();
  if (!trimmed) {
    return null;
  }
  const resolvedContactId = resolveModeContactId(contactId);
  ensureOperatorModesSeeded(resolvedContactId);
  const byId = readModeRow(resolvedContactId, trimmed);
  if (byId) {
    return byId;
  }
  const byName = getDb()
    .prepare("SELECT * FROM contact_modes WHERE contactId = ? AND name = ? COLLATE NOCASE")
    .get(...sqlParams(resolvedContactId, trimmed)) as DbRow | undefined;
  return byName ? rowToMode(byName) : null;
}

/**
 * Create a custom mode on a contact. Saves even when `urgent_goes_nowhere` warns (A8).
 */
export function createContactMode(input: CreateContactModeInput): SaveContactModeResult {
  const now = input.now ?? Date.now();
  const nowIso = new Date(now).toISOString();
  const contactId = resolveModeContactId(input.contactId);
  ensureOperatorModesSeeded(contactId, { now });
  expireContactModeIfDue(contactId, now);

  const name = normalizeModeName(input.name);
  const routing = validateRoutingOrThrow(input.routing);
  const instructions = normalizeModeInstructions(input.instructions);
  const id = `mode_${randomUUID()}`;

  try {
    getDb()
      .prepare(`
        INSERT INTO contact_modes (
          id, contactId, name, builtIn, routing, instructions, createdAt, updatedAt
        ) VALUES (?, ?, ?, 0, ?, ?, ?, ?)
      `)
      .run(...sqlParams(id, contactId, name, JSON.stringify(routing), instructions, nowIso, nowIso));
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      throw new ContactModeError("mode_name_exists", `A mode named '${name}' already exists for this contact`);
    }
    throw error;
  }

  const mode = readModeRow(contactId, id)!;
  const cardRows = input.cardRows ?? listModeCardRowsForContact(contactId);
  const warnings = evaluateModeWarnings(routing, cardRows);
  const active = readActiveModeRow(contactId);
  notifyModeChange(contactId, active, nowIso);
  return { mode, warnings };
}

/**
 * Update a mode (built-in or custom). Saves even when `urgent_goes_nowhere` warns (A8).
 */
export function updateContactMode(input: UpdateContactModeInput): SaveContactModeResult {
  const now = input.now ?? Date.now();
  const nowIso = new Date(now).toISOString();
  const contactId = resolveModeContactId(input.contactId);
  ensureOperatorModesSeeded(contactId, { now });
  expireContactModeIfDue(contactId, now);

  const modeId = typeof input.modeId === "string" ? input.modeId.trim() : "";
  const existing = modeId ? readModeRow(contactId, modeId) : null;
  if (!existing) {
    throw new ContactModeError("mode_not_found", `Mode '${modeId}' not found`);
  }

  const nextName = input.name !== undefined ? normalizeModeName(input.name) : existing.name;
  const nextRouting = input.routing !== undefined ? validateRoutingOrThrow(input.routing) : existing.routing;
  const nextInstructions =
    input.instructions !== undefined ? normalizeModeInstructions(input.instructions) : existing.instructions;

  try {
    runImmediateTransaction(() => {
      getDb()
        .prepare(`
          UPDATE contact_modes
             SET name = ?, routing = ?, instructions = ?, updatedAt = ?
           WHERE contactId = ? AND id = ?
        `)
        .run(...sqlParams(nextName, JSON.stringify(nextRouting), nextInstructions, nowIso, contactId, existing.id));
      if (nextName !== existing.name) {
        getDb()
          .prepare(`
            UPDATE contact_active_modes
               SET modeName = ?, updatedAt = ?
             WHERE contactId = ? AND modeId = ? AND overrideRouting IS NULL
          `)
          .run(...sqlParams(nextName, nowIso, contactId, existing.id));
      }
    });
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      throw new ContactModeError("mode_name_exists", `A mode named '${nextName}' already exists for this contact`);
    }
    throw error;
  }

  const mode = readModeRow(contactId, existing.id)!;
  const cardRows = input.cardRows ?? listModeCardRowsForContact(contactId);
  const warnings = evaluateModeWarnings(mode.routing, cardRows);
  const active = readActiveModeRow(contactId);
  notifyModeChange(contactId, active, nowIso);
  return { mode, warnings };
}

/**
 * Delete a non-active mode. Refuses deleting the currently active mode with `mode_is_active`.
 */
export function deleteContactMode(input: DeleteContactModeInput): { readonly deleted: true } {
  const now = input.now ?? Date.now();
  const nowIso = new Date(now).toISOString();
  const contactId = resolveModeContactId(input.contactId);
  ensureOperatorModesSeeded(contactId, { now });

  const active = expireContactModeIfDue(contactId, now);
  const modeId = typeof input.modeId === "string" ? input.modeId.trim() : "";
  const existing = modeId ? readModeRow(contactId, modeId) : null;
  if (!existing) {
    throw new ContactModeError("mode_not_found", `Mode '${modeId}' not found`);
  }
  if (active?.modeId === existing.id) {
    throw new ContactModeError(
      "mode_is_active",
      `Cannot delete active mode '${existing.name}'; switch to another mode first`,
    );
  }

  runImmediateTransaction(() => {
    getDb()
      .prepare(`
        UPDATE contact_active_modes
           SET previousModeId = NULL, previousEndsAt = NULL, updatedAt = ?
         WHERE contactId = ? AND previousModeId = ?
      `)
      .run(...sqlParams(nowIso, contactId, existing.id));
    getDb()
      .prepare("DELETE FROM contact_modes WHERE contactId = ? AND id = ?")
      .run(...sqlParams(contactId, existing.id));
  });

  notifyModeChange(contactId, readActiveModeRow(contactId), nowIso);
  return { deleted: true };
}

/**
 * Switch a contact's active mode to a named mode or a one-off override,
 * with optional timed expiry (`endsAt`) and actor attribution (`setBy`).
 */
export function switchContactMode(input: SwitchContactModeInput): SwitchContactModeResult {
  const now = input.now ?? Date.now();
  const nowIso = new Date(now).toISOString();
  const contactId = resolveModeContactId(input.contactId);
  ensureOperatorModesSeeded(contactId, { now });

  const requestedModeId = typeof input.modeId === "string" ? input.modeId.trim() : "";
  const hasModeId = requestedModeId.length > 0;
  const hasOverride = input.override !== undefined && input.override !== null;
  if (hasModeId === hasOverride) {
    throw new ContactModeError(
      "invalid_mode_switch",
      "Provide either modeId or override (and not both) when switching modes",
    );
  }

  const endsAt = normalizeEndsAt(input.endsAt, now);
  const setBy = normalizeModeActor(input.setBy, DEFAULT_OPERATOR_ACTOR);
  const previous = expireContactModeIfDue(contactId, now);

  let targetModeId: string | null = null;
  let targetModeName: string;
  let overrideRouting: ModeRoutingTable | undefined;
  let overrideInstructions: string | undefined;
  let effectiveRouting: ModeRoutingTable;

  if (hasModeId) {
    const target = readModeRow(contactId, requestedModeId);
    if (!target) {
      throw new ContactModeError("mode_not_found", `Mode '${requestedModeId}' not found`);
    }
    targetModeId = target.id;
    targetModeName = target.name;
    effectiveRouting = target.routing;
  } else {
    if (typeof input.override !== "object" || Array.isArray(input.override)) {
      throw new ContactModeError("invalid_mode_routing", "override must be an object with routing");
    }
    overrideRouting = validateRoutingOrThrow(input.override.routing);
    targetModeName =
      input.override.name !== undefined && input.override.name !== ""
        ? normalizeModeName(input.override.name)
        : "Custom";
    overrideInstructions =
      input.override.instructions !== undefined ? normalizeModeInstructions(input.override.instructions) : undefined;
    effectiveRouting = overrideRouting;
  }

  // Permanent named switches clear previousModeId/previousEndsAt so ending a permanent
  // mode later returns to Current rather than a stale earlier mode (P3-4).
  // Timed switches and one-off overrides retain the outer mode and its end time (P2-1);
  // re-timing the already-active named mode keeps its existing previous mode and end time.
  const isPermanentNamedSwitch = targetModeId !== null && endsAt === undefined;
  let nextPreviousModeId: string | null = null;
  let nextPreviousEndsAt: string | null = null;
  if (!isPermanentNamedSwitch && previous) {
    if (targetModeId !== null && previous.modeId === targetModeId) {
      nextPreviousModeId = previous.previousModeId ?? null;
      nextPreviousEndsAt = previous.previousEndsAt ?? null;
    } else if (previous.modeId !== null) {
      nextPreviousModeId = previous.modeId;
      nextPreviousEndsAt = previous.endsAt ?? null;
    } else {
      nextPreviousModeId = previous.previousModeId ?? null;
      nextPreviousEndsAt = previous.previousEndsAt ?? null;
    }
  }

  const active = runImmediateTransaction(() => {
    getDb()
      .prepare(`
        INSERT INTO contact_active_modes (
          contactId, modeId, modeName, overrideRouting, overrideInstructions,
          setBy, setAt, endsAt, previousModeId, previousEndsAt, updatedAt
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(contactId) DO UPDATE SET
          modeId = excluded.modeId,
          modeName = excluded.modeName,
          overrideRouting = excluded.overrideRouting,
          overrideInstructions = excluded.overrideInstructions,
          setBy = excluded.setBy,
          setAt = excluded.setAt,
          endsAt = excluded.endsAt,
          previousModeId = excluded.previousModeId,
          previousEndsAt = excluded.previousEndsAt,
          updatedAt = excluded.updatedAt
      `)
      .run(
        ...sqlParams(
          contactId,
          targetModeId,
          targetModeName,
          overrideRouting ? JSON.stringify(overrideRouting) : null,
          overrideInstructions ?? null,
          JSON.stringify(setBy),
          nowIso,
          endsAt ?? null,
          nextPreviousModeId,
          nextPreviousEndsAt,
          nowIso,
        ),
      );
    clearSkippedCorruptModeExpiry(contactId);
    return readActiveModeRow(contactId)!;
  });

  const cardRows = input.cardRows ?? listModeCardRowsForContact(contactId);
  const warnings = evaluateModeWarnings(effectiveRouting, cardRows);
  armContactModeExpiryTimer();
  notifyModeChange(contactId, active, nowIso);
  return { active, previous, warnings };
}

/** What ending `current` goes back to, before fallbacks; null when there is nothing to end. */
function endRevertOf(contactId: string, current: ActiveContactMode) {
  if (current.endsAt || current.overrideRouting) {
    return { modeId: current.previousModeId, endsAt: current.previousEndsAt };
  }
  const fallback = readModeRow(contactId, "current");
  return !fallback || current.modeId === fallback.id ? null : { modeId: fallback.id, endsAt: null };
}

/** The mode `endContactMode` would return to now: undefined with nothing to end, null when no mode is left. */
export function readModeAfterEnd(contactId: string, now: number): ContactNotificationMode | null | undefined {
  const current = getActiveContactMode(contactId, now);
  const revert = current && endRevertOf(contactId, current);
  return revert ? (resolveRevertTarget(contactId, revert.modeId, revert.endsAt, now)?.mode ?? null) : undefined;
}

/**
 * End the active mode with no replay (A4):
 * - Timed mode or one-off override: reverts to `previousModeId` (restoring `previousEndsAt`
 *   if still in the future, else falling back to Current).
 * - Permanent named mode: reverts to `Current` (or returns `{ active, ended: false }` when
 *   already on `Current` or when no `Current` mode exists).
 */
export function endContactMode(input: EndContactModeInput = {}): EndContactModeResult {
  const now = input.now ?? Date.now();
  const nowIso = new Date(now).toISOString();
  const contactId = resolveModeContactId(input.contactId);
  ensureOperatorModesSeeded(contactId, { now });

  const setBy = normalizeModeActor(input.setBy, DEFAULT_OPERATOR_ACTOR);
  const current = expireContactModeIfDue(contactId, now);
  if (!current) {
    return { active: null, ended: false };
  }

  const revert = endRevertOf(contactId, current);
  if (!revert) {
    return { active: current, ended: false };
  }

  const nextActive = runImmediateTransaction(() =>
    applyRevertInTransaction(contactId, revert.modeId, revert.endsAt, setBy, now),
  );
  armContactModeExpiryTimer();
  notifyModeChange(contactId, nextActive, nowIso);
  return { active: nextActive, ended: true };
}

// ---------------------------------------------------------------------------
// Scheduled mode expiry (A4)
// ---------------------------------------------------------------------------

/**
 * Contacts whose current corrupt `contact_active_modes` row (`contactId -> updatedAt`)
 * has been logged and skipped so the shared deadline timer cannot hot-spin on it (P3-7).
 */
const SKIPPED_CORRUPT_EXPIRIES_KEY = Symbol.for("player-one.notifications.contact-mode-skipped-corrupt-expiries");
const skippedCorruptExpiries = resolveGlobalSingleton<Map<string, string>>(
  SKIPPED_CORRUPT_EXPIRIES_KEY,
  () => new Map(),
);

function markSkippedCorruptModeExpiry(contactId: string, updatedAt: string, reason: string): void {
  if (skippedCorruptExpiries.get(contactId) === updatedAt) {
    return;
  }
  skippedCorruptExpiries.set(contactId, updatedAt);
  console.warn(
    `[contact-modes] skipping corrupt due active mode row for contact=${contactId} updatedAt=${updatedAt}: ${reason}`,
  );
}

function clearSkippedCorruptModeExpiry(contactId: string): void {
  skippedCorruptExpiries.delete(contactId);
}

function isSkippedCorruptModeExpiry(contactId: string, updatedAt: string): boolean {
  return skippedCorruptExpiries.get(contactId) === updatedAt;
}

/**
 * Earliest valid scheduled `endsAt` across all contacts (normalized to UTC ISO),
 * skipping corrupt rows and comparing parsed instants so offset timestamps (`+02:00`)
 * sort accurately and cannot spin the shared deadline timer (P3-7).
 */
export function nextContactModeExpiryAt(): string | null {
  const rows = getDb()
    .prepare("SELECT contactId, endsAt, updatedAt FROM contact_active_modes WHERE endsAt IS NOT NULL")
    .all() as DbRow[];
  let earliestMs = Number.POSITIVE_INFINITY;
  for (const row of rows) {
    const contactId = textFromUnknown(row.contactId);
    const endsAt = textFromUnknown(row.endsAt);
    const updatedAt = textFromUnknown(row.updatedAt);
    if (!contactId || !endsAt || isSkippedCorruptModeExpiry(contactId, updatedAt)) {
      continue;
    }
    const parsedMs = Date.parse(endsAt);
    if (!Number.isFinite(parsedMs)) {
      markSkippedCorruptModeExpiry(contactId, updatedAt, `unparseable endsAt '${endsAt}'`);
      continue;
    }
    if (parsedMs < earliestMs) {
      earliestMs = parsedMs;
    }
  }
  return Number.isFinite(earliestMs) ? new Date(earliestMs).toISOString() : null;
}

/**
 * Expire every contact active mode whose parsed `endsAt <= nowMs`, reverting each to its
 * previous mode (or fallback) with no replay (A4). Evaluates due timestamps in JS rather
 * than SQL string comparison so non-UTC offset timestamps (`+02:00`) expire cleanly instead
 * of spinning the timer; corrupt rows are logged and skipped (P3-7).
 */
export function expireDueContactModes(nowMs: number = Date.now()): string[] {
  const rows = getDb()
    .prepare("SELECT contactId, endsAt, updatedAt FROM contact_active_modes WHERE endsAt IS NOT NULL")
    .all() as DbRow[];
  const revertedContacts: string[] = [];
  for (const row of rows) {
    const contactId = textFromUnknown(row.contactId);
    const rawEndsAt = textFromUnknown(row.endsAt);
    const updatedAt = textFromUnknown(row.updatedAt);
    if (!contactId || isSkippedCorruptModeExpiry(contactId, updatedAt)) {
      continue;
    }
    const rawEndsAtMs = Date.parse(rawEndsAt);
    if (!Number.isFinite(rawEndsAtMs)) {
      markSkippedCorruptModeExpiry(contactId, updatedAt, `unparseable endsAt '${rawEndsAt}'`);
      continue;
    }
    if (rawEndsAtMs > nowMs) {
      continue;
    }
    try {
      const before = readActiveModeRow(contactId);
      if (!before?.endsAt) {
        continue;
      }
      const endsAtMs = Date.parse(before.endsAt);
      if (!Number.isFinite(endsAtMs) || endsAtMs > nowMs) {
        continue;
      }
      const after = expireContactModeIfDue(contactId, nowMs);
      if (after?.endsAt !== before.endsAt || after?.modeId !== before.modeId) {
        revertedContacts.push(contactId);
      }
    } catch (error) {
      markSkippedCorruptModeExpiry(contactId, updatedAt, error instanceof Error ? error.message : String(error));
    }
  }
  return revertedContacts;
}

const EXPIRY_TIMER_KEY = Symbol.for("player-one.notifications.contact-mode-expiry-timer");
const expiryTimer = resolveGlobalSingleton<DeadlineTimer>(EXPIRY_TIMER_KEY, () =>
  createDeadlineTimer({
    nextDue: () => nextContactModeExpiryAt(),
    runDue: () => runOrchestrationWrite(() => expireDueContactModes()),
  }),
);

export function startContactModeExpiryScheduler(): void {
  expiryTimer.start();
}

export function stopContactModeExpiryScheduler(): void {
  expiryTimer.stop();
  skippedCorruptExpiries.clear();
}

export function armContactModeExpiryTimer(): void {
  expiryTimer.arm();
}
