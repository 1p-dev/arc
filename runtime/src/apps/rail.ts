/**
 * The app rail (the strip of entries at the far left of every page): its saved order across the top and bottom zones,
 * what is hidden, and the entries put on it. "Rail" and never "ribbon" in the code, where a ribbon is the band the
 * working animation draws.
 *
 * Stored in `ui.prefs` under `apps.rail.zones` (`{ v: 3, entries: RailEntry[] }`). The legacy key `apps.rail` (`v: 1`
 * or `v: 2`) is read-only fallback when `apps.rail.zones` is absent and is never written again, so going back a version
 * finds a person's old ribbon as it was. Membership is explicit: an absent row is a new ribbon holding top Chats,
 * Inbox and bottom Dashboard. An unreadable row is never treated as new and never overwritten.
 *
 * This module is the shape and the rules, pure. Reading and writing are in `rail-store.ts`.
 */

import { isValidAgentId, normalizeAgentId } from "../routing/session-key.js";
import { isWellFormedSessionKey, normalizeSessionKey } from "../sessions/session-key-utils.js";
import { isBuiltInPageId, isPageId, readProjectId } from "./pages.js";

/** Legacy key (`v: 1` / `v: 2`), read-only when `apps.rail.zones` is absent and never written again. */
export const APP_RAIL_LEGACY_PREFS_KEY = "apps.rail";
export const APP_RAIL_PREFS_KEY = "apps.rail.zones";

export const RAIL_ENTRY_KINDS = ["builtin", "project", "page", "chat", "agent"] as const;
export type RailEntryKind = (typeof RAIL_ENTRY_KINDS)[number];

export const RAIL_ZONES = ["top", "bottom"] as const;
export type RailZone = (typeof RAIL_ZONES)[number];

export const RAIL_OPS = ["add", "remove", "move"] as const;
export type RailOp = (typeof RAIL_OPS)[number];

/** Built-in movable entries on a new ribbon, per zone, in screen order (top to bottom). */
export const RAIL_DEFAULT_TOP_KEYS: readonly string[] = ["chats", "inbox"];
export const RAIL_DEFAULT_BOTTOM_KEYS: readonly string[] = ["dashboard"];
export const RAIL_MOVABLE_BUILTIN_KEYS: readonly string[] = [...RAIL_DEFAULT_TOP_KEYS, ...RAIL_DEFAULT_BOTTOM_KEYS];

/** Fixed built-in entries, never stored. Only `settings` is valid as `before` (the last place of the bottom zone). */
export const RAIL_SETTINGS_KEY = "settings";
export const RAIL_FIXED_TOP_KEYS: readonly string[] = ["project"];
export const RAIL_FIXED_BOTTOM_KEYS: readonly string[] = [RAIL_SETTINGS_KEY, "trash", "account"];
export const RAIL_FIXED_KEYS: readonly string[] = [...RAIL_FIXED_TOP_KEYS, ...RAIL_FIXED_BOTTOM_KEYS];

/** Retired built-ins from v1/v2 ribbons: dropped on conversion and refused in words when sent by an older page. */
export const RAIL_RETIRED_KEYS: readonly string[] = ["all", "manage", "search"];

/** The built-in entries a person may take off. Every other one stays, so nobody can lock himself out. */
export const RAIL_REMOVABLE_KEYS: readonly string[] = ["dashboard"];

/** Legacy v1 top-group built-ins in their old default order, used only when completing an incomplete v1 row. */
const LEGACY_V1_TOP_KEYS: readonly string[] = ["chats", "inbox"];

/** The most chats and agents put on the rail (both zones together). Projects and pages have limits of their own. */
export const RAIL_PICKS_MAX = 50;
const RAIL_CHAT_KEY_MAX_CHARS = 512;

