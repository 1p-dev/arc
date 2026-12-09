import { createHash } from "node:crypto";
import { emitArcChanged } from "../arc-live/events.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveProjectIdByIdOrName } from "../projects/store.js";
import type { MessageOrigin } from "../sessions/message-origin.js";
import { readJournalBranch, type JournalBranchReader } from "./branch.js";
import { JOURNAL_ALL_PROJECTS, parseJournalWrite, type JournalStatus, type JournalWriteFields } from "./fields.js";
import { identifyJournalSession, type JournalIdentity } from "./identity.js";
import type { JournalScopeResolved } from "./query-plan.js";
import { parseJournalRead } from "./read-filters.js";
import type { JournalPage } from "./read-page.js";
import { createJournalStore, type JournalStore, type NewJournalEntry } from "./store.js";
import type { WaitRefCheck } from "./wait-refs.js";

/**
 * The arc journal's two operations, shared by the `journal` tool and the
 * `journal.append` / `journal.query` gateway methods. Each boundary hands in
 * what arrived, untouched, and the session it speaks for; this parses it once
 * (`fields.ts`, `read-filters.ts`), takes the writer's identity from the
 * session store, and calls the store.
 */

export type JournalAppendContext = {
  writingOrigin?: MessageOrigin;
  writingOriginRecorded?: boolean;
};

export type JournalServiceDeps = {
  store: JournalStore;
  now: () => number;
  identify: (sessionKey: string) => JournalIdentity | null;
  branch: JournalBranchReader;
  /** A project's id from its id or exact name; null when it names no single project. */
  findProject: (idOrName: string) => string | null;
  /**
   * A named wait's ref, read where it lives and held nowhere (`wait-refs.ts`). Absent, a write's wait is checked for
   * its shape only.
   */
  checkWait?: (
    writer: string,
    wait: NonNullable<NewJournalEntry["waitsOn"]>,
    context: { project: string | null; nowMs: number },
  ) => Promise<WaitRefCheck>;
  /**
   * Called after a non-duplicate entry commits: wakes open `task` waiters when a task's status changed, cancels
   * superseded `time` waits for that task, and schedules a `journal-wait` durable wake when the entry waits on a
   * `time` (`gateway/wait-wakes.ts`).
   */
  afterAppend?: (
    entry: NewJournalEntry,
    written: { id: number; at: number },
    context?: JournalAppendContext,
  ) => Promise<void>;
};

/** `resolveProjectIdByIdOrName`, with a name that matches no project, or several, as null. */
function findProjectInStore(idOrName: string): string | null {
  try {
    return resolveProjectIdByIdOrName(idOrName);
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message === "project_not_found" || error.message === "project_name_ambiguous")
    ) {
      return null;
    }
    throw error;
  }
}

let defaultStore: JournalStore | null = null;

/** The journal as the gateway runs it: its store on journal.db, the session store, the clock. */
export function defaultJournalServiceDeps(): JournalServiceDeps {
  defaultStore ??= createJournalStore();
  return {
    store: defaultStore,
    now: Date.now,
    identify: identifyJournalSession,
    branch: readJournalBranch,
    findProject: findProjectInStore,
    checkWait: async (writer, wait, context) => {
      // Loaded on the first write that names a wait: the stores it reads are no journal importer's to load.
      const { checkWaitRef } = await import("./wait-refs.runtime.js");
      return checkWaitRef(writer, wait, context);
    },
    afterAppend: async (entry, written, context) => {
      if (!entry.taskId && entry.waitsOn?.kind !== "time") {
        return;
      }
      // Loaded lazily on a write that can wake or schedule a wait: keeps session-input out of journal's import graph.
      const { notifyJournalWriteWaiters } = await import("../gateway/wait-wakes.runtime.js");
      await notifyJournalWriteWaiters(entry, written, context);
    },
  };
}

export type JournalRefusal = {
  ok: false;
  code: "invalid_field" | "unknown_session";
  /** The parameter at fault, when one is. */
  field?: string;
  message: string;
};

export type JournalAppendResult =
  | {
      ok: true;
      id: number;
      at: number;
      duplicate: boolean;
      identity: JournalIdentity;
      /** The task id it was filed under, as stored. */
      taskId: string | null;
      /** Its note was trimmed to fit, and this says so (`fields.ts`). */
      warning?: string;
    }
  | JournalRefusal;

export type JournalQueryResult =
  | {
      ok: true;
      page: JournalPage;
      scope: JournalScopeResolved["kind"];
      /** The project the read kept to; null when it read every project. */
      project: string | null;
      branchTruncated: boolean;
    }
  | JournalRefusal;

const log = createSubsystemLogger("journal");

