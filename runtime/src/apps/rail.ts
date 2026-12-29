/**
 * The app rail (the strip of entries at the far left of every page): its saved order, what is hidden, and the entries
 * put on it. "Rail" and never "ribbon" in the code, where a ribbon is the band the working animation draws.
 *
 * Stored in `ui.prefs` under `apps.rail` (`{ v: 2, entries: RailEntry[] }`). Membership is explicit: an absent row is
 * a new, empty ribbon holding only Chats, Inbox, Dashboard, Manage and All (no Search, projects, pages, chats or
 * agents). A legacy `v: 1` row written before explicit membership is completed once with its current pinned projects,
 * menu pages and Search state, then written as `v: 2`. An unreadable row is never treated as new and never overwritten.
 *
 * This module is the shape and the rules, pure. Reading and writing are in `rail-store.ts`.
 */

import { isValidAgentId, normalizeAgentId } from "../routing/session-key.js";
import { isWellFormedSessionKey, normalizeSessionKey } from "../sessions/session-key-utils.js";
import { isBuiltInPageId, isPageId, readProjectId } from "./pages.js";

export const APP_RAIL_PREFS_KEY = "apps.rail";

export const RAIL_ENTRY_KINDS = ["builtin", "project", "page", "chat", "agent"] as const;
export type RailEntryKind = (typeof RAIL_ENTRY_KINDS)[number];

export const RAIL_OPS = ["add", "remove", "move"] as const;
export type RailOp = (typeof RAIL_OPS)[number];

/** The built-in entries by group, each in its built-in order. The bottom group is fixed, so it is never stored. */
export const RAIL_TOP_KEYS: readonly string[] = ["chats", "inbox", "dashboard", "manage", "search"];
/** Built-in top entries present on a new ribbon before the person adds anything (Search is opt-in). */
export const RAIL_DEFAULT_TOP_KEYS: readonly string[] = ["chats", "inbox", "dashboard", "manage"];
export const RAIL_ALL_KEY = "all";
export const RAIL_BOTTOM_KEYS: readonly string[] = ["trash", "account"];
/** The built-in entries a person may take off. Every other one stays, so nobody can lock himself out. */
export const RAIL_REMOVABLE_KEYS: readonly string[] = ["dashboard", "search", RAIL_ALL_KEY];

/** The most chats and agents put on the rail. Projects and pages have limits of their own. */
export const RAIL_PICKS_MAX = 50;
const RAIL_CHAT_KEY_MAX_CHARS = 512;

/** `ref` is the built-in's key, the project's id, the page's id, the chat's key or the agent's id. */
export type RailEntryId = { kind: RailEntryKind; ref: string };
export type RailAddedBy = "person" | "system" | `agent:${string}`;
/** `hidden` is only ever set on a built-in entry that may be taken off. */
export type RailEntry = RailEntryId & { hidden?: boolean; addedBy: RailAddedBy };
export type RailState = { v: 1 | 2; entries: RailEntry[] };
export type ParsedRail =
  | { kind: "absent" }
  | { kind: "v1"; entries: RailEntry[] }
  | { kind: "v2"; entries: RailEntry[] }
  | { kind: "unreadable" };

/** One change, never a whole list: a window with an old copy cannot undo what somebody else just did. */
export type RailChange = { op: RailOp; entry: RailEntryId; before?: RailEntryId };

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
  /** All existing project IDs (for showing `v: 2` project entries regardless of `is_pinned`). Defaults to `pinnedProjectIds`. */
  existingProjectIds?: readonly string[];
  /** All existing non-dashboard page IDs (for showing `v: 2` page entries regardless of `onMenu`). Defaults to `menuPageIds`. */
  existingPageIds?: readonly string[];
  exists: (entry: RailEntryId) => boolean;
};

type RailGroup = "top" | "middle" | "bottom";

