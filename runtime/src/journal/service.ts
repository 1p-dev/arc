import { createHash } from "node:crypto";
import { readJournalBranch, type JournalBranchReader } from "./branch.js";
import { parseJournalWrite, type JournalWriteFields } from "./fields.js";
import { identifyJournalSession, type JournalIdentity } from "./identity.js";
import type { JournalScopeResolved } from "./query-plan.js";
import { parseJournalRead } from "./read-filters.js";
import { createJournalStore, type JournalPage, type JournalStore } from "./store.js";

/**
 * The arc journal's two operations, shared by the `journal` tool and the
 * `journal.append` / `journal.query` gateway methods. Each boundary hands in
 * what arrived, untouched, and the session it speaks for; this parses it once
 * (`fields.ts`, `read-filters.ts`), takes the writer's identity from the
 * session store, and calls the store.
 */

export type JournalServiceDeps = {
  store: JournalStore;
  now: () => number;
  identify: (sessionKey: string) => JournalIdentity | null;
  branch: JournalBranchReader;
};

let defaultStore: JournalStore | null = null;

function defaultDeps(): JournalServiceDeps {
  defaultStore ??= createJournalStore();
  return {
    store: defaultStore,
    now: Date.now,
    identify: identifyJournalSession,
    branch: readJournalBranch,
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
  | { ok: true; id: number; at: number; duplicate: boolean; identity: JournalIdentity }
  | JournalRefusal;

export type JournalQueryResult =
  | { ok: true; page: JournalPage; scope: JournalScopeResolved["kind"]; branchTruncated: boolean }
  | JournalRefusal;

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
        fields.note,
        fields.taskId,
        fields.files,
      ]),
    )
    .digest("base64url")
    .slice(0, 22);
  return `${callerKey}#${digest}`;
}

/** Write one entry as `sessionKey`. `raw` is the caller's fields; nothing in it can name the writer. */
export async function appendJournalEntry(
  params: { sessionKey: string; raw: Record<string, unknown>; idemKey: string | null },
  deps: JournalServiceDeps = defaultDeps(),
): Promise<JournalAppendResult> {
  const fields = parseJournalWrite(params.raw);
  if (!fields.ok) {
    return { ok: false, code: "invalid_field", field: fields.field, message: fields.message };
  }
  const identity = deps.identify(params.sessionKey);
  if (!identity) {
    return unknownSession(params.sessionKey);
  }
  const written = await deps.store.append({
    at: deps.now(),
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
  });
  return { ok: true, ...written, identity };
}

/**
 * Read the journal. `readerSessionKey` is the session reading, when there is
 * one: its branch is the default scope, and a branch or tree scope needs it.
 */
export function queryJournal(
  params: { readerSessionKey: string | null; raw: Record<string, unknown>; maxBytes: number },
  deps: JournalServiceDeps = defaultDeps(),
): JournalQueryResult {
  const filters = parseJournalRead(params.raw, {
    nowMs: deps.now(),
    defaultScope: params.readerSessionKey ? "branch" : "all",
  });
  if (!filters.ok) {
    return { ok: false, code: "invalid_field", field: filters.field, message: filters.message };
  }
  let scope: JournalScopeResolved = { kind: "all" };
  let branchTruncated = false;
  if (filters.value.scope !== "all") {
    if (!params.readerSessionKey) {
      return {
        ok: false,
        code: "invalid_field",
        field: "scope",
        message: `scope ${filters.value.scope} needs the session whose ${filters.value.scope} to read; name it, or read scope all.`,
      };
    }
    const reader = deps.identify(params.readerSessionKey);
    if (!reader) {
      return unknownSession(params.readerSessionKey);
    }
    if (filters.value.scope === "tree") {
      scope = { kind: "tree", rootKey: reader.rootKey };
    } else {
      const branch = deps.branch(reader.sessionKey);
      branchTruncated = branch.truncated;
      scope = { kind: "branch", rootKey: reader.rootKey, sessionKeys: branch.sessionKeys };
    }
  }
  const page = deps.store.readPage({ filters: filters.value, scope, maxBytes: params.maxBytes });
  return { ok: true, page, scope: scope.kind, branchTruncated };
}