/** `ref` is the built-in's key, the project's id, the page's id, the chat's key or the agent's id. */
export type RailEntryId = { kind: RailEntryKind; ref: string };
export type RailAddedBy = "person" | "system" | `agent:${string}`;
/** `hidden` is only ever set on a built-in entry that may be taken off. */
export type RailEntry = RailEntryId & { zone: RailZone; hidden?: boolean; addedBy: RailAddedBy };
export type RailState = { v: 3; entries: RailEntry[] };
export type ParsedRail =
  | { kind: "absent" }
  | { kind: "v1"; entries: RailEntry[] }
  | { kind: "v2"; entries: RailEntry[] }
  | { kind: "v3"; entries: RailEntry[] }
  | { kind: "unreadable" };

/** One change, never a whole list: a window with an old copy cannot undo what somebody else just did. */
export type RailChange = { op: RailOp; entry: RailEntryId; zone?: RailZone; before?: RailEntryId };

/** Internal sync change supporting in-place page replacement (`apps.place` with `replaces`). */
export type RailSyncChange = RailChange | { op: "replace"; entry: RailEntryId; replaces: RailEntryId };

/** An entry from a newer build (unknown `kind` or unknown `builtin` ref) kept verbatim on writes, never shown. */
export type PreservedUnknownEntry = {
  /** Known entries that stood before this one (nearest first), so it stays near its slot even if a neighbor leaves. */
  after: RailEntryId[];
  raw: Record<string, unknown>;
};

/**
 * The codes are ones the tool boundary already knows as refusals (`agents/tools/tool-refusal.ts`), since the `apps`
 * tool passes them on.
 */
export type RailRefusal = { ok: false; code: "invalid_params" | "not_allowed" | "not_found"; message: string };

/** What the other stores say exists and is in use now. */
export type RailInUse = {
  /** Projects with `is_pinned = 1` (used only for legacy `v: 1` display and one-time conversion). */
  pinnedProjectIds: readonly string[];
  /** Non-dashboard pages with `onMenu = true` (used only for legacy `v: 1` display and one-time conversion). */
  menuPageIds: readonly string[];
  /** All existing project IDs (for showing `v: 2` / `v: 3` project entries regardless of `is_pinned`). Defaults to `pinnedProjectIds`. */
  existingProjectIds?: readonly string[];
  /** All existing non-dashboard page IDs (for showing `v: 2` / `v: 3` page entries regardless of `onMenu`). Defaults to `menuPageIds`. */
  existingPageIds?: readonly string[];
  exists: (entry: RailEntryId) => boolean;
};

export function readRailZone(value: unknown): RailZone | null {
  return value === "top" || value === "bottom" ? value : null;
}

export function isFixedBuiltIn(entry: RailEntryId): boolean {
  return entry.kind === "builtin" && RAIL_FIXED_KEYS.includes(entry.ref);
}

export function isRetiredBuiltIn(entry: RailEntryId): boolean {
  return entry.kind === "builtin" && RAIL_RETIRED_KEYS.includes(entry.ref);
}

function isSettingsBuiltIn(entry: RailEntryId): boolean {
  return entry.kind === "builtin" && entry.ref === RAIL_SETTINGS_KEY;
}

function isRemovableBuiltIn(entry: RailEntryId): boolean {
  return entry.kind === "builtin" && RAIL_REMOVABLE_KEYS.includes(entry.ref);
}

function defaultZoneFor(entry: RailEntryId): RailZone {
  return entry.kind === "builtin" && RAIL_DEFAULT_BOTTOM_KEYS.includes(entry.ref) ? "bottom" : "top";
}

function orderByZones(entries: readonly RailEntry[]): RailEntry[] {
  return [...entries.filter((entry) => entry.zone === "top"), ...entries.filter((entry) => entry.zone === "bottom")];
}

