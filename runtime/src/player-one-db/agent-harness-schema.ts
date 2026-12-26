import type { DatabaseSync } from "node:sqlite";

/**
 * Harness agents in 1p.db (private-repo/1p/plans/harness-agents/, part 2).
 * Called once from `migratePlayerOneDb`, the one migration owner, after
 * `ensureAgentProfilesSchema`; a sibling module for the reason that one is. A
 * new table only, so a fresh database and a migrated one take the same path.
 *
 * One row per agent whose chats run on a coding harness (Claude Code, Codex
 * and the others `canon/harnesses/` defines): which harness, on which machine
 * (null for this instance), its account column (`arc` or `own`; every write
 * stores `arc`, and since every harness runs only through Arc's endpoint this
 * build no longer reads it, though an older image does), how far it reaches (`folder`, its home and
 * extra folders, or `computer`, sandbox off), whether it is read-only, its
 * default model and the models it may use, and the names of the `mcp.servers`
 * entries it is given. `agents/agent-harness/store.ts` is the only module that
 * reads or writes it.
 *
 * Not in `agent.json`: that file's strict schema and the boot's key sweep
 * would strip the block, and an older image would read the agent as an
 * ordinary embedded one (plan, part 2).
 *
 * `harness` has no CHECK on purpose: a later image adds harnesses, and the
 * store reads one this image does not know as no row. `account` and `reach`
 * are closed, as `agent_profiles.provenance` is, since what may be done with
 * the agent depends on them: a reach this image could not reason about must
 * not be stored at all.
 *
 * `effort` (added later, by `ALTER TABLE`) is the agent's default reasoning
 * effort, in its harness's own words, or null for its harness's own; a row
 * written before it reads as null. `model_set_by` (added with it) says who set
 * the default model, `operator` or `agent`, written by the runtime from who
 * made the change, never from what it named; null, as for a row written
 * before it, counts as no operator's choice. `routing_profile` (added later
 * the same way) names the routing profile its sessions take their models from
 * (`agents/routing/profiles.ts`); null, as for a row written before it, is its
 * harness's built-in one, which is what such a row ran on. `sign_in_home`
 * (added later the same way) is, for a harness on the person's own
 * sign-in on a paired computer, one folder name under the home of the account
 * Sidekick runs as there, which the harness's CLI is started with as its home,
 * so several sign-ins can live on one computer; null, as for a row written
 * before it, is the account's own home, which is what such a row ran on.
 *
 * `agent_id` is the agent's registered id as `agentProfileRowKey` spells it,
 * not a foreign key, since registrations live in files. The row goes with its
 * agent: `removeAgentRecord` (agents/agent-record/remove.ts) removes it, and
 * the settling of a new agent of the id clears one an earlier agent left
 * (agents/agent-record/settle.ts).
 */
export function ensureAgentHarnessSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_harness (
      agent_id         TEXT PRIMARY KEY,
      harness          TEXT NOT NULL,
      machine          TEXT,
      account          TEXT NOT NULL CHECK (account IN ('arc', 'own')),
      reach            TEXT NOT NULL CHECK (reach IN ('folder', 'computer')),
      read_only        INTEGER NOT NULL DEFAULT 0 CHECK (read_only IN (0, 1)),
      model            TEXT,
      models_json      TEXT NOT NULL DEFAULT '[]',
      mcp_servers_json TEXT NOT NULL DEFAULT '[]',
      created_at       TEXT NOT NULL,
      updated_at       TEXT NOT NULL
    )
  `);
  const present = new Set(
    (db.prepare("PRAGMA table_info(agent_harness)").all() as Array<{ name: string }>).map((column) => column.name),
  );
  if (!present.has("effort")) {
    db.exec("ALTER TABLE agent_harness ADD COLUMN effort TEXT");
  }
  if (!present.has("model_set_by")) {
    db.exec("ALTER TABLE agent_harness ADD COLUMN model_set_by TEXT");
  }
  if (!present.has("routing_profile")) {
    db.exec("ALTER TABLE agent_harness ADD COLUMN routing_profile TEXT");
  }
  if (!present.has("routing_profile_set_by")) {
    db.exec("ALTER TABLE agent_harness ADD COLUMN routing_profile_set_by TEXT");
  }
  if (!present.has("seat_json")) {
    db.exec("ALTER TABLE agent_harness ADD COLUMN seat_json TEXT");
  }
  if (!present.has("sign_in_home")) {
    db.exec("ALTER TABLE agent_harness ADD COLUMN sign_in_home TEXT");
  }
}
