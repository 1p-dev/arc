/**
 * Reads and changes the app rail (`rail.ts` has the shape and the rules), for the gateway methods (`rpc.ts`) and the
 * agent's `apps` tool. Who may call is the caller's check, as for pages.
 *
 * One writer: this module, through `updateUiPrefs`, the transaction the pages list is written in. `ui.prefs.set`
 * refuses the key (`RESERVED_UI_PREFS_KEYS`). Every change reads the stored value again inside that transaction, so two
 * changes at once both hold.
 *
 * Under explicit `v: 2` membership:
 * - An absent `apps.rail` row is a new, empty ribbon (never filled from pre-ribbon project pins or default placements).
 * - A read (`read()`, `full()`, `apps.rail.get`) NEVER writes: legacy `v: 1` completion is computed in memory and
 *   stored only on the next explicit write.
 * - Stored `v: 2` entries show while their target exists, never gated on `is_pinned` or `onMenu` (so full restore
 *   preserves project entries even for older backups that did not carry `is_pinned`).
 * - No write drops an entry for being gone: entries leave only on an explicit remove, unpin, off-menu, or delete-page
 *   act. Dead or trashed entries and unknown entry kinds stay in storage (filtered for showing only, and live picks
 *   alone count toward `RAIL_PICKS_MAX`). One exception applies at `v: 1 -> v: 2` conversion: projects no longer pinned
 *   and pages off the menu stay off, and unreadable `apps.pages` / `apps.placements` refuse conversion without writing.
 * - Project pin + ribbon and page `onMenu` + ribbon each commit in one SQLite transaction.
 */

import type { DatabaseSync } from "node:sqlite";
import { ACTIVE_SESSION_INDEX_WHERE } from "../chat-catalog/live-row.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { isProjectEntityAbsent } from "../projects/entity-presence.js";
import { emitProjectsChanged } from "../projects/events.js";
import { getProject, writeProjectPinnedInTx } from "../projects/store.js";
import { readUiPrefs, updateUiPrefs, type UiPrefs } from "../ui-prefs/store.js";
import { appsLog, safeErrorCode, type AppsLog } from "./apps-log.js";
import { emitAppsChanged } from "./events.js";
import { isBuiltInPageId } from "./pages.js";
import { areAppPagesPrefsReadable, readAppPages } from "./placements.js";
import {
  APP_RAIL_PREFS_KEY,
  applyRailChange,
  applyRailReplace,
  extractUnknownRailEntries,
  fullRail,
  fullRailForWrite,
  fullRailV1,
  fullRailV1ForWrite,
  liveRail,
  railChangeRefusal,
  railShows,
  railsEqual,
  readStoredRail,
  sameRailEntry,
  serializeRailEntries,
  type RailAddedBy,
  type RailChange,
  type RailEntry,
  type RailEntryId,
  type RailInUse,
  type RailRefusal,
  type RailSyncChange,
} from "./rail.js";
import type { AppsRefusal, AppsService } from "./service.js";
import type { AppPage } from "./types.js";

/** The rail could not be read, and the minimal default order was answered in its place. Never changes once shipped. */
export const APP_RAIL_UNREADABLE_EVT = "app-rail-unreadable";

export const RAIL_UNREADABLE_REFUSAL: RailRefusal = {
  ok: false,
  code: "not_allowed",
  message: "The saved ribbon order couldn't be read, so it wasn't overwritten.",
};

export const RAIL_PAGES_UNREADABLE_REFUSAL: RailRefusal = {
  ok: false,
  code: "not_allowed",
  message: "The saved pages list couldn't be read, so the ribbon wasn't rewritten.",
};

export type RailChangeResult = { ok: true; entries: RailEntry[] } | RailRefusal | AppsRefusal;

export type RailChangeOptions = {
  addedBy: RailAddedBy;
  /** Sets a page on or off the menu together with the rail change in one transaction. */
  pages: Pick<AppsService, "updatePage">;
};

/** Function-typed members, as `AppsService` has: a caller or a test holds one apart from the object. */
export type AppsRail = {
  /** The stored entries still showing, empty when nothing is stored or it cannot be read. Never writes. */
  read: () => RailEntry[];
  /** The whole rail in order, but its fixed bottom group. Never writes. */
  full: () => RailEntry[];
  change: (change: RailChange, options: RailChangeOptions) => Promise<RailChangeResult>;
};

export type NextRailStatus = "wrote" | "noop" | "unreadable" | "unreadable_pages";

/** Which of these chats are live: in the catalogue, not deleted and not in the Trash. One primary-key query. */
function liveChatKeys(keys: readonly string[], db: DatabaseSync): Set<string> {
  if (keys.length === 0) {
    return new Set();
  }
  const rows = db
    .prepare(
      `SELECT sessionKey FROM session_index
        WHERE sessionKey IN (SELECT value FROM json_each(?)) AND ${ACTIVE_SESSION_INDEX_WHERE}`,
    )
    .all(JSON.stringify(keys)) as Array<{ sessionKey: string }>;
  return new Set(rows.map((row) => row.sessionKey));
}