export function sameRailEntry(a: RailEntryId, b: RailEntryId): boolean {
  return a.kind === b.kind && a.ref === b.ref;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** An entry named from outside (a stored value, an RPC frame, a tool call) in its one spelling, or null. */
export function readRailEntryId(value: unknown): RailEntryId | null {
  if (!isPlainObject(value) || typeof value.ref !== "string") {
    return null;
  }
  const ref = value.ref;
  switch (value.kind) {
    case "builtin":
      return RAIL_MOVABLE_BUILTIN_KEYS.includes(ref) || RAIL_FIXED_KEYS.includes(ref) || RAIL_RETIRED_KEYS.includes(ref)
        ? { kind: "builtin", ref }
        : null;
    case "project": {
      const projectId = readProjectId(ref);
      return projectId ? { kind: "project", ref: projectId } : null;
    }
    case "page":
      // The Dashboard page is the built-in entry `dashboard`; as a page it would stand on the rail twice.
      return isPageId(ref) && !isBuiltInPageId(ref) ? { kind: "page", ref } : null;
    case "chat":
      return ref.length <= RAIL_CHAT_KEY_MAX_CHARS && isWellFormedSessionKey(ref)
        ? { kind: "chat", ref: normalizeSessionKey(ref) }
        : null;
    case "agent":
      return isValidAgentId(ref) ? { kind: "agent", ref: normalizeAgentId(ref) } : null;
    default:
      return null;
  }
}

function readAddedBy(value: unknown): RailAddedBy {
  if (value === "person") {
    return "person";
  }
  const agentId = typeof value === "string" && value.startsWith("agent:") ? value.slice("agent:".length) : "";
  return isValidAgentId(agentId) ? `agent:${normalizeAgentId(agentId)}` : "system";
}

function parseRailEntries(list: readonly unknown[], version: 1 | 2 | 3, capPicks: boolean): RailEntry[] {
  const entries: RailEntry[] = [];
  const seen = new Set<string>();
  let picks = 0;
  for (const raw of list) {
    const id = readRailEntryId(raw);
    if (!id || isFixedBuiltIn(id) || isRetiredBuiltIn(id)) {
      continue;
    }
    const rawObj = raw as Record<string, unknown>;
    const zone = version === 3 ? (readRailZone(rawObj.zone) ?? defaultZoneFor(id)) : defaultZoneFor(id);
    const key = `${id.kind}/${id.ref}`;
    if (seen.has(key) || (capPicks && isPick(id) && picks >= RAIL_PICKS_MAX)) {
      continue;
    }
    seen.add(key);
    picks += isPick(id) ? 1 : 0;
    entries.push({
      ...id,
      zone,
      ...(rawObj.hidden === true && isRemovableBuiltIn(id) ? { hidden: true } : {}),
      addedBy: readAddedBy(rawObj.addedBy),
    });
  }
  if (version === 3) {
    return orderByZones(entries);
  }
  // Legacy v1/v2 kept built-in top entries before middle entries; both become the top zone, with Dashboard in bottom.
  const topBuiltins = entries.filter((entry) => entry.zone === "top" && entry.kind === "builtin");
  const topRest = entries.filter((entry) => entry.zone === "top" && entry.kind !== "builtin");
  const bottom = entries.filter((entry) => entry.zone === "bottom");
  return [...topBuiltins, ...topRest, ...bottom];
}

function capLivePicks(entries: readonly RailEntry[]): RailEntry[] {
  let picks = 0;
  return entries.filter((entry) => {
    if (!isPick(entry)) {
      return true;
    }
    if (picks >= RAIL_PICKS_MAX) {
      return false;
    }
    picks += 1;
    return true;
  });
}

function isPreservableUnknownEntry(raw: unknown): raw is Record<string, unknown> {
  if (!isPlainObject(raw) || typeof raw.kind !== "string" || raw.kind.length === 0) {
    return false;
  }
  if (!(RAIL_ENTRY_KINDS as readonly string[]).includes(raw.kind)) {
    return true;
  }
  return (
    raw.kind === "builtin" &&
    typeof raw.ref === "string" &&
    raw.ref.length > 0 &&
    !RAIL_MOVABLE_BUILTIN_KEYS.includes(raw.ref) &&
    !RAIL_FIXED_KEYS.includes(raw.ref) &&
    !RAIL_RETIRED_KEYS.includes(raw.ref)
  );
}

/** Extracts unknown future entry kinds/built-ins with their nearest preceding known anchors so writes never drop them. */
export function extractUnknownRailEntries(value: unknown): PreservedUnknownEntry[] {
  if (!isPlainObject(value) || (value.v !== 1 && value.v !== 2 && value.v !== 3) || !Array.isArray(value.entries)) {
    return [];
  }
  const unknown: PreservedUnknownEntry[] = [];
  const precedingByZone: Record<RailZone, RailEntryId[]> = { top: [], bottom: [] };
  const precedingAll: RailEntryId[] = [];
  for (const raw of value.entries as unknown[]) {
    const id = readRailEntryId(raw);
    if (id && !isFixedBuiltIn(id) && !isRetiredBuiltIn(id)) {
      if (value.v === 3) {
        const zone = readRailZone((raw as Record<string, unknown>).zone) ?? defaultZoneFor(id);
        precedingByZone[zone].unshift(id);
        precedingAll.unshift(id);
      } else if (defaultZoneFor(id) !== "bottom") {
        // In v1/v2 rows, Dashboard moves to bottom while everything else becomes top; never anchor an old unknown
        // entry to Dashboard or entries after Manage/Search/All would drift into the bottom zone.
        precedingByZone.top.unshift(id);
      }
      continue;
    }
    if (isPreservableUnknownEntry(raw)) {
      if (value.v === 3) {
        const unknownZone = readRailZone(raw.zone);
        unknown.push({ after: [...(unknownZone ? precedingByZone[unknownZone] : precedingAll)], raw });
      } else {
        unknown.push({ after: [...precedingByZone.top], raw });
      }
    }
  }
  return unknown;
}

/**
 * Re-inserts preserved unknown entries near their original anchors when writing `apps.rail.zones` (`v: 3`).
 * An unknown entry coming from an older `v: 1`/`v: 2` row has no `zone`; it receives the zone of the neighbor it is
 * kept beside and keeps that zone through later changes.
 */
export function serializeRailEntries(
  known: readonly RailEntry[],
  unknown: readonly PreservedUnknownEntry[],
): unknown[] {
  if (unknown.length === 0) {
    return [...known];
  }
  const atStart: Record<RailZone, Record<string, unknown>[]> = { top: [], bottom: [] };
  const afterIndex: Record<string, unknown>[][] = known.map(() => []);
  const atEnd: Record<RailZone, Record<string, unknown>[]> = { top: [], bottom: [] };
  for (const item of unknown) {
    const existingZone = readRailZone(item.raw.zone);
    const hasOwnZone = item.raw.zone !== undefined;
    const findAnchor = (matchZone: RailZone | null): number => {
      for (const anchor of item.after) {
        const idx = known.findIndex(
          (entry) => sameRailEntry(entry, anchor) && (matchZone === null || entry.zone === matchZone),
        );
        if (idx >= 0) {
          return idx;
        }
      }
      return -1;
    };
    const idx = findAnchor(existingZone);
    if (idx >= 0) {
      afterIndex[idx].push(hasOwnZone ? item.raw : { ...item.raw, zone: known[idx].zone });
      continue;
    }
    if (item.after.length === 0) {
      const zone = existingZone ?? known[0]?.zone ?? "top";
      atStart[zone].push(hasOwnZone ? item.raw : { ...item.raw, zone });
      continue;
    }
    const zone = existingZone ?? known.at(-1)?.zone ?? "top";
    atEnd[zone].push(hasOwnZone ? item.raw : { ...item.raw, zone });
  }
  const out: unknown[] = [...atStart.top];
  for (let i = 0; i < known.length; i += 1) {
    if (known[i].zone === "top") {
      out.push(known[i], ...afterIndex[i]);
    }
  }
  out.push(...atEnd.top, ...atStart.bottom);
  for (let i = 0; i < known.length; i += 1) {
    if (known[i].zone === "bottom") {
      out.push(known[i], ...afterIndex[i]);
    }
  }
  out.push(...atEnd.bottom);
  return out;
}

/**
 * Classifies a stored rail value so absent, legacy `v: 1` / `v: 2`, zoned `v: 3` (including empty) and unreadable
 * values are never confused.
 */
export function readStoredRail(value: unknown): ParsedRail {
  if (value === undefined) {
    return { kind: "absent" };
  }
  if (isPlainObject(value) && (value.v === 1 || value.v === 2 || value.v === 3) && Array.isArray(value.entries)) {
    const version = value.v;
    const entries = parseRailEntries(value.entries as unknown[], version, false);
    if (version === 1) {
      return { kind: "v1", entries };
    }
    if (version === 2) {
      return { kind: "v2", entries };
    }
    return { kind: "v3", entries };
  }
  return { kind: "unreadable" };
}

/**
 * The stored entries for a readable `v: 1`, `v: 2` or `v: 3` rail, or an empty list when absent or unreadable. `hidden`
 * is kept only where hiding is allowed, and the limit on chats and agents holds here too.
 */
export function parseRail(value: unknown): RailEntry[] {
  if (!isPlainObject(value) || (value.v !== 1 && value.v !== 2 && value.v !== 3) || !Array.isArray(value.entries)) {
    return [];
  }
  return parseRailEntries(value.entries as unknown[], value.v, true);
}

/**
 * Entries to show for a `v: 2` or `v: 3` ribbon: every stored entry shows while its thing exists, never gated on
 * `is_pinned` or `onMenu`. Live chats and agents are capped at `RAIL_PICKS_MAX`; stored trashed entries ahead of them
 * do not consume live slots.
 */
export function liveRail(stored: readonly RailEntry[], inUse: RailInUse): RailEntry[] {
  const projects = new Set(inUse.existingProjectIds ?? inUse.pinnedProjectIds);
  const pages = new Set(inUse.existingPageIds ?? inUse.menuPageIds);
  return capLivePicks(
    stored.filter((entry) => {
      switch (entry.kind) {
        case "builtin":
          return true;
        case "project":
          return projects.has(entry.ref);
        case "page":
          return pages.has(entry.ref);
        default:
          return inUse.exists(entry);
      }
    }),
  );
}

/** Entries to show for a legacy `v: 1` ribbon (projects gated on `is_pinned`, pages on `onMenu`, chats/agents on `exists`). */
function liveRailV1(stored: readonly RailEntry[], inUse: RailInUse): RailEntry[] {
  const projects = new Set(inUse.pinnedProjectIds);
  const pages = new Set(inUse.menuPageIds);
  return capLivePicks(
    stored.filter((entry) => {
      switch (entry.kind) {
        case "builtin":
          return true;
        case "project":
          return projects.has(entry.ref);
        case "page":
          return pages.has(entry.ref);
        default:
          return inUse.exists(entry);
      }
    }),
  );
}

function completeV1IntoZones(entries: readonly RailEntry[], inUse: RailInUse): RailEntry[] {
  const named = new Set(entries.map((entry) => `${entry.kind}/${entry.ref}`));
  const topBuiltins: RailEntry[] = [
    ...entries.filter((entry) => entry.zone === "top" && entry.kind === "builtin"),
    ...LEGACY_V1_TOP_KEYS.filter((ref) => !named.has(`builtin/${ref}`)).map((ref) => ({
      kind: "builtin" as const,
      ref,
      zone: "top" as const,
      addedBy: "system" as const,
    })),
  ];
  const topRest: RailEntry[] = [
    ...entries.filter((entry) => entry.zone === "top" && entry.kind !== "builtin"),
    ...inUse.pinnedProjectIds
      .filter((ref) => !named.has(`project/${ref}`))
      .map((ref) => ({ kind: "project" as const, ref, zone: "top" as const, addedBy: "system" as const })),
    ...inUse.menuPageIds
      .filter((ref) => !named.has(`page/${ref}`))
      .map((ref) => ({ kind: "page" as const, ref, zone: "top" as const, addedBy: "system" as const })),
  ];
  const bottom: RailEntry[] = [
    ...entries.filter((entry) => entry.zone === "bottom"),
    ...RAIL_DEFAULT_BOTTOM_KEYS.filter((ref) => !named.has(`builtin/${ref}`)).map((ref) => ({
      kind: "builtin" as const,
      ref,
      zone: "bottom" as const,
      addedBy: "system" as const,
    })),
  ];
  return [...topBuiltins, ...topRest, ...bottom];
}

/**
 * Computes a legacy `v: 1` stored rail for display (in memory): completes current pinned projects and menu pages,
 * drops retired built-ins, and places Dashboard in the bottom zone.
 */
export function fullRailV1(stored: readonly RailEntry[], inUse: RailInUse): RailEntry[] {
  return completeV1IntoZones(liveRailV1(stored, inUse), inUse);
}

/**
 * Converts a legacy `v: 1` stored rail for writing to `v: 3`: uses the pre-change baseline for pinned projects and
 * menu pages (the one v1 exception), while keeping every stored chat and agent untouched.
 */
export function fullRailV1ForWrite(stored: readonly RailEntry[], inUse: RailInUse): RailEntry[] {
  const projects = new Set(inUse.pinnedProjectIds);
  const pages = new Set(inUse.menuPageIds);
  const kept = stored.filter((entry) => {
    if (entry.kind === "project") {
      return projects.has(entry.ref);
    }
    if (entry.kind === "page") {
      return pages.has(entry.ref);
    }
    return true;
  });
  return completeV1IntoZones(kept, inUse);
}

function completeDefaults(entries: readonly RailEntry[]): RailEntry[] {
  const named = new Set(entries.map((entry) => `${entry.kind}/${entry.ref}`));
  const missingTop: RailEntry[] = RAIL_DEFAULT_TOP_KEYS.filter((ref) => !named.has(`builtin/${ref}`)).map((ref) => ({
    kind: "builtin",
    ref,
    zone: "top",
    addedBy: "system",
  }));
  const missingBottom: RailEntry[] = RAIL_DEFAULT_BOTTOM_KEYS.filter((ref) => !named.has(`builtin/${ref}`)).map(
    (ref) => ({
      kind: "builtin",
      ref,
      zone: "bottom",
      addedBy: "system",
    }),
  );
  return orderByZones([...entries, ...missingTop, ...missingBottom]);
}

/**
 * The whole rail for display under explicit membership: the live stored entries plus only the default built-ins
 * (top: Chats, Inbox; bottom: Dashboard). Projects, pages, chats and agents appear only when stored.
 */
export function fullRail(stored: readonly RailEntry[], inUse: RailInUse): RailEntry[] {
  return completeDefaults(liveRail(stored, inUse));
}

/**
 * The whole rail for writing under explicit membership: keeps every stored entry untouched plus default built-ins, so
 * no write drops an entry for being gone — entries leave only by an explicit removal act.
 */
export function fullRailForWrite(stored: readonly RailEntry[]): RailEntry[] {
  return completeDefaults(stored);
}

/** Whether the entry shows on the rail. Fixed built-ins always do. */
export function railShows(rail: readonly RailEntry[], entry: RailEntryId): boolean {
  return isFixedBuiltIn(entry) || rail.some((item) => sameRailEntry(item, entry) && !item.hidden);
}

const refuse = (code: RailRefusal["code"], message: string): RailRefusal => ({ ok: false, code, message });

/** Why the change may not be made on this rail (`fullRail`), or null. Whether a new entry exists is the store's check. */
export function railChangeRefusal(rail: readonly RailEntry[], change: RailChange): RailRefusal | null {
  const { op, entry, zone, before } = change;
  if (isRetiredBuiltIn(entry) || (before !== undefined && isRetiredBuiltIn(before))) {
    return refuse("invalid_params", "All, Manage and Search are no longer on the ribbon.");
  }
  if (op === "remove") {
    return entry.kind === "builtin" && !isRemovableBuiltIn(entry)
      ? refuse("not_allowed", "Inbox, Chats, Project, Settings, Trash and your account can't be taken off.")
      : null;
  }
  if (isFixedBuiltIn(entry)) {
    return refuse("not_allowed", "Project, Settings, Trash and your account keep their fixed places.");
  }
  const shows = railShows(rail, entry);
  if (op === "add" && shows) {
    return null;
  }
  if (op === "move" && !shows) {
    return refuse("not_found", "That entry isn't there to move. Add it first.");
  }
  if (op === "add" && isPick(entry) && rail.filter(isPick).length >= RAIL_PICKS_MAX) {
    return refuse("not_allowed", `At most ${RAIL_PICKS_MAX} chats and agents fit. Take one off first.`);
  }
  if (!before) {
    return null;
  }
  if (isFixedBuiltIn(before)) {
    if (!isSettingsBuiltIn(before)) {
      return refuse(
        "invalid_params",
        "Entries can't be placed before Project, Trash or your account. Only Settings works as the end of the bottom zone.",
      );
    }
    if (zone && zone !== "bottom") {
      return refuse(
        "invalid_params",
        "Settings is in the bottom zone, so placing before it disagrees with the top zone.",
      );
    }
    return null;
  }
  if (sameRailEntry(before, entry)) {
    return refuse("invalid_params", "An entry can't be placed before itself.");
  }
  const beforeItem = rail.find((item) => sameRailEntry(item, before) && !item.hidden);
  if (!beforeItem) {
    return refuse("not_found", "The entry to place it before isn't there.");
  }
  if (zone && zone !== beforeItem.zone) {
    return refuse("invalid_params", `That entry is in the ${beforeItem.zone} zone, not the ${zone} zone.`);
  }
  return null;
}

function isPick(entry: RailEntryId): boolean {
  return entry.kind === "chat" || entry.kind === "agent";
}

/**
 * The rail after a change `railChangeRefusal` let through. It never refuses: a `before` that went away in the meantime
 * falls back to the end of the top zone or the first place of the bottom zone, and an entry that went away is not
 * moved.
 */
export function applyRailChange(rail: readonly RailEntry[], change: RailChange, addedBy: RailAddedBy): RailEntry[] {
  const { op, entry, zone, before } = change;
  if (op === "remove") {
    return isRemovableBuiltIn(entry)
      ? rail.map((item) => (sameRailEntry(item, entry) ? { ...item, hidden: true } : item))
      : rail.filter((item) => !sameRailEntry(item, entry));
  }
  const existing = rail.find((item) => sameRailEntry(item, entry));
  if (op === "move" && !existing) {
    return [...rail];
  }
  const rest = rail.filter((item) => !sameRailEntry(item, entry));
  let targetZone: RailZone;
  let index: number;
  if (before && isSettingsBuiltIn(before)) {
    targetZone = "bottom";
    index = rest.length;
  } else {
    const at = before ? rest.findIndex((item) => sameRailEntry(item, before) && !item.hidden) : -1;
    if (at >= 0) {
      targetZone = rest[at].zone;
      index = at;
    } else {
      targetZone = zone ?? (op === "move" && existing ? existing.zone : defaultZoneFor(entry));
      // With top entries before bottom entries, topCount is both the end of top and the first place of bottom.
      index = rest.filter((item) => item.zone === "top").length;
    }
  }
  const placed: RailEntry =
    op === "move" && existing ? { ...existing, zone: targetZone } : { ...entry, zone: targetZone, addedBy };
  return [...rest.slice(0, index), placed, ...rest.slice(index)];
}

/** Replaces `replaces` in its exact slot and zone with `entry` when present; otherwise adds `entry` to its default zone. */
export function applyRailReplace(
  rail: readonly RailEntry[],
  entry: RailEntryId,
  replaces: RailEntryId,
  addedBy: RailAddedBy,
): RailEntry[] {
  const withoutNew = rail.filter((item) => !sameRailEntry(item, entry));
  const at = withoutNew.findIndex((item) => sameRailEntry(item, replaces));
  if (at >= 0) {
    const zone = withoutNew[at].zone;
    return [...withoutNew.slice(0, at), { ...entry, zone, addedBy }, ...withoutNew.slice(at + 1)];
  }
  if (railShows(rail, entry)) {
    return [...rail];
  }
  return applyRailChange(rail, { op: "add", entry }, addedBy);
}

export function railsEqual(a: readonly RailEntry[], b: readonly RailEntry[]): boolean {
  return (
    a.length === b.length &&
    a.every((entry, i) => {
      const other = b[i];
      return (
        sameRailEntry(entry, other) &&
        entry.zone === other.zone &&
        Boolean(entry.hidden) === Boolean(other.hidden) &&
        entry.addedBy === other.addedBy
      );
    })
  );
}
