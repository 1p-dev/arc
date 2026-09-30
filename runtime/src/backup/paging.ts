// Paged lists and server-side "select all" for the Backups page.
//
// Plan: planning/backup-restore/full-export-import.md, "Paged lists" and
// "Server-side select all". The shapes are the shared contracts in
// full-contracts.ts; this module holds the rules behind them:
//
//   - the opaque keyset cursor every paged backup list hands out
//   - the page-size cap
//   - the in-memory pager a packer uses when its full list is cheap to build
//   - the section an export belongs to (the "..." sections filter on it)
//   - "all minus exclusions" resolved into explicit ids within a scope
//   - the v7 import resolution (a default collision rule plus a selection
//     mode) expanded over a preview's diff into the resolution the planner reads
//   - the preview's items, paged
//
// Pure and light on purpose: the handlers register synchronously at boot, so
// nothing here may reach the zip writer, the appliers or the packers.

import type { CollisionResolution } from "./apply-types.js";
import {
  INSTANCE_SELECTION_KEY,
  type ExportListKind,
  type ExportScopeV7,
  type ExportSection,
  type ExportStartRequest,
  type ImportItem,
  type ImportItemsRequest,
  type ImportResolutionV7,
  type Page,
  type SelectionMode,
  type SelectionV7,
} from "./full-contracts.js";
import type { EntityDiff, ImportResolution } from "./import-types.js";
import type { Selection } from "./manifest.js";
import type { CountContext, ListContext, ListedEntity, PackerPageRequest } from "./pack-types.js";

// ---------------------------------------------------------------------------
// Cursors and page size
// ---------------------------------------------------------------------------

/** Page size when a request names none. */
export const DEFAULT_PAGE_LIMIT = 50;

/** The largest page any backup list returns, whatever the request asks for. */
export const MAX_PAGE_LIMIT = 200;

/** A cursor longer than this was not issued by this server. */
const MAX_CURSOR_LENGTH = 2048;

/** Bumped when the cursor's fields change, so an old cursor is refused rather than misread. */
const CURSOR_VERSION = 1;

/** A malformed or foreign cursor. The handlers answer it with the error code `invalid_cursor`. */
export class InvalidCursorError extends Error {
  readonly code = "invalid_cursor";

  constructor(message = "cursor is malformed or was not issued by this list") {
    super(message);
    this.name = "InvalidCursorError";
  }
}

type CursorPart = "string" | "number";
type CursorPartValue<T extends CursorPart> = T extends "string" ? string : number;

/** A keyset position: the sort key of the last row served and the id that breaks ties. */
export interface KeysetPosition<
  K extends string | number = string | number,
  I extends string | number = string | number,
> {
  key: K;
  id: I;
}

/** Opaque cursor for a keyset position: base64url of a small versioned JSON object. */
export function encodeCursor(position: KeysetPosition): string {
  return Buffer.from(JSON.stringify({ v: CURSOR_VERSION, k: position.key, i: position.id }), "utf8").toString(
    "base64url",
  );
}

/** Reads a cursor this module issued, checking each part's type; anything else throws `InvalidCursorError`. */
export function decodeCursor<K extends CursorPart, I extends CursorPart>(
  cursor: unknown,
  shape: { key: K; id: I },
): KeysetPosition<CursorPartValue<K>, CursorPartValue<I>> {
  if (
    typeof cursor !== "string" ||
    cursor.length === 0 ||
    cursor.length > MAX_CURSOR_LENGTH ||
    !/^[A-Za-z0-9_-]+$/.test(cursor)
  ) {
    throw new InvalidCursorError();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw new InvalidCursorError();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new InvalidCursorError();
  }
  const { v, k, i } = parsed as Record<string, unknown>;
  if (v !== CURSOR_VERSION || !isCursorPart(k, shape.key) || !isCursorPart(i, shape.id)) {
    throw new InvalidCursorError();
  }
  return { key: k, id: i } as KeysetPosition<CursorPartValue<K>, CursorPartValue<I>>;
}

/** A request's cursor: absent (undefined, null or empty) means the first page. */
export function readCursor<K extends CursorPart, I extends CursorPart>(
  cursor: unknown,
  shape: { key: K; id: I },
): KeysetPosition<CursorPartValue<K>, CursorPartValue<I>> | null {
  if (cursor === undefined || cursor === null || cursor === "") {
    return null;
  }
  return decodeCursor(cursor, shape);
}

function isCursorPart(value: unknown, kind: CursorPart): value is string | number {
  return kind === "string" ? typeof value === "string" : typeof value === "number" && Number.isFinite(value);
}

