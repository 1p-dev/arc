import type { DatabaseSync } from "node:sqlite";

/**
 * Teams in 1p.db (schema version 61; private-repo/1p/plans/teams/PLAN.md).
 * Called once from `migratePlayerOneDb`, the one migration owner, after
 * `ensureAgentProfilesSchema`; a sibling module for the reason that one is.
 * Two new tables and an index only, so a fresh database and a migrated one
 * take the same path and no existing row is touched. `teams/store.ts` is the
 * only module that reads or writes them.
 *
 * A team is a name, a one-line summary and a description. A member row is one
 * agent in one team: its role there (free text, `worker` unless given; a
 * manager or a worker by that role), its title, what it is for in this team,
 * and its place in the team's order. What the agent is in general stays on
 * the agent.
 *
 * `agent_id` is the agent's registered id, lower-cased as `agent_profiles`
 * keys it, and not a foreign key: registrations live in
 * `<state>/agents/<id>/agent.json`, not in a table. Deleting a team takes its
 * members with it (`ON DELETE CASCADE`; the connection runs with foreign keys
 * on).
 *
 * `reports_to` is retired: a team has no reporting lines (private-repo
 * 1p/tasks/teams-without-reporting-lines.md), and nothing reads or writes it.
 * The column stays, in a fresh table too, because an image a tenant can roll
 * back to selects it; every open sets it to null, so such an image draws no
 * line and never refuses a write over a member that left, and a restore from
 * an older backup, which brings its values back, is cleared on the next open.
 * The old values are in the copy taken before the version that retired it
 * (`TEAMS_NO_REPORTING_LINES_SCHEMA_VERSION`). Drop the column once no
 * rollback image reads it.
 *
 * The CHECKs are the invariants no later image will relax: a team has a name,
 * and the retired `reports_to` never names the member itself. The length
 * limits are not CHECKs on purpose. They are checked once at the boundary (`teams/validate.ts`), and a
 * limit written into a CHECK can only be changed in SQLite by rebuilding the
 * table.
 *
 * There is no project column. A team's projects are its `project_links` rows
 * (`entity_type = 'team'`) in this same database.
 */
export function ensureTeamsSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS teams (
      id          TEXT PRIMARY KEY,
      name        TEXT NOT NULL CHECK (length(name) > 0),
      summary     TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      created_at  TEXT NOT NULL,
      updated_at  TEXT NOT NULL
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS team_members (
      team_id     TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
      agent_id    TEXT NOT NULL,
      role        TEXT NOT NULL DEFAULT 'worker',
      title       TEXT NOT NULL DEFAULT '',
      summary     TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      reports_to  TEXT CHECK (reports_to IS NULL OR reports_to <> agent_id),
      position    INTEGER NOT NULL DEFAULT 0,
      created_at  TEXT NOT NULL,
      updated_at  TEXT NOT NULL,
      PRIMARY KEY (team_id, agent_id)
    )
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_team_members_agent ON team_members(agent_id)");
  // The retired reporting lines (above); a no-op once cleared. updated_at stays: no person changed the row.
  db.exec("UPDATE team_members SET reports_to = NULL WHERE reports_to IS NOT NULL");
}