export function railGroupOf(entry: RailEntryId): RailGroup {
  if (entry.kind !== "builtin" || entry.ref === RAIL_ALL_KEY) {
    return "middle";
  }
  return RAIL_TOP_KEYS.includes(entry.ref) ? "top" : "bottom";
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
      return ref === RAIL_ALL_KEY || RAIL_TOP_KEYS.includes(ref) || RAIL_BOTTOM_KEYS.includes(ref)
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

function parseRailEntries(list: readonly unknown[], capPicks: boolean): RailEntry[] {
  const entries: RailEntry[] = [];
  const seen = new Set<string>();
  let picks = 0;
  for (const raw of list) {
    const id = readRailEntryId(raw);
    if (!id || railGroupOf(id) === "bottom") {
      continue;
    }
    const key = `${id.kind}/${id.ref}`;
    if (seen.has(key) || (capPicks && isPick(id) && picks >= RAIL_PICKS_MAX)) {
      continue;
    }
    seen.add(key);
    picks += isPick(id) ? 1 : 0;
    const { hidden, addedBy } = raw as Record<string, unknown>;
    entries.push({
      ...id,
      ...(hidden === true && isRemovableBuiltIn(id) ? { hidden: true } : {}),
      addedBy: readAddedBy(addedBy),
    });
  }
  return entries;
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
    raw.ref !== RAIL_ALL_KEY &&
    !RAIL_TOP_KEYS.includes(raw.ref) &&
    !RAIL_BOTTOM_KEYS.includes(raw.ref)
  );
}

/** Extracts unknown future entry kinds/built-ins with their nearest preceding known anchors so writes never drop them. */
export function extractUnknownRailEntries(value: unknown): PreservedUnknownEntry[] {
  if (!isPlainObject(value) || (value.v !== 1 && value.v !== 2) || !Array.isArray(value.entries)) {
    return [];
  }
  const unknown: PreservedUnknownEntry[] = [];
  const preceding: RailEntryId[] = [];
  for (const raw of value.entries as unknown[]) {
    const id = readRailEntryId(raw);
    if (id && railGroupOf(id) !== "bottom") {
      preceding.unshift(id);
      continue;
    }
    if (isPreservableUnknownEntry(raw)) {
      unknown.push({ after: [...preceding], raw });
    }
  }
  return unknown;
}

/** Re-inserts preserved unknown entries near their original anchors when writing `apps.rail` back to storage. */
export function serializeRailEntries(
  known: readonly RailEntry[],
  unknown: readonly PreservedUnknownEntry[],
): unknown[] {
  if (unknown.length === 0) {
    return [...known];
  }
  const atStart: Record<string, unknown>[] = [];
  const afterIndex: Record<string, unknown>[][] = known.map(() => []);
  const atEnd: Record<string, unknown>[] = [];
  for (const item of unknown) {
    if (item.after.length === 0) {
      atStart.push(item.raw);
      continue;
    }
    let placed = false;
    for (const anchor of item.after) {
      const idx = known.findIndex((entry) => sameRailEntry(entry, anchor));
      if (idx >= 0) {
        afterIndex[idx].push(item.raw);
        placed = true;
        break;
      }
    }
    if (!placed) {
      atEnd.push(item.raw);
    }
  }
  const out: unknown[] = [...atStart];
  for (let i = 0; i < known.length; i += 1) {
    out.push(known[i], ...afterIndex[i]);
  }
  out.push(...atEnd);
  return out;
}

/**
 * Classifies the stored `apps.rail` value so absent (new ribbon), legacy `v: 1`, explicit `v: 2` (including empty) and
 * unreadable values are never confused.
 */
export function readStoredRail(value: unknown): ParsedRail {
  if (value === undefined) {
    return { kind: "absent" };
  }
  if (isPlainObject(value) && (value.v === 1 || value.v === 2) && Array.isArray(value.entries)) {
    const entries = parseRailEntries(value.entries as unknown[], false);
    return value.v === 1 ? { kind: "v1", entries } : { kind: "v2", entries };
  }
  return { kind: "unreadable" };
}

/**
 * The stored entries for a readable `v: 1` or `v: 2` rail, or an empty list when absent or unreadable. `hidden` is kept
 * only where hiding is allowed, and the limit on chats and agents holds here too.
 */
export function parseRail(value: unknown): RailEntry[] {
  if (!isPlainObject(value) || (value.v !== 1 && value.v !== 2) || !Array.isArray(value.entries)) {
    return [];
  }
  return parseRailEntries(value.entries as unknown[], true);
}

function isRemovableBuiltIn(entry: RailEntryId): boolean {
  return entry.kind === "builtin" && RAIL_REMOVABLE_KEYS.includes(entry.ref);
}