function allProjectIdsFromDb(db: DatabaseSync): string[] {
  return (db.prepare("SELECT id FROM projects ORDER BY created_at, id").all() as Array<{ id: string }>).map(
    (row) => row.id,
  );
}

function pinnedProjectIdsFromDb(db: DatabaseSync): string[] {
  return (
    db.prepare("SELECT id FROM projects WHERE is_pinned = 1 ORDER BY created_at, id").all() as Array<{ id: string }>
  ).map((row) => row.id);
}

function readInUse(stored: readonly RailEntry[], db: DatabaseSync, pagesOverride?: readonly AppPage[]): RailInUse {
  const chats = liveChatKeys(
    stored.filter((entry) => entry.kind === "chat").map((entry) => entry.ref),
    db,
  );
  const pages = pagesOverride ?? readAppPages(db);
  return {
    pinnedProjectIds: pinnedProjectIdsFromDb(db),
    menuPageIds: pages.filter((page) => page.onMenu && !isBuiltInPageId(page.id)).map((page) => page.id),
    existingProjectIds: allProjectIdsFromDb(db),
    existingPageIds: pages.filter((page) => !isBuiltInPageId(page.id)).map((page) => page.id),
    // An agent nobody can answer for (the config is still loading) is kept: only a positive "gone" drops an entry.
    exists: (entry) => (entry.kind === "chat" ? chats.has(entry.ref) : !isProjectEntityAbsent("agent", entry.ref)),
  };
}

/** Pure read: never mutates `ui_preferences`, even for legacy `v: 1` rows. */
function readEffective(
  db: DatabaseSync,
  log: AppsLog,
): { kind: "absent" | "v1" | "v2" | "unreadable"; entries: RailEntry[]; inUse: RailInUse } {
  const parsed = readStoredRail(readUiPrefs(db)[APP_RAIL_PREFS_KEY]);
  if (parsed.kind === "absent") {
    return { kind: "absent", entries: [], inUse: readInUse([], db) };
  }
  if (parsed.kind === "unreadable") {
    log.warn({ evt: APP_RAIL_UNREADABLE_EVT, cause: "invalid_rail_state" });
    return { kind: "unreadable", entries: [], inUse: readInUse([], db) };
  }
  const inUse = readInUse(parsed.entries, db);
  if (parsed.kind === "v1") {
    return { kind: "v1", entries: fullRailV1(parsed.entries, inUse), inUse };
  }
  return { kind: "v2", entries: liveRail(parsed.entries, inUse), inUse };
}

/** Whether there is such a thing to put on the rail. */
function entryExists(entry: RailEntryId, db: DatabaseSync): boolean {
  switch (entry.kind) {
    case "builtin":
      return true;
    case "project":
      return getProject(entry.ref) !== null;
    case "page":
      return readAppPages(db).some((page) => page.id === entry.ref);
    case "chat":
      return liveChatKeys([entry.ref], db).has(entry.ref);
    case "agent":
      return !isProjectEntityAbsent("agent", entry.ref);
  }
}

export type NextRailOptions = {
  /** Post-change pages list (when writing alongside `apps.pages`). */
  pages?: readonly AppPage[];
  /** Pre-change pages list for computing the legacy `v: 1` baseline before a page mutation. */
  baselinePages?: readonly AppPage[];
  /** Pre-change pinned project IDs for computing the legacy `v: 1` baseline before a pin mutation. */
  baselinePinnedProjectIds?: readonly string[];
  log?: AppsLog;
};

/**
 * Computes the next `apps.rail` pref patch and status for one or more explicit changes inside an active
 * `updateUiPrefs` transaction:
 * - Never overwrites an unreadable `apps.rail` row.
 * - Never rewrites a `v: 1` row when stored `apps.pages` or `apps.placements` do not parse (`areAppPagesPrefsReadable`
 *   alone; passed baselines never override it).
 * - Never drops an entry for being gone; entries leave only by an explicit removal change.
 * - Never creates a row when removing non-built-ins from an absent (new) ribbon.
 */
