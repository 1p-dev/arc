/**
 * The `agent_profiles` table of 1p.db: every read and write of it.
 *
 * One row per agent says which profile it has, which kind of worker it is when
 * it is one, and where that came from. A `chosen` row was given to the agent
 * by whoever created or changed it. A `guessed` row is what was worked out
 * from the agent's registration, when it was registered
 * (`agent-record/settle.ts`) or by the boot's fill for an agent with none
 * (`fill.ts`). Either decides the agent's profile (`resolve.ts`, `row.ts`),
 * and neither is refreshed from the facts.
 *
 * The schema, and why the table has no project column, is in
 * `player-one-db/agent-profiles-schema.ts`. Agent ids are validated at the
 * boundary that takes them (the creation tools); this module trusts its input,
 * and keys every read, write and delete by the id as a turn spells it
 * (`rowKey`), so a registration written in mixed case meets its own row.
 * A stored profile this image does not know reads as no row and is never
 * rewritten by a guess when it was chosen, so a row a later image wrote
 * survives a rollback to this one.
 */

import { getPlayerOneDb, runPlayerOneDbWrite } from "../../player-one-db/database.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { isAgentProfileId, type AgentProfileId } from "./table.js";
import { isWorkerKindId, type WorkerKindId } from "./worker-kinds.js";

export const AGENT_PROFILES_TABLE = "agent_profiles";

export type AgentProfileProvenance = "chosen" | "guessed";

/** An agent's profile and, for a worker, its kind. */
export type AgentProfileChoice = {
  profile: AgentProfileId;
  workerKind?: WorkerKindId;
};

export type AgentProfileEntry = AgentProfileChoice & { agentId: string };

export type AgentProfileRow = AgentProfileEntry & { provenance: AgentProfileProvenance };

/** A row as stored: its profile or kind may be one a later image added. */
export type StoredAgentProfileRow = {
  agentId: string;
  profile: string;
  workerKind: string | null;
  provenance: AgentProfileProvenance;
};

type Row = { agent_id: string; profile: string; worker_kind: string | null; provenance: string };

const COLUMNS = "agent_id, profile, worker_kind, provenance";

function stored(row: Row): StoredAgentProfileRow {
  return {
    agentId: row.agent_id,
    profile: row.profile,
    workerKind: row.worker_kind,
    provenance: row.provenance === "chosen" ? "chosen" : "guessed",
  };
}

/**
 * The key an agent's row is kept under: its id as session keys and turns carry
 * it, lower-cased. A hand-written registration may spell its id in mixed case,
 * and its row has to be the one its turns read. An empty id keys no row: the
 * normaliser would read it as the default agent's.
 */
export function agentProfileRowKey(agentId: string): string {
  return agentId.trim() ? normalizeAgentId(agentId) : "";
}

/** One agent's row, or undefined when it has none or names a profile this image does not know. */
export function readAgentProfileRow(agentId: string): AgentProfileRow | undefined {
  const row = getPlayerOneDb()
    .prepare(`SELECT ${COLUMNS} FROM ${AGENT_PROFILES_TABLE} WHERE agent_id = ?`)
    .get(agentProfileRowKey(agentId)) as Row | undefined;
  if (!row || !isAgentProfileId(row.profile)) {
    return undefined;
  }
  return {
    agentId: row.agent_id,
    profile: row.profile,
    ...(isWorkerKindId(row.worker_kind) ? { workerKind: row.worker_kind } : {}),
    provenance: stored(row).provenance,
  };
}

/** Every row as stored, for the boot's fill. */
export function listStoredAgentProfileRows(): StoredAgentProfileRow[] {
  const rows = getPlayerOneDb()
    .prepare(`SELECT ${COLUMNS} FROM ${AGENT_PROFILES_TABLE} ORDER BY agent_id`)
    .all() as Row[];
  return rows.map(stored);
}

/**
 * Record the profile somebody chose for an agent: at creation, or when its
 * profile is changed later. It replaces whatever row the agent had, guessed or
 * chosen, and from then on it decides what the agent carries.
 */