/**
 * Entries to show for a `v: 2` ribbon: every stored entry shows while its thing exists, never gated on `is_pinned` or
 * `onMenu`. Live chats and agents are capped at `RAIL_PICKS_MAX`; stored trashed entries ahead of them do not consume
 * live slots.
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

function orderWithManageAfterDashboard(live: readonly RailEntry[], builtInOrder: readonly RailEntryId[]): RailEntry[] {
  const named = new Set(live.map((entry) => `${entry.kind}/${entry.ref}`));
  const all: RailEntry[] = [
    ...live,
    ...builtInOrder
      .filter((entry) => !named.has(`${entry.kind}/${entry.ref}`))
      .map((entry) => ({ ...entry, addedBy: "system" as const })),
  ];
  const top = all.filter((entry) => railGroupOf(entry) === "top");
  // Older saved orders never named `manage` (it lived at the bottom). Place it right after `dashboard` when
  // `dashboard` was saved, so existing ribbons keep Manage before Search.
  if (!named.has("builtin/manage") && named.has("builtin/dashboard")) {
    const manageIndex = top.findIndex((entry) => entry.kind === "builtin" && entry.ref === "manage");
    const dashboardIndex = top.findIndex((entry) => entry.kind === "builtin" && entry.ref === "dashboard");
    if (manageIndex > dashboardIndex + 1) {
      const [manage] = top.splice(manageIndex, 1);
      top.splice(dashboardIndex + 1, 0, manage);
    }
  }
  return [...top, ...all.filter((entry) => railGroupOf(entry) === "middle")];
}

/**
 * Computes a legacy `v: 1` stored rail for display (in memory): completes Search, current pinned projects and menu
 * pages, and places Manage after Dashboard.
 */
export function fullRailV1(stored: readonly RailEntry[], inUse: RailInUse): RailEntry[] {
  const live = liveRailV1(stored, inUse);
  const builtInOrder: RailEntryId[] = [
    ...RAIL_TOP_KEYS.map((ref) => ({ kind: "builtin" as const, ref })),
    { kind: "builtin", ref: RAIL_ALL_KEY },
    ...inUse.pinnedProjectIds.map((ref) => ({ kind: "project" as const, ref })),
    ...inUse.menuPageIds.map((ref) => ({ kind: "page" as const, ref })),
  ];
  return orderWithManageAfterDashboard(live, builtInOrder);
}

/**
 * Converts a legacy `v: 1` stored rail to `v: 2` on write: uses the pre-change baseline for pinned projects and menu
 * pages (the one v1 exception), while keeping every stored chat and agent untouched.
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
  const builtInOrder: RailEntryId[] = [
    ...RAIL_TOP_KEYS.map((ref) => ({ kind: "builtin" as const, ref })),
    { kind: "builtin", ref: RAIL_ALL_KEY },
    ...inUse.pinnedProjectIds.map((ref) => ({ kind: "project" as const, ref })),
    ...inUse.menuPageIds.map((ref) => ({ kind: "page" as const, ref })),
  ];
  return orderWithManageAfterDashboard(kept, builtInOrder);
}

/**
 * The whole rail for display under explicit `v: 2` membership: the live stored entries plus only the default built-ins
 * (Chats, Inbox, Dashboard, Manage, All). Search, projects, pages, chats and agents appear only when stored.
 */
export function fullRail(stored: readonly RailEntry[], inUse: RailInUse): RailEntry[] {
  const live = liveRail(stored, inUse);
  const builtInDefaults: RailEntryId[] = [
    ...RAIL_DEFAULT_TOP_KEYS.map((ref) => ({ kind: "builtin" as const, ref })),
    { kind: "builtin", ref: RAIL_ALL_KEY },
  ];
  return orderWithManageAfterDashboard(live, builtInDefaults);
}

/**
 * The whole rail for writing under explicit `v: 2` membership: keeps every stored entry untouched plus default
 * built-ins, so no write drops an entry for being gone — entries leave only by an explicit removal act.
 */
export function fullRailForWrite(stored: readonly RailEntry[]): RailEntry[] {
  const builtInDefaults: RailEntryId[] = [
    ...RAIL_DEFAULT_TOP_KEYS.map((ref) => ({ kind: "builtin" as const, ref })),
    { kind: "builtin", ref: RAIL_ALL_KEY },
  ];
  return orderWithManageAfterDashboard(stored, builtInDefaults);
}