/** Page size for a request: the default when none or not a number, otherwise between 1 and the cap. */
export function clampLimit(limit: unknown): number {
  if (typeof limit !== "number" || !Number.isFinite(limit)) {
    return DEFAULT_PAGE_LIMIT;
  }
  return Math.min(MAX_PAGE_LIMIT, Math.max(1, Math.floor(limit)));
}

// ---------------------------------------------------------------------------
// The in-memory pager
// ---------------------------------------------------------------------------

/** Sort key of a listed name: lowercased, so the order does not depend on case or on the server's locale. */
function nameSortKey(name: unknown): string {
  return typeof name === "string" ? name.toLowerCase() : "";
}

/** Code-unit order on (key, id); `localeCompare` would make the order, and so the cursor, depend on the locale. */
function compareKeyset(aKey: string, aId: string, bKey: string, bId: string): number {
  if (aKey !== bKey) {
    return aKey < bKey ? -1 : 1;
  }
  if (aId !== bId) {
    return aId < bId ? -1 : 1;
  }
  return 0;
}

function normaliseQuery(query: unknown): string {
  return typeof query === "string" ? query.trim().toLowerCase() : "";
}

/**
 * One page of a full list: filtered by eligibility and by a case-insensitive
 * query on name or id, sorted by lowercased name then id, and cut after the
 * cursor. `total` counts every match, not only what follows the cursor, so a
 * "select all" can say how many it covers. A repeated id is listed once.
 */
export function pageFromListed(items: readonly ListedEntity[], request: PackerPageRequest = {}): Page<ListedEntity> {
  const limit = clampLimit(request.limit);
  const after = readCursor(request.cursor, { key: "string", id: "string" });
  const needle = normaliseQuery(request.query);
  const seen = new Set<string>();
  const following: Array<{ key: string; item: ListedEntity }> = [];
  let total = 0;
  for (const item of items) {
    if (seen.has(item.id)) {
      continue;
    }
    seen.add(item.id);
    if (request.eligible && !request.eligible.has(item.id)) {
      continue;
    }
    const key = nameSortKey(item.name);
    if (needle && !key.includes(needle) && !item.id.toLowerCase().includes(needle)) {
      continue;
    }
    total += 1;
    if (after && compareKeyset(key, item.id, after.key, after.id) <= 0) {
      continue;
    }
    following.push({ key, item });
  }
  following.sort((a, b) => compareKeyset(a.key, a.item.id, b.key, b.item.id));
  const page = following.slice(0, limit);
  const last = page.at(-1);
  return {
    items: page.map(({ item }) => ({ id: item.id, name: item.name })),
    nextCursor: following.length > limit && last ? encodeCursor({ key: last.key, id: last.item.id }) : null,
    total,
  };
}

/** How many distinct ids of a full list are eligible: what `count` answers beside `pageFromListed`'s `total`. */
export function countListed(items: readonly ListedEntity[], eligible?: ReadonlySet<string>): number {
  const counted = new Set<string>();
  for (const item of items) {
    if (!eligible || eligible.has(item.id)) {
      counted.add(item.id);
    }
  }
  return counted.size;
}

type ListsAll = {
  list(selection: "all", context?: ListContext): ListedEntity[] | Promise<ListedEntity[]>;
};

/** A packer's `listPage` over its own `list("all")`, for the packers whose full list is cheap to build. */
export async function listPageFromAll(
  packer: ListsAll,
  request: PackerPageRequest,
  context?: ListContext,
): Promise<Page<ListedEntity>> {
  return pageFromListed(await packer.list("all", context), request);
}

/** A packer's `count` over its own `list("all")`. */
export async function countFromAll(packer: ListsAll, context?: CountContext): Promise<number> {
  return countListed(await packer.list("all", context), context?.eligible);
}

// ---------------------------------------------------------------------------
// Export sections and kinds
// ---------------------------------------------------------------------------

// Every section and kind once, checked against the contract's unions both ways
// by `satisfies`, so a name added there fails the type-check here.
const EXPORT_SECTION_NAMES = {
  projectBundle: true,
  agents: true,
  sharedSkills: true,
  flowsJobs: true,
  workspaces: true,
  memorySpaces: true,
  scheduledTasks: true,
  contacts: true,
  chats: true,
  other: true,
} as const satisfies Record<ExportSection, true>;

const EXPORT_LIST_KINDS = { full: true, selective: true, all: true } as const satisfies Record<ExportListKind, true>;

/** Every export section, in the contract's order. */
export const EXPORT_SECTIONS = Object.keys(EXPORT_SECTION_NAMES) as ExportSection[];