const unknownSession = (sessionKey: string): JournalRefusal => ({
  ok: false,
  code: "unknown_session",
  message: `No session ${sessionKey} is known here.`,
});

/**
 * The duplicate key a write is stored under: the caller's key AND a digest of
 * the entry. A caller's key alone is not unique: a provider may number tool
 * calls per response (`call_0`), and a new status sent under a reused id was
 * taken for a repeat and dropped (review of lane C, finding 2). With the
 * digest a replay of one write still lands once, and anything new is new.
 */
function duplicateKey(callerKey: string | null, fields: JournalWriteFields): string | null {
  if (!callerKey) {
    return null;
  }
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        fields.kind,
        fields.scale,
        fields.urgency,
        fields.status,
        // The whole note: two long notes alike up to their cut are two entries.
        fields.wholeNote,
        fields.taskId,
        fields.files,
        // Only when given, so a write without one keeps the key it had before headlines existed.
        ...(fields.headline ? [fields.headline] : []),
        // The same: a write naming no wait keeps the key it had before waits existed.
        ...(fields.waitsOn ? [fields.waitsOn.kind, fields.waitsOn.ref] : []),
      ]),
    )
    .digest("base64url")
    .slice(0, 22);
  return `${callerKey}#${digest}`;
}

type WriteParams = {
  sessionKey: string;
  raw: Record<string, unknown>;
  idemKey: string | null;
  writingOrigin?: MessageOrigin;
  writingOriginRecorded?: boolean;
};

/** The entry a write makes: the caller's fields, parsed, and the writer from its own row. */
function entryOf(
  params: WriteParams,
  deps: JournalServiceDeps,
): { ok: true; entry: NewJournalEntry; identity: JournalIdentity; warning: string | null } | JournalRefusal {
  const at = deps.now();
  const fields = parseJournalWrite(params.raw, { nowMs: at });
  if (!fields.ok) {
    return { ok: false, code: "invalid_field", field: fields.field, message: fields.message };
  }
  const identity = deps.identify(params.sessionKey);
  if (!identity) {
    return unknownSession(params.sessionKey);
  }
  const entry: NewJournalEntry = {
    at,
    who: identity.who,
    sessionKey: identity.sessionKey,
    managerKey: identity.managerKey,
    rootKey: identity.rootKey,
    kind: fields.value.kind,
    scale: fields.value.scale,
    urgency: fields.value.urgency,
    status: fields.value.status,
    taskId: fields.value.taskId,
    note: fields.value.note,
    files: fields.value.files,
    idemKey: duplicateKey(params.idemKey, fields.value),
    role: identity.role,
    teams: identity.teams,
    arc: identity.arc,
    project: identity.project,
    runtime: false,
    headline: fields.value.headline ?? null,
    waitsOn: fields.value.waitsOn ?? null,
  };
  return { ok: true, entry, identity, warning: fields.value.warning };
}

