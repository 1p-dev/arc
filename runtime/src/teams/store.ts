/**
 * The `teams` and `team_members` tables of 1p.db: every read and write of
 * them (`store.one-owner.test.ts` holds the tree to that).
 *
 * The schema is in `player-one-db/teams-schema.ts`. This module trusts its
 * input: text and ids are checked where they come in (`validate.ts`,
 * `roster.ts`), and the roster rules run inside the write lock through
 * `changeTeam`, so two writes at once cannot each pass a check the other
 * breaks. Every write goes through the 1p.db write slot
 * (`runPlayerOneDbWrite`), one transaction each, taking the lock first.
 *
 * `team_members.reports_to` is never read: a team has no reporting lines. The
 * column stays for an older image (the schema says why); a new row leaves it
 * null, and `clearRetiredReportingLines` empties it at boot.
 */

import type { DatabaseSync } from "node:sqlite";
import { getPlayerOneDb, runPlayerOneDbWrite } from "../player-one-db/database.js";
import type { RosterMember } from "./roster.js";

export const TEAMS_TABLE = "teams";
export const TEAM_MEMBERS_TABLE = "team_members";

export type TeamRecord = {
  id: string;
  name: string;
  summary: string;
  description: string;
  createdAt: string;
  updatedAt: string;
  /** Ordered by position, then agent id. */
  members: RosterMember[];
};

export type TeamFields = { name: string; summary: string; description: string };

/** What a change writes: the team's own fields given, and the whole roster when it moves. */
export type TeamChange = { fields?: Partial<TeamFields>; members?: readonly RosterMember[] };

export type TeamChangeOutcome<R> =
  | { kind: "missing" }
  | { kind: "refused"; refusal: R }
  | { kind: "written"; team: TeamRecord; changed: boolean };

type TeamRow = {
  id: string;
  name: string;
  summary: string;
  description: string;
  created_at: string;
  updated_at: string;
};
type MemberRow = {
  team_id: string;
  agent_id: string;
  role: string;
  title: string;
  summary: string;
  description: string;
  position: number;
};

const MEMBER_COLUMNS = "team_id, agent_id, role, title, summary, description, position";

function member(row: MemberRow): RosterMember {
  return {
    agentId: row.agent_id,
    role: row.role,
    title: row.title,
    summary: row.summary,
    description: row.description,
    position: Number(row.position),
  };
}

function records(db: DatabaseSync, teams: TeamRow[]): TeamRecord[] {
  const membersOf = new Map<string, RosterMember[]>(teams.map((team) => [team.id, []]));
  if (teams.length > 0) {
    const rows = db
      .prepare(
        `SELECT ${MEMBER_COLUMNS} FROM ${TEAM_MEMBERS_TABLE}
          WHERE team_id IN (${teams.map(() => "?").join(", ")})
          ORDER BY team_id, position, agent_id`,
      )
      .all(...teams.map((team) => team.id)) as MemberRow[];
    for (const row of rows) {
      membersOf.get(row.team_id)?.push(member(row));
    }
  }
  return teams.map((team) => ({
    id: team.id,
    name: team.name,
    summary: team.summary,
    description: team.description,
    createdAt: team.created_at,
    updatedAt: team.updated_at,
    members: membersOf.get(team.id) ?? [],
  }));
}

function readWith(db: DatabaseSync, teamId: string): TeamRecord | undefined {
  const row = db.prepare(`SELECT * FROM ${TEAMS_TABLE} WHERE id = ?`).get(teamId) as TeamRow | undefined;
  return row ? records(db, [row])[0] : undefined;
}

function hasTeam(db: DatabaseSync, teamId: string): boolean {
  return db.prepare(`SELECT 1 FROM ${TEAMS_TABLE} WHERE id = ? LIMIT 1`).get(teamId) !== undefined;
}