export async function recordChosenAgentProfile(entry: AgentProfileEntry): Promise<void> {
  const db = getPlayerOneDb();
  const now = new Date().toISOString();
  await runPlayerOneDbWrite(() => {
    db.prepare(
      `INSERT INTO ${AGENT_PROFILES_TABLE} (agent_id, profile, worker_kind, provenance, created_at, updated_at)
       VALUES (?, ?, ?, 'chosen', ?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET
         profile = excluded.profile,
         worker_kind = excluded.worker_kind,
         provenance = 'chosen',
         updated_at = excluded.updated_at`,
    ).run(agentProfileRowKey(entry.agentId), entry.profile, entry.workerKind ?? null, now, now);
  });
}

/**
 * The boot fill's one write: each guess is recorded when the agent has no row
 * and written over its guessed row when that says something else, and the
 * guessed rows of the agents in `gone` are removed. The fill passes only
 * agents whose row gives no profile (`fill.ts`); the settling of a built-in
 * agent passes its own (`agent-record/settle.ts`). A chosen row is never
 * touched, whatever is passed: both statements say so themselves. Returns how
 * many rows changed.
 */
export async function writeGuessedAgentProfiles(params: {
  guesses: readonly AgentProfileEntry[];
  gone?: readonly string[];
}): Promise<number> {
  const gone = params.gone ?? [];
  if (params.guesses.length === 0 && gone.length === 0) {
    return 0;
  }
  const db = getPlayerOneDb();
  const now = new Date().toISOString();
  return runPlayerOneDbWrite(() => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const upsert = db.prepare(
        `INSERT INTO ${AGENT_PROFILES_TABLE} (agent_id, profile, worker_kind, provenance, created_at, updated_at)
         VALUES (?, ?, ?, 'guessed', ?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET
           profile = excluded.profile,
           worker_kind = excluded.worker_kind,
           updated_at = excluded.updated_at
         WHERE ${AGENT_PROFILES_TABLE}.provenance = 'guessed'
           AND (${AGENT_PROFILES_TABLE}.profile IS NOT excluded.profile
             OR ${AGENT_PROFILES_TABLE}.worker_kind IS NOT excluded.worker_kind)`,
      );
      const forget = db.prepare(`DELETE FROM ${AGENT_PROFILES_TABLE} WHERE agent_id = ? AND provenance = 'guessed'`);
      let changed = 0;
      for (const guess of params.guesses) {
        changed += Number(
          upsert.run(agentProfileRowKey(guess.agentId), guess.profile, guess.workerKind ?? null, now, now).changes,
        );
      }
      for (const agentId of gone) {
        // As stored, not re-keyed: a row an earlier image kept under a
        // mixed-case id is removed under that id.
        changed += Number(forget.run(agentId).changes);
      }
      db.exec("COMMIT");
      return changed;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
}

/** A deleted agent's row goes with it, so a new agent of the same id starts with none. */
export function deleteAgentProfileRow(agentId: string): void {
  getPlayerOneDb().prepare(`DELETE FROM ${AGENT_PROFILES_TABLE} WHERE agent_id = ?`).run(agentProfileRowKey(agentId));
}

/**
 * Record what an agent is worked out to be, over whatever row it had.
 *
 * For an agent that has just been registered, whose id may still carry the row
 * chosen for an earlier agent (`agent-record/settle.ts`), and for one whose
 * tool override the operator cleared, which takes the choice back
 * (`tool-group-change.ts`). One statement, so no reader finds the agent
 * between two rows. A guessed row that already says the same is left alone.
 */
export async function recordGuessedAgentProfile(entry: AgentProfileEntry): Promise<void> {
  const db = getPlayerOneDb();
  const now = new Date().toISOString();
  await runPlayerOneDbWrite(() => {
    db.prepare(
      `INSERT INTO ${AGENT_PROFILES_TABLE} (agent_id, profile, worker_kind, provenance, created_at, updated_at)
       VALUES (?, ?, ?, 'guessed', ?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET
         profile = excluded.profile,
         worker_kind = excluded.worker_kind,
         provenance = 'guessed',
         updated_at = excluded.updated_at
       WHERE ${AGENT_PROFILES_TABLE}.provenance IS NOT 'guessed'
          OR ${AGENT_PROFILES_TABLE}.profile IS NOT excluded.profile
          OR ${AGENT_PROFILES_TABLE}.worker_kind IS NOT excluded.worker_kind`,
    ).run(agentProfileRowKey(entry.agentId), entry.profile, entry.workerKind ?? null, now, now);
  });
}