export function nextRailPrefsWithStatus(
  prefs: UiPrefs,
  changes: readonly RailSyncChange[],
  addedBy: RailAddedBy,
  db: DatabaseSync = getPlayerOneDb(),
  options: NextRailOptions = {},
): { status: NextRailStatus; patch: UiPrefs } {
  if (changes.length === 0) {
    return { status: "noop", patch: {} };
  }
  const rawStored = prefs[APP_RAIL_PREFS_KEY];
  const parsed = readStoredRail(rawStored);
  if (parsed.kind === "unreadable") {
    (options.log ?? appsLog()).warn({ evt: APP_RAIL_UNREADABLE_EVT, cause: "invalid_rail_state" });
    return { status: "unreadable", patch: {} };
  }
  if (parsed.kind === "v1" && !areAppPagesPrefsReadable(prefs)) {
    (options.log ?? appsLog()).warn({ evt: APP_RAIL_UNREADABLE_EVT, cause: "unreadable_pages_prefs" });
    return { status: "unreadable_pages", patch: {} };
  }
  if (parsed.kind === "absent" && changes.every((c) => c.op === "remove" && c.entry.kind !== "builtin")) {
    return { status: "noop", patch: {} };
  }
  const unknown = extractUnknownRailEntries(rawStored);
  const storedEntries = parsed.kind === "absent" ? [] : parsed.entries;
  let rail: RailEntry[];
  if (parsed.kind === "v1") {
    const baselinePages = options.baselinePages ?? options.pages ?? readAppPages(db);
    const v1InUse: RailInUse = {
      pinnedProjectIds: options.baselinePinnedProjectIds ?? pinnedProjectIdsFromDb(db),
      menuPageIds: baselinePages.filter((page) => page.onMenu && !isBuiltInPageId(page.id)).map((page) => page.id),
      exists: () => true,
    };
    rail = fullRailV1ForWrite(storedEntries, v1InUse);
  } else {
    rail = fullRailForWrite(storedEntries);
  }
  const start = rail;
  let leavesLine = false;
  for (const change of changes) {
    if (change.op === "remove" && storedEntries.some((item) => sameRailEntry(item, change.entry))) {
      leavesLine = true;
    }
    if (change.op === "add" && railShows(rail, change.entry)) {
      continue;
    }
    if (change.op === "replace") {
      rail = applyRailReplace(rail, change.entry, change.replaces, addedBy);
      continue;
    }
    rail = applyRailChange(rail, change, addedBy);
  }
  if (parsed.kind === "v2" && railsEqual(start, rail) && !leavesLine) {
    return { status: "noop", patch: {} };
  }
  if (parsed.kind === "absent" && railsEqual(start, rail)) {
    return { status: "noop", patch: {} };
  }
  const serialized = serializeRailEntries(rail, unknown);
  return { status: "wrote", patch: { [APP_RAIL_PREFS_KEY]: { v: 2, entries: serialized } } };
}

/** Convenience wrapper returning only the pref patch. */
export function nextRailPrefs(
  prefs: UiPrefs,
  changes: readonly RailSyncChange[],
  addedBy: RailAddedBy,
  db: DatabaseSync = getPlayerOneDb(),
  options: NextRailOptions = {},
): UiPrefs {
  return nextRailPrefsWithStatus(prefs, changes, addedBy, db, options).patch;
}

/**
 * Updates `projects.is_pinned` and `apps.rail` in ONE SQLite transaction. If `apps.rail` is unreadable, `apps.pages` /
 * `apps.placements` do not parse during a `v: 1` conversion, or the `ui_preferences` write fails, the whole
 * transaction rolls back so `projects.is_pinned` stays unchanged and no events emit.
 */
export function setProjectPinnedWithRail(
  projectId: string,
  pinned: boolean,
  options: {
    addedBy: RailAddedBy;
    before?: RailEntryId;
    db?: DatabaseSync;
    log?: AppsLog;
  },
): { ok: true; pinChanged: boolean; railChanged: boolean } | RailRefusal {
  const db = options.db ?? getPlayerOneDb();
  const log = options.log ?? appsLog();
  let pinChanged = false;
  let railChanged = false;
  const railState: { status: NextRailStatus } = { status: "noop" };
  const railChange: RailChange = {
    op: pinned ? "add" : "remove",
    entry: { kind: "project", ref: projectId },
    ...(options.before ? { before: options.before } : {}),
  };

  db.exec("BEGIN IMMEDIATE");
  try {
    const baselinePinnedProjectIds = pinnedProjectIdsFromDb(db);
    pinChanged = writeProjectPinnedInTx(db, projectId, pinned);
    const written = updateUiPrefs(
      (prefs) => {
        const res = nextRailPrefsWithStatus(prefs, [railChange], options.addedBy, db, {
          baselinePinnedProjectIds,
          log,
        });
        railState.status = res.status;
        return res.patch;
      },
      db,
      { emit: false },
    );
    if (railState.status === "unreadable" || railState.status === "unreadable_pages") {
      db.exec("ROLLBACK");
      return railState.status === "unreadable" ? RAIL_UNREADABLE_REFUSAL : RAIL_PAGES_UNREADABLE_REFUSAL;
    }
    db.exec("COMMIT");
    railChanged = Object.keys(written).length > 0;
  } catch (error) {
    if (db.isTransaction) {
      db.exec("ROLLBACK");
    }
    throw error;
  }

  if (pinChanged) {
    emitProjectsChanged({ action: "pin_set", projectId, pinned });
  }
  if (railChanged) {
    emitAppsChanged();
  }
  return { ok: true, pinChanged, railChanged };
}

