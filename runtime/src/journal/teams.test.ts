import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { ensureJournalSchema } from "../player-one-db/journal-schema.js";
import type { ArcTeamFields } from "../sessions/arc-team.js";
import { openJournalDb } from "./database.js";
import { identifyJournalSession } from "./identity.js";
import { arcServiceDeps, ARC, entry, memoryJournal, readFilters, seedRows } from "./journal.test-helpers.js";
import { pruneJournal } from "./prune.js";
import { appendJournalEntry, queryJournal, type JournalServiceDeps } from "./service.js";
import { createJournalStore } from "./store.js";

/** Each entry its own task: a read shows each task's latest entry only. */
const fixtureTask = (() => {
  let n = 0;
  return () => `t-fixture-${++n}`;
})();

/**
 * Every journal entry carries its writer's role and the set of team ids it
 * belongs to, stamped by the journal from the session rows, and a read by one
 * team id gives that team and every team below it (Frank, 2026-11-10).
 */

const MAIN = "agent:main:main";
const LEAD = "agent:main:subagent:lead";
const UI = "agent:main:subagent:ui";
const UI_W = "agent:main:subagent:ui-w1";
const API = "agent:main:subagent:api";
const API_W = "agent:main:subagent:api-w1";
const DOCS = "agent:main:subagent:docs";
/** A helper the lead started with `sessions_spawn`, which names no team. */
const HELPER = "agent:main:subagent:lead-helper";

/**
 * An arc as Frank ruled it: the main chat leads team-arc, whose members are
 * its lead and a docs worker; the lead leads team-ui, whose members are a
 * worker and the UI manager; the UI manager leads team-ui-api. The lead's
 * `sessions_spawn` helper has no team of its own.
 */
const ROWS: Record<string, ArcTeamFields> = {
  [MAIN]: { arcTeamsLed: ["team-arc"] },
  [LEAD]: { spawnedBy: MAIN, arcTeam: "team-arc", role: "manager", arcTeamsLed: ["team-ui"] },
  [DOCS]: { spawnedBy: MAIN, arcTeam: "team-arc", role: "worker" },
  [UI]: { spawnedBy: LEAD, arcTeam: "team-ui", role: "manager", arcTeamsLed: ["team-ui-api"] },
  [UI_W]: { spawnedBy: LEAD, arcTeam: "team-ui", role: "worker" },
  [API]: { spawnedBy: UI, arcTeam: "team-ui-api", role: "manager" },
  [API_W]: { spawnedBy: UI, arcTeam: "team-ui-api", role: "worker" },
  [HELPER]: { spawnedBy: LEAD },
};

function arcDeps(rows: Record<string, ArcTeamFields> = ROWS): { deps: JournalServiceDeps; db: DatabaseSync } {
  const { db, store } = memoryJournal();
  const read = (key: string) => rows[key];
  return {
    db,
    deps: {
      store,
      now: () => 1_000,
      identify: (sessionKey) =>
        identifyJournalSession(sessionKey, {
          load: (key) => ({ canonicalKey: key, entry: read(key) }),
          readLead: read,
          projectOf: () => "proj-ui",
        }),
      branch: (sessionKey) => ({ sessionKeys: [sessionKey], truncated: false }),
      findProject: () => null,
    },
  };
}

async function writeFromEverySession(deps: JournalServiceDeps): Promise<void> {
  for (const sessionKey of Object.keys(ROWS)) {
    const written = await appendJournalEntry(
      {
        sessionKey,
        raw: {
          kind: "status",
          scale: "task",
          urgency: "routine",
          taskId: fixtureTask(),
          status: "active",
          note: `from ${sessionKey}`,
        },
        idemKey: null,
      },
      deps,
    );
    expect(written.ok).toBe(true);
  }
}

const writersOf = (result: ReturnType<typeof queryJournal>) =>
  result.ok ? result.page.entries.map((view) => view.sessionKey).toSorted() : result;

