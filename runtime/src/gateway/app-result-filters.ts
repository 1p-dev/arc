/**
 * The row filters of the method registry (`method-project-scope.ts`): a project-scoped method that returns rows of a
 * team or an arc, which can span projects, answers an app with the rows of the call's project only. The handler is
 * placed by the chat it names, but it climbs to that chat's root and returns the whole tree; a chat moved between
 * projects (`session_index.setProjects`) leaves its tree spanning two, so the answer is cut here, by each row's own
 * project as the stores hold it now. Rows that name a chat outside the project are dropped, and so is every key of
 * one, in the rows that stay too (`scrubKeys`), so no other project's key, title or status line reaches the app.
 *
 * Pure: the project of a session is a dep, as the project fence's is.
 */

import type { RowsFilter } from "./method-project-scope.js";
import { ErrorCodes, errorShape } from "./protocol/schema/error-codes.js";
import type { GatewayRequestOptions } from "./server-methods/types.js";

type Respond = GatewayRequestOptions["respond"];
export type RowsLookup = { projectOfSession: (sessionKey: string) => string };

type Rec = Record<string, unknown>;
const isRec = (value: unknown): value is Rec => Boolean(value) && typeof value === "object" && !Array.isArray(value);

function treeOf(payload: Rec, project: string, lookup: RowsLookup): Rec {
  const keep = (key: unknown): key is string => typeof key === "string" && lookup.projectOfSession(key) === project;
  const sessions = (Array.isArray(payload.sessions) ? payload.sessions : []).filter(
    (row): row is Rec => isRec(row) && keep(row.key),
  );
  const kept = new Set(sessions.map((row) => row.key as string));
  const keys = (list: unknown) =>
    Array.isArray(list) ? list.filter((key): key is string => kept.has(key as string)) : [];
  const rows: Rec[] = sessions.map((row) => ({
    ...row,
    parentKey: typeof row.parentKey === "string" && kept.has(row.parentKey) ? row.parentKey : null,
  }));
  const divisions = (Array.isArray(payload.divisions) ? payload.divisions : []).flatMap((division) => {
    if (!isRec(division)) {
      return [];
    }
    const members = sessions.filter((row) => row.divisionId === division.id);
    const managerKeys = keys(division.managerKeys);
    const leadKey = typeof division.leadKey === "string" && kept.has(division.leadKey) ? division.leadKey : null;
    if (members.length === 0 && managerKeys.length === 0 && leadKey === null) {
      return [];
    }
    return [
      {
        ...division,
        leadKey,
        managerKeys,
        recordKeeperKeys: keys(division.recordKeeperKeys),
        counts: {
          sessions: members.length,
          managers: members.filter((row) => row.role === "manager").length,
          workers: members.filter((row) => row.role === "worker").length,
          running: members.filter((row) => row.state === "running").length,
        },
      },
    ];
  });
  const root =
    typeof payload.rootKey === "string" && kept.has(payload.rootKey) ? payload.rootKey : (rows[0]?.key ?? null);
  return { ...payload, rootKey: root, sessions: rows, divisions };
}

function waitingOf(payload: Rec, project: string, lookup: RowsLookup): Rec {
  const items = (Array.isArray(payload.items) ? payload.items : []).filter(
    (item): item is Rec =>
      isRec(item) && typeof item.sessionKey === "string" && lookup.projectOfSession(item.sessionKey) === project,
  );
  const root =
    typeof payload.rootKey === "string" && lookup.projectOfSession(payload.rootKey) === project
      ? payload.rootKey
      : null;
  return { ...payload, rootKey: root, items };
}

function teamTreeOf(payload: Rec, project: string, lookup: RowsLookup): Rec {
  const tree = isRec(payload.tree) ? payload.tree : {};
  const rows = (Array.isArray(tree.rows) ? tree.rows : []).filter(
    (row): row is Rec => isRec(row) && typeof row.key === "string" && lookup.projectOfSession(row.key) === project,
  );
  const kept = new Set(rows.map((row) => row.key as string));
  const root = typeof tree.rootKey === "string" && kept.has(tree.rootKey) ? tree.rootKey : (rows[0]?.key ?? null);
  return {
    ...payload,
    tree: {
      ...tree,
      rootKey: root,
      rows: rows.map((row) =>
        scrubKeys(
          { ...row, parentKey: typeof row.parentKey === "string" && kept.has(row.parentKey) ? row.parentKey : null },
          project,
          lookup,
        ),
      ),
    },
  };
}

/** A session key's shape, as the value reader reads one (`apps/permissions/project-touch.ts`). */
const SESSION_KEY_SHAPE = /^agent:[^\s:]+:\S+$/i;
const isKeyOutside = (value: unknown, project: string, lookup: RowsLookup): boolean =>
  typeof value === "string" &&
  SESSION_KEY_SHAPE.test(value.trim()) &&
  lookup.projectOfSession(value.trim()) !== project;

/**
 * A kept row with every key of another project taken out, at any depth: a field that names one becomes null and a
 * list drops it. The row filters keep the rows of the call's project, but a row also names its parent, its children,
 * its root, who halted it and its harness parent (`buildTeamRow`), and after a chat moves between projects those can
 * name a chat of another project.
 */
function scrubKeys(value: unknown, project: string, lookup: RowsLookup): unknown {
  if (isKeyOutside(value, project, lookup)) {
    return null;
  }
  if (Array.isArray(value)) {
    return value.filter((item) => !isKeyOutside(item, project, lookup)).map((item) => scrubKeys(item, project, lookup));
  }
  if (isRec(value)) {
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, scrubKeys(item, project, lookup)]));
  }
  return value;
}

/**
 * `project.members.list` answers the project's own members and, beside them, every entity of that type linked to any
 * project (`linkedEntityIds`), which carries other projects' job ids and flow names. An app is told the project's own.
 */
function membersOf(payload: Rec): Rec {
  return { ...payload, linkedEntityIds: Array.isArray(payload.entityIds) ? payload.entityIds : [] };
}

/** The answer with the rows of other projects dropped. An answer that is not rows is returned as it is. */
export function filterAppRows(rows: RowsFilter, payload: unknown, project: string, lookup: RowsLookup): unknown {
  if (!isRec(payload)) {
    return payload;
  }
  if (rows === "tree") {
    return treeOf(payload, project, lookup);
  }
  if (rows === "waiting") {
    return waitingOf(payload, project, lookup);
  }
  if (rows === "members") {
    return membersOf(payload);
  }
  if (rows === "keys") {
    return scrubKeys(payload, project, lookup);
  }
  return teamTreeOf(payload, project, lookup);
}

/** `respond` for an app's call to a method that declares a row filter: its answer is cut to the project, or refused. */
export function filteringRespond(rows: RowsFilter, respond: Respond, project: string, lookup: RowsLookup): Respond {
  return (ok, payload, error, meta) => {
    if (!ok || error) {
      respond(ok, payload, error, meta);
      return;
    }
    try {
      respond(true, filterAppRows(rows, payload, project, lookup), undefined, meta);
    } catch {
      // A store read that fails is no answer, and no answer is a refusal.
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.UNAVAILABLE, "the rows could not be checked against the project"),
      );
    }
  };
}