/** Writes the changed order, and answers its status. */
function writeChange(change: RailChange, addedBy: RailAddedBy, db: DatabaseSync, log: AppsLog): NextRailStatus {
  let status: NextRailStatus = "noop";
  updateUiPrefs(
    (prefs) => {
      const res = nextRailPrefsWithStatus(prefs, [change], addedBy, db, { log });
      status = res.status;
      return res.patch;
    },
    db,
    { emit: false },
  );
  return status;
}

export function createAppsRail(deps: { log?: AppsLog } = {}): AppsRail {
  const log = () => deps.log ?? appsLog();
  const read = (): RailEntry[] => {
    try {
      return readEffective(getPlayerOneDb(), log()).entries;
    } catch (error) {
      log().warn({ evt: APP_RAIL_UNREADABLE_EVT, cause: safeErrorCode(error) });
      return [];
    }
  };
  const readFull = (): RailEntry[] => {
    const db = getPlayerOneDb();
    const effective = readEffective(db, log());
    if (effective.kind === "v1") {
      return effective.entries;
    }
    return fullRail(effective.entries, effective.inUse);
  };
  return {
    read,
    full: readFull,
    async change(change, options) {
      const db = getPlayerOneDb();
      const logger = log();
      const prefs = readUiPrefs(db);
      const current = readStoredRail(prefs[APP_RAIL_PREFS_KEY]);
      if (current.kind === "unreadable") {
        logger.warn({ evt: APP_RAIL_UNREADABLE_EVT, cause: "invalid_rail_state" });
        return RAIL_UNREADABLE_REFUSAL;
      }
      if (current.kind === "v1" && !areAppPagesPrefsReadable(prefs)) {
        logger.warn({ evt: APP_RAIL_UNREADABLE_EVT, cause: "unreadable_pages_prefs" });
        return RAIL_PAGES_UNREADABLE_REFUSAL;
      }
      const { op, entry } = change;
      const rail = readFull();
      const refusal = railChangeRefusal(rail, change);
      if (refusal) {
        return refusal;
      }
      const storedEntries = current.kind === "absent" ? [] : current.entries;
      const storedUnhidden = storedEntries.some((item) => sameRailEntry(item, entry) && !item.hidden);
      // Already as asked: a second press or a second agent changes nothing, not even the entry's place.
      // For remove, check stored entries too so trashed or hidden stored entries can still be removed.
      if (op === "add" && railShows(rail, entry)) {
        return { ok: true, entries: read() };
      }
      if (op === "remove" && !railShows(rail, entry) && !storedUnhidden) {
        return { ok: true, entries: read() };
      }
      if (op === "add" && !entryExists(entry, db)) {
        return { ok: false, code: "not_found", message: `There is no such ${entry.kind}.` };
      }
      // Project pin and ribbon commit in one SQLite transaction when the project exists.
      if (op !== "move" && entry.kind === "project" && (op === "add" || getProject(entry.ref) !== null)) {
        const result = setProjectPinnedWithRail(entry.ref, op === "add", {
          addedBy: options.addedBy,
          before: change.before,
          db,
          log: logger,
        });
        if (!result.ok) {
          return result;
        }
        return { ok: true, entries: read() };
      }
      // Page onMenu and ribbon commit in one SQLite transaction via updateAppPages when the page exists.
      if (
        op !== "move" &&
        entry.kind === "page" &&
        (op === "add" || readAppPages(db).some((page) => page.id === entry.ref))
      ) {
        if (!areAppPagesPrefsReadable(prefs)) {
          logger.warn({ evt: APP_RAIL_UNREADABLE_EVT, cause: "unreadable_pages_prefs" });
          return RAIL_PAGES_UNREADABLE_REFUSAL;
        }
        const result = await options.pages.updatePage({
          id: entry.ref,
          onMenu: op === "add",
          railChange: { change, addedBy: options.addedBy },
        });
        if (!result.ok) {
          return result;
        }
        return { ok: true, entries: read() };
      }
      const status = writeChange(change, options.addedBy, db, logger);
      if (status === "unreadable") {
        return RAIL_UNREADABLE_REFUSAL;
      }
      if (status === "unreadable_pages") {
        return RAIL_PAGES_UNREADABLE_REFUSAL;
      }
      if (status === "wrote" || op !== "move") {
        emitAppsChanged();
      }
      return { ok: true, entries: read() };
    },
  };
}

let shared: AppsRail | null = null;

export function getAppsRail(): AppsRail {
  shared ??= createAppsRail();
  return shared;
}
