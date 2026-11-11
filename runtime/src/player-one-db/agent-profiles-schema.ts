import type { DatabaseSync } from "node:sqlite";

/**
 * Agent profiles in 1p.db (schema version 60;
 * private-repo/1p/plans/agent-profiles/PLAN.md). Called once from
 * `migratePlayerOneDb`, the one migration owner, after
 * `ensureProjectParentsSchema`; a sibling module for the reason that one is.
 * A new table and its index only, so a fresh database and a migrated one take
 * the same path and no existing row is touched.
 *
 * One row per agent: the profile it has (`agents/agent-profiles/table.ts`),
 * the kind of worker it is when it is one, and whether somebody chose that
 * (`chosen`) or the boot's fill worked it out from the agent's registration
 * (`guessed`). `agents/agent-profiles/store.ts` is the only module that reads
 * or writes it.
 *
 * `profile` and `worker_kind` have no CHECK on purpose. A later image adds
 * profiles (`coding` is next), and an older image that is rolled back to must
 * keep such a row as it is rather than refuse or rewrite it; the store reads a
 * value this image does not know as "no row". `provenance` is closed, since
 * what a reader may do with a row depends on it.
 *
 * There is no project column. An agent's projects are its `project_links` rows
 * (`entity_type = 'agent'`, indexed both ways) in this same database, and a
 * second copy here could disagree with them. The profiles of a project's
 * agents are a join:
 *
 *   SELECT p.* FROM agent_profiles p
 *     JOIN project_links l ON l.entity_type = 'agent' AND l.entity_id = p.agent_id
 *    WHERE l.project_id = ?
 *
 * `agent_id` is the agent's registered id and nothing else, so a later table
 * (teams) can refer to an agent by it. It is not a foreign key: registrations
 * live in `<state>/agents/<id>/agent.json`, not in a table. The row goes with
 * its agent: `forgetDeletedAgentRows` (agents/registry/delete.ts) removes it
 * whatever its other steps do, with or without the orchestration store, and
 * the CLI's `agents delete`, which reaches no other catalogue row, removes it
 * itself.
 */
export function ensureAgentProfilesSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_profiles (
      agent_id    TEXT PRIMARY KEY,
      profile     TEXT NOT NULL,
      worker_kind TEXT,
      provenance  TEXT NOT NULL CHECK (provenance IN ('chosen', 'guessed')),
      created_at  TEXT NOT NULL,
      updated_at  TEXT NOT NULL
    )
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_agent_profiles_profile ON agent_profiles(profile)");
}