/** Whether the entry shows on the rail. The bottom group always does. */
export function railShows(rail: readonly RailEntry[], entry: RailEntryId): boolean {
  return railGroupOf(entry) === "bottom" || rail.some((item) => sameRailEntry(item, entry) && !item.hidden);
}

const refuse = (code: RailRefusal["code"], message: string): RailRefusal => ({ ok: false, code, message });

/** Why the change may not be made on this rail (`fullRail`), or null. Whether a new entry exists is the store's check. */
export function railChangeRefusal(rail: readonly RailEntry[], change: RailChange): RailRefusal | null {
  const { op, entry, before } = change;
  const shows = railShows(rail, entry);
  if (op === "add" && shows) {
    return null;
  }
  const group = railGroupOf(entry);
  if (op === "remove") {
    return entry.kind === "builtin" && !isRemovableBuiltIn(entry)
      ? refuse("not_allowed", "Chats, Inbox, Manage, Trash and the account card can't be taken off.")
      : null;
  }
  if (group === "bottom") {
    return refuse("not_allowed", "Trash and the account card keep their place at the bottom.");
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
  if (railGroupOf(before) !== group) {
    return refuse(
      "invalid_params",
      "An entry stays in its own group: Chats, Inbox, Dashboard, Manage and Search at the top, everything else below them.",
    );
  }
  if (sameRailEntry(before, entry)) {
    return refuse("invalid_params", "An entry can't be placed before itself.");
  }
  return rail.some((item) => sameRailEntry(item, before))
    ? null
    : refuse("not_found", "The entry to place it before isn't there.");
}

function isPick(entry: RailEntryId): boolean {
  return entry.kind === "chat" || entry.kind === "agent";
}

/**
 * The rail after a change `railChangeRefusal` let through. It never refuses: a `before` that went away in the meantime
 * reads as the end of the group, and an entry that went away is not moved.
 */
export function applyRailChange(rail: readonly RailEntry[], change: RailChange, addedBy: RailAddedBy): RailEntry[] {
  const { op, entry, before } = change;
  if (op === "remove") {
    return isRemovableBuiltIn(entry)
      ? rail.map((item) => (sameRailEntry(item, entry) ? { ...item, hidden: true } : item))
      : rail.filter((item) => !sameRailEntry(item, entry));
  }
  const existing = rail.find((item) => sameRailEntry(item, entry));
  if (op === "move" && !existing) {
    return [...rail];
  }
  const placed: RailEntry = op === "move" && existing ? existing : { ...entry, addedBy };
  const rest = rail.filter((item) => !sameRailEntry(item, entry));
  const at = before ? rest.findIndex((item) => sameRailEntry(item, before)) : -1;
  const index = at >= 0 ? at : endOfGroup(rest, railGroupOf(entry));
  return [...rest.slice(0, index), placed, ...rest.slice(index)];
}

/** Replaces `replaces` in its exact slot with `entry` when present; otherwise adds `entry` at the end of its group. */
export function applyRailReplace(
  rail: readonly RailEntry[],
  entry: RailEntryId,
  replaces: RailEntryId,
  addedBy: RailAddedBy,
): RailEntry[] {
  const withoutNew = rail.filter((item) => !sameRailEntry(item, entry));
  const at = withoutNew.findIndex((item) => sameRailEntry(item, replaces));
  if (at >= 0) {
    return [...withoutNew.slice(0, at), { ...entry, addedBy }, ...withoutNew.slice(at + 1)];
  }
  if (railShows(rail, entry)) {
    return [...rail];
  }
  return applyRailChange(rail, { op: "add", entry }, addedBy);
}

/** The index after the group's last entry, in a rail that holds the top group before the middle. */
function endOfGroup(rail: readonly RailEntry[], group: RailGroup): number {
  return group === "top" ? rail.filter((item) => railGroupOf(item) === "top").length : rail.length;
}

export function railsEqual(a: readonly RailEntry[], b: readonly RailEntry[]): boolean {
  return (
    a.length === b.length &&
    a.every((entry, i) => {
      const other = b[i];
      return (
        sameRailEntry(entry, other) &&
        Boolean(entry.hidden) === Boolean(other.hidden) &&
        entry.addedBy === other.addedBy
      );
    })
  );
}
