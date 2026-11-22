/**
 * What a harness agent may change, as one setting (Frank's ruling, 21 Nov
 * 2026): nothing (read-only), its folder, or anything (install tools and change
 * any file, with the harness's sandbox off). The page and the tools say
 * `mayChange`; the row keeps its two columns, `reach` and `read_only`, which
 * delivery, approvals and the computer check read, so no stored row is moved.
 *
 * The three map onto the columns one way: read-only is nothing whatever the
 * reach, `computer` and writable is anything, and the rest is folder. A row
 * stored before the setting existed with both read-only and `computer` reads as
 * nothing, and is written back as nothing's columns at its next change.
 *
 * A block may still name the columns (the page before the setting, a forge
 * spec, an older client): `scopeAsked` reads either spelling, and a block that
 * names both and disagrees is refused. Pure.
 */

import type { AgentHarnessReach, AgentHarnessRow } from "./store.js";

/** Narrowest first: a later one gives the harness more. */
export const HARNESS_CHANGE_SCOPES = ["nothing", "folder", "anything"] as const;
export type HarnessChangeScope = (typeof HARNESS_CHANGE_SCOPES)[number];

export function isHarnessChangeScope(value: unknown): value is HarnessChangeScope {
  return typeof value === "string" && (HARNESS_CHANGE_SCOPES as readonly string[]).includes(value);
}

/** How much a scope gives, for comparing two: nothing 0, folder 1, anything 2. */
export function harnessScopeRank(scope: HarnessChangeScope): number {
  return HARNESS_CHANGE_SCOPES.indexOf(scope);
}

export type ScopeColumns = { reach: AgentHarnessReach; readOnly: boolean };

/** What a row's columns say the agent may change. */
export function scopeOf(row: Pick<AgentHarnessRow, "reach" | "readOnly">): HarnessChangeScope {
  if (row.readOnly) {
    return "nothing";
  }
  return row.reach === "computer" ? "anything" : "folder";
}

/**
 * The columns each scope is stored as: the one mapping, exported so a copy elsewhere (the agent page's) can be
 * pinned to it by a parity test. `scopeOf` reads it back.
 */
export const HARNESS_SCOPE_COLUMNS: Readonly<Record<HarnessChangeScope, Readonly<ScopeColumns>>> = {
  nothing: { reach: "folder", readOnly: true },
  folder: { reach: "folder", readOnly: false },
  anything: { reach: "computer", readOnly: false },
};

/** The columns a scope is stored as. */
export function settingsOf(scope: HarnessChangeScope): ScopeColumns {
  return { ...HARNESS_SCOPE_COLUMNS[scope] };
}

export type ScopeAsked = { ok: true; scope: HarnessChangeScope } | { ok: false; message: string };

/**
 * The scope a block asks for, given the row it changes (the default row's
 * columns for a creation). The columns spelling is read as the old page meant
 * it: `readOnly: true` is nothing; `reach: "computer"` without read-only is
 * anything, since computer reach was the sandbox off; `reach: "folder"` alone
 * keeps a read-only row read-only; `readOnly: false` alone keeps the row's
 * reach. Beside `mayChange`, a column given must be the one `mayChange` is
 * stored as.
 */
export function scopeAsked(
  block: { mayChange?: unknown; reach?: unknown; readOnly?: unknown },
  current: ScopeColumns,
): ScopeAsked {
  const { mayChange, reach, readOnly } = block;
  if (mayChange !== undefined && !isHarnessChangeScope(mayChange)) {
    return { ok: false, message: `harness.mayChange is ${HARNESS_CHANGE_SCOPES.join(", ")}.` };
  }
  if (reach !== undefined && reach !== "folder" && reach !== "computer") {
    return { ok: false, message: "harness.reach is 'folder' or 'computer'." };
  }
  if (readOnly !== undefined && typeof readOnly !== "boolean") {
    return { ok: false, message: "harness.readOnly is true or false." };
  }
  if (mayChange !== undefined) {
    const columns = settingsOf(mayChange);
    if ((reach !== undefined && reach !== columns.reach) || (readOnly !== undefined && readOnly !== columns.readOnly)) {
      return {
        ok: false,
        message: `harness.mayChange '${mayChange}' and the reach or readOnly given beside it disagree: give mayChange alone.`,
      };
    }
    return { ok: true, scope: mayChange };
  }
  if (readOnly === true) {
    return { ok: true, scope: "nothing" };
  }
  if (reach === "computer") {
    return { ok: true, scope: "anything" };
  }
  if (reach === "folder") {
    return { ok: true, scope: readOnly === false || !current.readOnly ? "folder" : "nothing" };
  }
  if (readOnly === false) {
    return { ok: true, scope: current.reach === "computer" ? "anything" : "folder" };
  }
  return { ok: true, scope: scopeOf(current) };
}