function insertTeamRow(db: DatabaseSync, team: TeamFields & { id: string }, now: string): void {
  db.prepare(
    `INSERT INTO ${TEAMS_TABLE} (id, name, summary, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(team.id, team.name, team.summary, team.description, now, now);
}

export function readTeamRecord(teamId: string): TeamRecord | undefined {
  return readWith(getPlayerOneDb(), teamId);
}

/** Every team, by name and then id. */
export function listTeamRecords(): TeamRecord[] {
  const db = getPlayerOneDb();
  const rows = db.prepare(`SELECT * FROM ${TEAMS_TABLE} ORDER BY name COLLATE NOCASE, id`).all() as TeamRow[];
  return records(db, rows);
}

export function teamExists(teamId: string): boolean {
  return hasTeam(getPlayerOneDb(), teamId);
}

export function listTeamIds(): string[] {
  const rows = getPlayerOneDb().prepare(`SELECT id FROM ${TEAMS_TABLE} ORDER BY id`).all() as Array<{ id: string }>;
  return rows.map((row) => row.id);
}

/** Every agent id a member row holds, as stored. */
export function listTeamMemberAgentIds(): string[] {
  const rows = getPlayerOneDb()
    .prepare(`SELECT DISTINCT agent_id FROM ${TEAM_MEMBERS_TABLE} ORDER BY agent_id`)
    .all() as Array<{ agent_id: string }>;
  return rows.map((row) => row.agent_id);
}

/** Run `run` in one transaction, committed unless `keep` says the result writes nothing. */
function inTransaction<T>(db: DatabaseSync, run: () => T, keep: (result: T) => boolean = () => true): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = run();
    db.exec(keep(result) ? "COMMIT" : "ROLLBACK");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function sameMember(a: RosterMember, b: RosterMember): boolean {
  return (
    a.role === b.role &&
    a.title === b.title &&
    a.summary === b.summary &&
    a.description === b.description &&
    a.position === b.position
  );
}

function writeMembers(db: DatabaseSync, teamId: string, members: readonly RosterMember[], now: string): number {
  const before = new Map((readWith(db, teamId)?.members ?? []).map((row) => [row.agentId, row]));
  const upsert = db.prepare(
    `INSERT INTO ${TEAM_MEMBERS_TABLE} (${MEMBER_COLUMNS}, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(team_id, agent_id) DO UPDATE SET
       role = excluded.role, title = excluded.title, summary = excluded.summary,
       description = excluded.description, position = excluded.position,
       updated_at = excluded.updated_at`,
  );
  const remove = db.prepare(`DELETE FROM ${TEAM_MEMBERS_TABLE} WHERE team_id = ? AND agent_id = ?`);
  let changed = 0;
  const kept = new Set(members.map((row) => row.agentId));
  for (const agentId of before.keys()) {
    if (!kept.has(agentId)) {
      changed += Number(remove.run(teamId, agentId).changes);
    }
  }
  for (const row of members) {
    const old = before.get(row.agentId);
    if (old && sameMember(old, row)) {
      continue;
    }
    const { agentId, role, title, summary, description, position } = row;
    upsert.run(teamId, agentId, role, title, summary, description, position, now, now);
    changed += 1;
  }
  return changed;
}

export type TeamInsertOutcome<R> = { kind: "inserted" } | { kind: "exists" } | { kind: "refused"; refusal: R };

/**
 * A new team, its first members, and what `alongside` writes with them (the
 * team's project links, through the projects store), in one transaction: all
 * of it or none. `alongside` runs inside the write lock after the rows are in,
 * and answers a refusal to write nothing after all, or null. Nothing is
 * written when a team with this id is there already: a resent create.
 */
export async function insertTeamRecord<R>(
  team: TeamFields & { id: string; members: readonly RosterMember[] },
  now: string,
  alongside: () => R | null = () => null,
): Promise<TeamInsertOutcome<R>> {
  const db = getPlayerOneDb();
  return runPlayerOneDbWrite(() =>
    inTransaction(
      db,
      (): TeamInsertOutcome<R> => {
        if (hasTeam(db, team.id)) {
          return { kind: "exists" };
        }
        insertTeamRow(db, team, now);
        writeMembers(db, team.id, team.members, now);
        const refusal = alongside();
        return refusal === null ? { kind: "inserted" } : { kind: "refused", refusal };
      },
      (outcome) => outcome.kind === "inserted",
    ),
  );
}

export type TeamCopyOutcome<R> =
  | { kind: "copied" }
  | { kind: "exists" }
  | { kind: "missing" }
  | { kind: "refused"; refusal: R };

/**
 * A new team copied from another, in one transaction: its own id and name,
 * and the source's summary, description and every member row as they stand
 * in the write lock. Nothing links the copy to the source. `alongside` runs once the rows are in,
 * as `insertTeamRecord`'s does, given the source. Nothing is written when the
 * copy's id is taken (a resent duplicate) or the source is not there.
 */
export async function copyTeamRecord<R>(
  sourceId: string,
  copy: { id: string; name: string },
  now: string,
  alongside: (source: TeamRecord) => R | null,
): Promise<TeamCopyOutcome<R>> {
  const db = getPlayerOneDb();
  return runPlayerOneDbWrite(() =>
    inTransaction(
      db,
      (): TeamCopyOutcome<R> => {
        if (hasTeam(db, copy.id)) {
          return { kind: "exists" };
        }
        const source = readWith(db, sourceId);
        if (!source) {
          return { kind: "missing" };
        }
        insertTeamRow(db, { ...copy, summary: source.summary, description: source.description }, now);
        writeMembers(db, copy.id, source.members, now);
        const refusal = alongside(source);
        return refusal === null ? { kind: "copied" } : { kind: "refused", refusal };
      },
      (outcome) => outcome.kind === "copied",
    ),
  );
}

/**
 * Change one team. `decide` sees the team as it is inside the write lock and
 * answers what to write, or a refusal; it must be pure, since a busy lock runs
 * it again. Nothing is written for a refusal, or when nothing differs.
 */
export async function changeTeam<R>(
  teamId: string,
  decide: (team: TeamRecord) => { write: TeamChange } | { refuse: R },
  now: string,
): Promise<TeamChangeOutcome<R>> {
  const db = getPlayerOneDb();
  return runPlayerOneDbWrite(() =>
    inTransaction(db, (): TeamChangeOutcome<R> => {
      const current = readWith(db, teamId);
      if (!current) {
        return { kind: "missing" };
      }
      const decision = decide(current);
      if ("refuse" in decision) {
        return { kind: "refused", refusal: decision.refuse };
      }
      const { fields, members } = decision.write;
      let changed = members ? writeMembers(db, teamId, members, now) : 0;
      const name = fields?.name ?? current.name;
      const summary = fields?.summary ?? current.summary;
      const description = fields?.description ?? current.description;
      const fieldsMoved = name !== current.name || summary !== current.summary || description !== current.description;
      if (fieldsMoved || changed > 0) {
        db.prepare(`UPDATE ${TEAMS_TABLE} SET name = ?, summary = ?, description = ?, updated_at = ? WHERE id = ?`).run(
          name,
          summary,
          description,
          now,
          teamId,
        );
        changed += 1;
      }
      return { kind: "written", team: readWith(db, teamId) ?? current, changed: changed > 0 };
    }),
  );
}

/**
 * Set the retired `reports_to` to null wherever it is not: what an older
 * image wrote, or a restore of its backup brought in. The teams boot step
 * runs it, so an image a tenant rolls back to finds no line naming a member
 * that has left. `updated_at` stays, since no person changed the row. Returns
 * how many rows it cleared; safe to repeat.
 */
export async function clearRetiredReportingLines(): Promise<number> {
  const db = getPlayerOneDb();
  return runPlayerOneDbWrite(() =>
    Number(db.prepare(`UPDATE ${TEAM_MEMBERS_TABLE} SET reports_to = NULL WHERE reports_to IS NOT NULL`).run().changes),
  );
}

/** Remove a team; its members go with it (`ON DELETE CASCADE`). False when there was none. */
export async function deleteTeamRecord(teamId: string): Promise<boolean> {
  const db = getPlayerOneDb();
  return runPlayerOneDbWrite(
    () => Number(db.prepare(`DELETE FROM ${TEAMS_TABLE} WHERE id = ?`).run(teamId).changes) > 0,
  );
}

/**
 * Remove these agents from every team, keyed as stored. Returns the teams
 * that changed, so each is announced. Safe to repeat, and on empty tables.
 */
export async function deleteMembershipsOfAgents(agentIds: readonly string[], now: string): Promise<string[]> {
  if (agentIds.length === 0) {
    return [];
  }
  const db = getPlayerOneDb();
  return runPlayerOneDbWrite(() =>
    inTransaction(db, () => {
      const teamsOf = db.prepare(`SELECT DISTINCT team_id FROM ${TEAM_MEMBERS_TABLE} WHERE agent_id = ?`);
      const remove = db.prepare(`DELETE FROM ${TEAM_MEMBERS_TABLE} WHERE agent_id = ?`);
      const touch = db.prepare(`UPDATE ${TEAMS_TABLE} SET updated_at = ? WHERE id = ?`);
      const touched = new Set<string>();
      for (const agentId of agentIds) {
        for (const row of teamsOf.all(agentId) as Array<{ team_id: string }>) {
          touched.add(row.team_id);
        }
        remove.run(agentId);
      }
      for (const teamId of touched) {
        touch.run(now, teamId);
      }
      return [...touched].toSorted();
    }),
  );
}