/** Write one entry as `sessionKey`. `raw` is the caller's fields; nothing in it can name the writer. */
export async function appendJournalEntry(
  params: WriteParams,
  deps: JournalServiceDeps = defaultJournalServiceDeps(),
): Promise<JournalAppendResult> {
  const made = entryOf(params, deps);
  if (!made.ok) {
    return made;
  }
  let warning = made.warning;
  let entry = made.entry;
  // A replay is answered as one before the wait is checked again: what it names may have moved on since the write it
  // repeats (review of #722).
  if (entry.waitsOn && deps.checkWait && !deps.store.findReplay?.(entry)) {
    const checked = await deps.checkWait(entry.sessionKey, entry.waitsOn, { project: entry.project, nowMs: entry.at });
    if (!checked.ok) {
      return { ok: false, code: "invalid_field", field: "waitsOn.ref", message: checked.message };
    }
    if (checked.warning) {
      warning = warning ? `${warning} ${checked.warning}` : checked.warning;
    }
    if (checked.ref && checked.ref !== entry.waitsOn.ref) {
      // Stored as the store names it (a session's canonical key), so a later lookup by it matches.
      entry = { ...entry, waitsOn: { ...entry.waitsOn, ref: checked.ref } };
    }
  }
  const written = await deps.store.append(entry);
  if (!written.duplicate) {
    announceEntry(entry, written.id);
    if (deps.afterAppend) {
      try {
        const context: JournalAppendContext | undefined =
          params.writingOriginRecorded || params.writingOrigin !== undefined
            ? {
                ...(params.writingOrigin !== undefined ? { writingOrigin: params.writingOrigin } : {}),
                ...(params.writingOriginRecorded ? { writingOriginRecorded: true } : {}),
              }
            : undefined;
        await deps.afterAppend(entry, written, context);
      } catch (error) {
        log.warn(
          `journal wait wake failed after entry ${written.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
  return {
    ok: true,
    ...written,
    identity: made.identity,
    taskId: entry.taskId,
    ...(warning ? { warning } : {}),
  };
}

/**
 * The runtime's own task row for `sessionKey` (`lifecycle-events.ts`, its one
 * caller: no tool or method writes one), marked as the runtime's and written
 * only when `onlyAfter` passes the status of the session's last such row,
 * read under the same lock as the write.
 */
export async function appendRuntimeTaskEvent(
  params: WriteParams & { onlyAfter: (previous: JournalStatus | null) => boolean },
  deps: JournalServiceDeps = defaultJournalServiceDeps(),
): Promise<{ ok: true; written: boolean } | JournalRefusal> {
  const made = entryOf(params, deps);
  if (!made.ok) {
    return made;
  }
  const written = await deps.store.appendRuntime(made.entry, params.onlyAfter);
  if (written) {
    announceEntry({ ...made.entry, runtime: true }, undefined);
  }
  return { ok: true, written };
}

/**
 * Tell a page showing the arc live that an entry was written (`arc.changed`,
 * `arc-live/events.ts`): a replay wrote nothing, so it is not told. The
 * runtime's own row comes back from its write without its id.
 */
function announceEntry(entry: NewJournalEntry, id: number | undefined): void {
  emitArcChanged({
    what: "journal",
    sessionKey: entry.sessionKey,
    rootKey: entry.rootKey,
    divisionIds: [...entry.teams],
    entry: {
      ...(id === undefined ? {} : { id }),
      at: entry.at,
      kind: entry.kind,
      status: entry.status,
      taskId: entry.taskId,
      note: entry.note,
      runtime: entry.runtime,
      ...(entry.headline ? { headline: entry.headline } : {}),
    },
  });
}

/**
 * The project a read keeps to: the one it names, by id or exact name; none for
 * `all`; and the reader's own when it names none. A reader that is not a
 * session and names none reads every project.
 */
function projectToRead(
  asked: string | null,
  reader: JournalIdentity | null,
  deps: JournalServiceDeps,
): { ok: true; value: string | null } | JournalRefusal {
  if (asked === null) {
    return { ok: true, value: reader?.project ?? null };
  }
  if (asked.toLowerCase() === JOURNAL_ALL_PROJECTS) {
    return { ok: true, value: null };
  }
  const id = deps.findProject(asked);
  return id
    ? { ok: true, value: id }
    : {
        ok: false,
        code: "invalid_field",
        field: "project",
        message: `project names no single project here: give a project's id or exact name, or ${JOURNAL_ALL_PROJECTS} for every project.`,
      };
}

/**
 * Read the journal. `readerSessionKey` is the session reading, when there is
 * one: its branch is the default scope, its project the default project, and
 * a branch or tree scope needs it.
 */
export function queryJournal(
  params: { readerSessionKey: string | null; raw: Record<string, unknown>; maxBytes: number },
  deps: JournalServiceDeps = defaultJournalServiceDeps(),
): JournalQueryResult {
  const filters = parseJournalRead(params.raw, {
    nowMs: deps.now(),
    defaultScope: params.readerSessionKey ? "branch" : "all",
  });
  if (!filters.ok) {
    return { ok: false, code: "invalid_field", field: filters.field, message: filters.message };
  }
  const position = filters.value.scope;
  if (position !== "all" && !params.readerSessionKey) {
    return {
      ok: false,
      code: "invalid_field",
      field: "scope",
      message: `scope ${position} needs the session whose ${position} to read; name it, or read scope all.`,
    };
  }
  // The reader's own row places its branch or tree, and gives the project a read naming none keeps to.
  const reader = params.readerSessionKey ? deps.identify(params.readerSessionKey) : null;
  if (params.readerSessionKey && !reader) {
    return unknownSession(params.readerSessionKey);
  }
  const project = projectToRead(filters.value.project, reader, deps);
  if (!project.ok) {
    return project;
  }
  let scope: JournalScopeResolved = { kind: "all", project: project.value };
  let branchTruncated = false;
  if (reader && position === "tree") {
    scope = { kind: "tree", rootKey: reader.rootKey, project: project.value };
  } else if (reader && position === "branch") {
    const branch = deps.branch(reader.sessionKey);
    branchTruncated = branch.truncated;
    scope = { kind: "branch", rootKey: reader.rootKey, sessionKeys: branch.sessionKeys, project: project.value };
  }
  const page = deps.store.readPage({ filters: filters.value, scope, maxBytes: params.maxBytes });
  return { ok: true, page, scope: scope.kind, project: project.value, branchTruncated };
}
