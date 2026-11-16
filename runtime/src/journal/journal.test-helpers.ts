import type { DatabaseSync } from "node:sqlite";
import { openJournalDb } from "./database.js";
import { JOURNAL_LIMITS, type JournalReadFilters } from "./fields.js";
import type { JournalIdentity } from "./identity.js";
import type { JournalServiceDeps } from "./service.js";
import { createJournalStore, type JournalStore, type NewJournalEntry } from "./store.js";

/**
 * A small arc for service, method and tool tests: main at the root, a manager
 * under it with two workers, and a stranger in another tree. Identities come
 * from this table, as they would from the session store; branches from it too.
 * Main leads team-build, whose manager and workers are in it; the stranger has
 * a team of its own in its own tree. Every one is filed under the Build
 * project but `away`, a worker under the manager filed under another: an arc
 * across two projects.
 */

/** The projects the ARC sessions are filed under, by id and by name. */
export const PROJECTS = {
  build: { id: "proj-build", name: "Build" },
  away: { id: "proj-away", name: "Away" },
} as const;

export const ARC = {
  main: {
    sessionKey: "agent:main:main",
    who: "main",
    managerKey: null,
    rootKey: "agent:main:main",
    role: null,
    teams: ["team-build"],
    arc: "agent:main:main",
    project: PROJECTS.build.id,
  },
  manager: {
    sessionKey: "agent:main:subagent:mgr",
    who: "build-manager",
    managerKey: "agent:main:main",
    rootKey: "agent:main:main",
    role: "manager",
    teams: ["team-build"],
    arc: "agent:main:main",
    project: PROJECTS.build.id,
  },
  worker1: {
    sessionKey: "agent:main:subagent:w1",
    who: "worker-one",
    managerKey: "agent:main:subagent:mgr",
    rootKey: "agent:main:main",
    role: "worker",
    teams: ["team-build"],
    arc: "agent:main:main",
    project: PROJECTS.build.id,
  },
  worker2: {
    sessionKey: "agent:main:subagent:w2",
    who: "worker-two",
    managerKey: "agent:main:subagent:mgr",
    rootKey: "agent:main:main",
    role: "worker",
    teams: ["team-build"],
    arc: "agent:main:main",
    project: PROJECTS.build.id,
  },
  stranger: {
    sessionKey: "agent:other:subagent:x",
    who: "stranger",
    managerKey: "agent:other:main",
    rootKey: "agent:other:main",
    role: "worker",
    teams: ["team-other"],
    arc: "agent:other:main",
    project: PROJECTS.build.id,
  },
  away: {
    sessionKey: "agent:main:subagent:away",
    who: "worker-away",
    managerKey: "agent:main:subagent:mgr",
    rootKey: "agent:main:main",
    role: "worker",
    teams: ["team-build"],
    arc: "agent:main:main",
    project: PROJECTS.away.id,
  },
} as const satisfies Record<string, Omit<JournalIdentity, "teams"> & { teams: readonly string[] }>;

const BELOW: Record<string, string[]> = {
  "agent:main:main": [
    "agent:main:subagent:mgr",
    "agent:main:subagent:w1",
    "agent:main:subagent:w2",
    "agent:main:subagent:away",
  ],
  "agent:main:subagent:mgr": ["agent:main:subagent:w1", "agent:main:subagent:w2", "agent:main:subagent:away"],
};

export function arcServiceDeps(store: JournalStore, now: () => number = () => 1_000): JournalServiceDeps {
  const byKey = new Map<string, JournalIdentity>(
    Object.values(ARC).map((identity) => [identity.sessionKey, { ...identity, teams: [...identity.teams] }]),
  );
  return {
    store,
    now,
    identify: (sessionKey) => byKey.get(sessionKey) ?? null,
    branch: (sessionKey) => ({ sessionKeys: [sessionKey, ...(BELOW[sessionKey] ?? [])], truncated: false }),
    findProject: (idOrName) =>
      Object.values(PROJECTS).find(
        (project) => project.id === idOrName || project.name.toLowerCase() === idOrName.toLowerCase(),
      )?.id ?? null,
  };
}

/** A journal on its own in-memory database, opened as journal.db is, writing synchronously in place of the write slot. */
export function memoryJournal(): { db: DatabaseSync; store: JournalStore } {
  const db = openJournalDb(":memory:");
  const store = createJournalStore({ db: () => db, write: async (run) => run() });
  return { db, store };
}

export function entry(overrides: Partial<NewJournalEntry> = {}): NewJournalEntry {
  return {
    at: 1_000,
    who: "worker-1",
    sessionKey: "agent:main:subagent:w1",
    managerKey: "agent:main:subagent:m1",
    rootKey: "agent:main:main",
    kind: "status",
    scale: "task",
    urgency: "routine",
    status: "active",
    taskId: null,
    note: "working",
    files: [],
    idemKey: null,
    role: null,
    teams: [],
    arc: null,
    project: PROJECTS.build.id,
    runtime: false,
    ...overrides,
  };
}

export function readFilters(overrides: Partial<JournalReadFilters> = {}): JournalReadFilters {
  return {
    scope: "all",
    sinceMs: null,
    untilMs: null,
    status: null,
    kind: null,
    minScale: null,
    minUrgency: null,
    arc: null,
    project: null,
    file: null,
    taskId: null,
    who: null,
    team: null,
    role: null,
    text: null,
    runtime: false,
    history: false,
    limit: JOURNAL_LIMITS.defaultLimit,
    cursor: null,
    ...overrides,
  };
}

/** Many rows fast, straight into the table: for walks and plans, not for the write path. */
export function seedRows(db: DatabaseSync, count: number, shape: (index: number) => Partial<NewJournalEntry>): void {
  const insert = db.prepare(
    `INSERT INTO journal_entries
       (at, who, session_key, manager_key, root_key, status, task_id, note, role, teams, kind, scale, urgency, arc,
        project)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const file = db.prepare("INSERT INTO journal_files (entry_id, at, path, name) VALUES (?, ?, ?, ?)");
  db.exec("BEGIN");
  for (let index = 0; index < count; index += 1) {
    const row = entry({ at: 1_000 + index, ...shape(index) });
    const { lastInsertRowid } = insert.run(
      row.at,
      row.who,
      row.sessionKey,
      row.managerKey,
      row.rootKey,
      row.status,
      row.taskId,
      row.note,
      row.role,
      row.teams.length > 0 ? JSON.stringify(row.teams) : null,
      row.kind,
      row.scale,
      row.urgency,
      row.arc,
      row.project,
    );
    for (const path of row.files) {
      file.run(lastInsertRowid, row.at, path, path.split("/").at(-1) ?? path);
    }
  }
  db.exec("COMMIT");
}