describe("a journal entry's teams and role", () => {
  it("an entry is stamped with the full set and the role, from the rows and never from the caller", async () => {
    const { deps } = arcDeps();
    await appendJournalEntry(
      {
        sessionKey: API_W,
        raw: {
          kind: "status",
          scale: "task",
          urgency: "routine",
          taskId: fixtureTask(),
          status: "active",
          note: "building",
          team: "team-x",
          role: "manager",
        },
        idemKey: null,
      },
      deps,
    );
    await appendJournalEntry(
      {
        sessionKey: UI,
        raw: {
          kind: "status",
          scale: "task",
          urgency: "routine",
          taskId: fixtureTask(),
          status: "waiting",
          note: "on api",
        },
        idemKey: null,
      },
      deps,
    );
    const read = queryJournal({ readerSessionKey: null, raw: {}, maxBytes: 64_000 }, deps);

    expect(read.ok && read.page.entries.map(({ sessionKey, role, teams }) => ({ sessionKey, role, teams }))).toEqual([
      // A manager's entry carries the teams it leads as well as its own.
      { sessionKey: UI, role: "manager", teams: ["team-ui", "team-ui-api", "team-arc"] },
      { sessionKey: API_W, role: "worker", teams: ["team-ui-api", "team-ui", "team-arc"] },
    ]);
  });

  it("a read by a team id returns that team and its sub-teams and nothing else", async () => {
    const { deps } = arcDeps();
    await writeFromEverySession(deps);

    const ui = queryJournal({ readerSessionKey: null, raw: { team: "team-ui" }, maxBytes: 64_000 }, deps);
    expect(ui).toMatchObject({ ok: true, page: { index: "sqlite_autoindex_journal_teams_1" } });
    // team-ui's lead, its worker, its manager and the lead's helper, and team-ui-api below it.
    expect(writersOf(ui)).toEqual([API, API_W, HELPER, LEAD, UI, UI_W].toSorted());
    expect(
      writersOf(queryJournal({ readerSessionKey: null, raw: { team: "team-ui-api" }, maxBytes: 64_000 }, deps)),
    ).toEqual([API, API_W, UI].toSorted());
    expect(
      writersOf(queryJournal({ readerSessionKey: null, raw: { team: "team-none" }, maxBytes: 64_000 }, deps)),
    ).toEqual([]);
  });

  it("a division id of a meaningful prefix and twelve hex characters is stamped and read like an older one, and the two nest", async () => {
    const fresh = "leaflet-3f9a1c2e77b0";
    const { deps } = arcDeps({
      [MAIN]: { arcTeamsLed: ["div-a1b2"] },
      [LEAD]: { spawnedBy: MAIN, arcTeam: "div-a1b2", role: "manager", arcTeamsLed: [fresh] },
      [UI_W]: { spawnedBy: LEAD, arcTeam: fresh, role: "worker" },
    });
    for (const sessionKey of [LEAD, UI_W]) {
      await appendJournalEntry(
        {
          sessionKey,
          raw: {
            kind: "status",
            scale: "task",
            urgency: "routine",
            taskId: fixtureTask(),
            status: "active",
            note: "x",
          },
          idemKey: null,
        },
        deps,
      );
    }
    const read = queryJournal({ readerSessionKey: null, raw: { team: fresh }, maxBytes: 64_000 }, deps);
    expect(read.ok && read.page.entries.map(({ sessionKey, teams }) => ({ sessionKey, teams }))).toEqual([
      { sessionKey: UI_W, teams: [fresh, "div-a1b2"] },
      { sessionKey: LEAD, teams: ["div-a1b2", fresh] },
    ]);
    expect(
      writersOf(queryJournal({ readerSessionKey: null, raw: { team: "div-a1b2" }, maxBytes: 64_000 }, deps)),
    ).toEqual([LEAD, UI_W].toSorted());
    // A read by an id nobody holds, even one that differs only in its hex, finds nothing.
    expect(
      writersOf(
        queryJournal({ readerSessionKey: null, raw: { team: "leaflet-3f9a1c2e77b1" }, maxBytes: 64_000 }, deps),
      ),
    ).toEqual([]);
  });

  it("a read by role keeps the writers of that role, alone or with a team", async () => {
    const { deps } = arcDeps();
    await writeFromEverySession(deps);
    expect(
      writersOf(queryJournal({ readerSessionKey: null, raw: { role: "worker" }, maxBytes: 64_000 }, deps)),
    ).toEqual([API_W, DOCS, UI_W].toSorted());
    expect(
      writersOf(
        queryJournal({ readerSessionKey: null, raw: { team: "team-ui", role: "manager" }, maxBytes: 64_000 }, deps),
      ),
    ).toEqual([API, LEAD, UI].toSorted());
  });

  it("a team read by a session reads its whole tree, past its own branch, unless it names a scope", async () => {
    const deps = arcServiceDeps(memoryJournal().store);
    for (const who of [ARC.main, ARC.manager, ARC.worker1, ARC.stranger]) {
      await appendJournalEntry(
        {
          sessionKey: who.sessionKey,
          raw: {
            kind: "status",
            scale: "task",
            urgency: "routine",
            taskId: fixtureTask(),
            status: "active",
            note: "x",
          },
          idemKey: null,
        },
        deps,
      );
    }
    const reader = ARC.worker1.sessionKey;
    const team = queryJournal({ readerSessionKey: reader, raw: { team: "team-build" }, maxBytes: 64_000 }, deps);
    expect(team).toMatchObject({ ok: true, scope: "tree" });
    expect(writersOf(team)).toEqual([ARC.main.sessionKey, ARC.manager.sessionKey, reader].toSorted());
    const branch = queryJournal(
      { readerSessionKey: reader, raw: { team: "team-build", scope: "branch" }, maxBytes: 64_000 },
      deps,
    );
    expect(writersOf(branch)).toEqual([reader]);
  });

  it("the prune removes what teams added with the entries it removes", async () => {
    const { db, store } = memoryJournal();
    seedRows(db, 500, (index) => ({ teams: index % 2 === 0 ? ["team-a", "team-b"] : ["team-a"], role: "worker" }));
    expect(await pruneJournal({ store, maxEntries: 200 })).toMatchObject({ removed: 300, complete: true });

    const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
    expect(count("SELECT COUNT(*) AS n FROM journal_teams")).toBe(300);
    expect(
      count(
        "SELECT COUNT(*) AS n FROM journal_teams t LEFT JOIN journal_entries e ON e.id = t.entry_id WHERE e.id IS NULL",
      ),
    ).toBe(0);
  });

  it("old entries without a set still read, after the upgrade, and a team read does not count them in", async () => {
    // journal.db as the first build wrote it: version 1, no role, no teams.
    const db = new DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE journal_entries (
        id INTEGER PRIMARY KEY, at INTEGER NOT NULL, who TEXT NOT NULL, session_key TEXT NOT NULL,
        manager_key TEXT, root_key TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active', 'waiting', 'blocked', 'completed', 'failed')),
        task_id TEXT, note TEXT NOT NULL, idem_key TEXT);
      INSERT INTO journal_entries (at, who, session_key, root_key, status, note)
        VALUES (500, 'old', 'agent:main:subagent:old', 'agent:main:main', 'completed', 'written before teams');
      PRAGMA user_version = 1;
    `);
    // The upgrade runs on open, and again harmlessly when an open died part way.
    ensureJournalSchema(db);
    db.exec("PRAGMA user_version = 1");
    ensureJournalSchema(db);
    const store = createJournalStore({ db: () => db, write: async (run) => run() });
    await store.append(entry({ at: 900, teams: ["team-a"], role: "worker" }));

    expect(store.readPage({ filters: readFilters(), scope: { kind: "all" }, maxBytes: 64_000 }).entries).toMatchObject([
      { at: 900, role: "worker", teams: ["team-a"] },
      { at: 500, who: "old", role: null, teams: [], note: "written before teams" },
    ]);
    expect(
      store.readPage({ filters: readFilters({ team: "team-a" }), scope: { kind: "all" }, maxBytes: 64_000 }).entries,
    ).toMatchObject([{ at: 900 }]);
  });

  it("a fresh journal.db has the team table, keyed in the order a team read walks", () => {
    const db = openJournalDb(":memory:");
    const plan = db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT entry_id FROM journal_teams INDEXED BY sqlite_autoindex_journal_teams_1
          WHERE team = ? ORDER BY at DESC, entry_id DESC LIMIT 5`,
      )
      .all("team-a") as Array<{ detail: string }>;
    expect(plan.map((row) => row.detail)).toEqual(["SEARCH journal_teams USING PRIMARY KEY (team=?)"]);
  });
});