export function isExportSection(value: unknown): value is ExportSection {
  return typeof value === "string" && Object.hasOwn(EXPORT_SECTION_NAMES, value);
}

export function isExportListKind(value: unknown): value is ExportListKind {
  return typeof value === "string" && Object.hasOwn(EXPORT_LIST_KINDS, value);
}

/**
 * The "..." section a selective export belongs to, inferred from its
 * selection; null for a full backup. Moved from the UI's `categoryOf`
 * (`ui/src/pages/backups/ExportsList.tsx`) with its rules unchanged, including
 * that a key is present whenever it is set at all, an empty list included.
 */
export function exportSectionOf(selection: SelectionV7, scope?: ExportScopeV7): ExportSection | null {
  if (scope?.kind === "instance") {
    return null;
  }
  const s = selection;
  const projectLinkedCount = [
    s.projectSkills,
    s.agents,
    s.workspaces,
    s.memorySystems,
    s.flows,
    s.jobs,
    s.scheduledTasks,
    s.contactLists,
  ].filter(Boolean).length;
  if (projectLinkedCount >= 3) {
    return "projectBundle";
  }
  if (s.agents) {
    return "agents";
  }
  if (s.skills || s.systemNotes) {
    return "sharedSkills";
  }
  if (s.jobs || s.flows || s.flowProviders) {
    return "flowsJobs";
  }
  if (s.memorySystems) {
    return "memorySpaces";
  }
  if (s.workspaces) {
    return "workspaces";
  }
  if (s.scheduledTasks) {
    return "scheduledTasks";
  }
  if (s.contactLists) {
    return "contacts";
  }
  if (s.chats) {
    return "chats";
  }
  return "other";
}

// ---------------------------------------------------------------------------
// Server-side select all
// ---------------------------------------------------------------------------

/** The `exclude` of `backup.export.start`. */
export type SelectionExclusions = NonNullable<ExportStartRequest["exclude"]>;

/** Reads a request's `exclude`: absent is none; anything but an object of string lists is refused. */
export function parseSelectionExclusions(value: unknown): SelectionExclusions | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("backup: exclude must be an object of id lists");
  }
  for (const [key, ids] of Object.entries(value)) {
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) {
      throw new Error(`backup: exclude on '${key}' must be a list of ids`);
    }
  }
  return value as SelectionExclusions;
}

/**
 * "All minus exclusions", resolved into explicit ids per selection key.
 * `listIds` answers what `"all"` of a key means within the scope; a key with
 * no exclusions stays `"all"`. An exclusion is only meaningful against
 * `"all"`, so one on any other key (an explicit list, an absent key, the
 * `instance` singleton) is refused rather than ignored.
 */
export async function resolveSelectionExclusions(
  selection: SelectionV7,
  exclude: SelectionExclusions | undefined,
  listIds: (key: keyof Selection) => readonly string[] | Promise<readonly string[]>,
): Promise<SelectionV7> {
  const resolved: SelectionV7 = { ...selection };
  for (const [key, ids] of Object.entries(exclude ?? {}) as Array<[keyof SelectionV7, string[] | undefined]>) {
    if (!ids || ids.length === 0) {
      continue;
    }
    if (key === INSTANCE_SELECTION_KEY) {
      throw new Error("backup: the instance cannot be excluded from itself; leave it out of the selection instead");
    }
    if (!Object.hasOwn(selection, key) || selection[key] !== "all") {
      throw new Error(`backup: exclude on '${key}' needs that selection to be "all"`);
    }
    const excluded = new Set(ids);
    resolved[key] = [...new Set(await listIds(key))].filter((id) => !excluded.has(id));
  }
  return resolved;
}

// ---------------------------------------------------------------------------
// The v7 import resolution
// ---------------------------------------------------------------------------

const COLLISION_RESOLUTIONS = { overwrite: true, skip: true } as const satisfies Record<CollisionResolution, true>;

function isCollisionResolution(value: unknown): value is CollisionResolution {
  return typeof value === "string" && Object.hasOwn(COLLISION_RESOLUTIONS, value);
}

/** True for the v7 resolution shape, the one that carries a selection mode. */
export function isImportResolutionV7(value: unknown): value is ImportResolutionV7 {
  return Boolean(value) && typeof value === "object" && Object.hasOwn(value as object, "selection");
}

function stringList(value: unknown, what: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`backup: ${what} must be a list of <type>:<id> keys`);
  }
  return value as string[];
}

function readSelectionMode(value: unknown): SelectionMode {
  const mode = value && typeof value === "object" ? (value as { mode?: unknown }).mode : undefined;
  if (mode === "all") {
    return { mode, except: stringList((value as { except?: unknown }).except ?? [], "selection.except") };
  }
  if (mode === "some") {
    return { mode, ids: stringList((value as { ids?: unknown }).ids, "selection.ids") };
  }
  throw new Error('backup: selection.mode must be "all" or "some"');
}

/**
 * The v7 resolution expanded over the preview's diff into the resolution the
 * planner and the apply read. `defaultCollision` goes to every entity of the
 * diff and `collisionExceptions` override it: `perEntity` is only consulted
 * where the target already holds the entity, so this is exactly "every
 * collision without an exception", mapped and missing-dependency collisions
 * included, as the merge review sends it today. The selection becomes the
 * explicit key list; everything else is carried over unchanged.
 */
export function expandImportResolution(v7: ImportResolutionV7, entities: readonly EntityDiff[]): ImportResolution {
  const { defaultCollision, collisionExceptions, selection, ...rest } = v7;
  if (!isCollisionResolution(defaultCollision)) {
    throw new Error('backup: defaultCollision must be "overwrite" or "skip"');
  }
  const exceptions = Object.entries(collisionExceptions ?? {});
  const invalid = exceptions.find(([, value]) => !isCollisionResolution(value));
  if (invalid) {
    throw new Error(`backup: collision exception for '${invalid[0]}' must be "overwrite" or "skip"`);
  }
  const keys = [...new Set(entities.map((entity) => `${entity.type}:${entity.id}`))];
  // Built through a Map and `Object.fromEntries`, which define own properties:
  // a key such as `__proto__` from the request stays a key.
  const perEntity = new Map<string, CollisionResolution>(keys.map((key) => [key, defaultCollision]));
  for (const [key, value] of exceptions) {
    perEntity.set(key, value);
  }
  const mode = readSelectionMode(selection);
  let selectedEntityKeys: string[];
  if (mode.mode === "all") {
    const except = new Set(mode.except);
    selectedEntityKeys = keys.filter((key) => !except.has(key));
  } else {
    selectedEntityKeys = [...new Set(mode.ids)];
  }
  return { ...rest, perEntity: Object.fromEntries(perEntity), selectedEntityKeys };
}

// ---------------------------------------------------------------------------
// The preview's items
// ---------------------------------------------------------------------------

/**
 * One page of a preview's items in the diff's own order. The cursor names the
 * last item served by its `<type>:<id>` key, with its position as a hint, so a
 * page never depends on an offset; a key the diff no longer has (the preview
 * was run again) is an invalid cursor.
 */
export function pageImportItems(
  entities: readonly EntityDiff[],
  request: Pick<ImportItemsRequest, "cursor" | "limit" | "filter"> = {},
): Page<ImportItem> {
  const limit = clampLimit(request.limit);
  const after = readCursor(request.cursor, { key: "string", id: "number" });
  let start = 0;
  if (after) {
    const hinted = entities[after.id];
    const position =
      hinted && `${hinted.type}:${hinted.id}` === after.key
        ? after.id
        : entities.findIndex((entity) => `${entity.type}:${entity.id}` === after.key);
    if (position < 0) {
      throw new InvalidCursorError("cursor names an item this preview no longer has");
    }
    start = position + 1;
  }
  const filter = request.filter ?? {};
  const needle = normaliseQuery(filter.query);
  const matches = (entity: EntityDiff): boolean =>
    (!filter.action || entity.action === filter.action) &&
    (!filter.type || entity.type === filter.type) &&
    (!needle || nameSortKey(entity.name).includes(needle) || entity.id.toLowerCase().includes(needle));

  const items: ImportItem[] = [];
  let total = 0;
  let lastIndex = -1;
  let more = false;
  entities.forEach((entity, index) => {
    if (!matches(entity)) {
      return;
    }
    total += 1;
    if (index < start) {
      return;
    }
    if (items.length < limit) {
      items.push(toImportItem(entity));
      lastIndex = index;
    } else {
      more = true;
    }
  });
  const last = entities[lastIndex];
  return {
    items,
    nextCursor: more && last ? encodeCursor({ key: `${last.type}:${last.id}`, id: lastIndex }) : null,
    total,
  };
}

function toImportItem(entity: EntityDiff): ImportItem {
  return {
    type: entity.type,
    id: entity.id,
    name: entity.name,
    action: entity.action,
    missing: entity.missing ?? [],
    addedBy: entity.addedBy ?? null,
    dependencyReason: entity.dependencyReason ?? null,
  };
}
