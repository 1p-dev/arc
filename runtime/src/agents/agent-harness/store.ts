/**
 * The `agent_harness` table of 1p.db: every read and write of it.
 *
 * One row per harness agent: an ordinary registered agent whose chats run on
 * a coding harness (plan `harness-agents`, part 2). The row says which harness,
 * where it runs, on which account, how far it reaches, whether it is read-only,
 * its models and the MCP servers it is given. The schema, and why the block is
 * not in `agent.json`, is in `player-one-db/agent-harness-schema.ts`.
 *
 * Rows are keyed by the agent's id as `agentProfileRowKey` spells it, so a
 * registration written in mixed case meets its own row, as its profile row
 * does. A stored harness this image does not know reads as no row, and so does
 * a row whose closed columns hold something else: an agent is a harness agent
 * only when every fact the row gives is one this image can act on.
 *
 * Reads are synchronous primary-key or whole-table reads of a small table;
 * writes go through the database's one writer.
 */

import { isHarnessId, type HarnessId } from "../../canon/harnesses/index.js";
import { getPlayerOneDb, runPlayerOneDbWrite } from "../../player-one-db/database.js";
import { isRoutingProfileId } from "../routing/profile-id.js";
import { agentProfileRowKey } from "../agent-profiles/store.js";

export const AGENT_HARNESS_TABLE = "agent_harness";

/** Arc's own provider, or the harness's own login (plan decision 7). */
export const HARNESS_ACCOUNTS = ["arc", "own"] as const;
export type AgentHarnessAccount = (typeof HARNESS_ACCOUNTS)[number];

/** Its home and extra folders, or the whole computer with the sandbox off (plan decision 16). */
export const HARNESS_REACHES = ["folder", "computer"] as const;
export type AgentHarnessReach = (typeof HARNESS_REACHES)[number];

export type AgentHarnessRow = {
  agentId: string;
  harness: HarnessId;
  /** A machine's id in the machines list, or null for this instance. */
  machine: string | null;
  account: AgentHarnessAccount;
  reach: AgentHarnessReach;
  readOnly: boolean;
  /** The default model, or null for the harness's own default. */
  model: string | null;
  /** The models it may use, from Arc's catalog. */
  models: string[];
  /** The default reasoning effort, in its harness's own words, or null for its harness's own. */
  effort: string | null;
  /** Names of `mcp.servers` entries it is given; Arc's own MCP is always given. */
  mcpServers: string[];
  /**
   * The routing profile its sessions take their models and option at a limit from (`agents/routing/profiles.ts`), or
   * null for its harness's built-in one, the `harness:<name>` rule Admin › Harnesses edits.
   */
  routingProfile: string | null;
  /**
   * Who set the default model: the operator, whose choice stands as his yes for starts of the agent on it, or an agent,
   * whose yes was spent once, at setting. Written by the runtime from who made the change, never from input; null for no
   * default, or a row written before it was recorded, which counts as no operator's choice.
   */
  modelSetBy: HarnessModelSetter | null;
};

export const HARNESS_MODEL_SETTERS = ["operator", "agent"] as const;
export type HarnessModelSetter = (typeof HARNESS_MODEL_SETTERS)[number];

function modelSetter(value: string | null): HarnessModelSetter | null {
  return value !== null && (HARNESS_MODEL_SETTERS as readonly string[]).includes(value)
    ? (value as HarnessModelSetter)
    : null;
}

type Row = {
  agent_id: string;
  harness: string;
  machine: string | null;
  account: string;
  reach: string;
  read_only: number;
  model: string | null;
  models_json: string;
  mcp_servers_json: string;
  effort: string | null;
  model_set_by: string | null;
  routing_profile: string | null;
};

const COLUMNS =
  "agent_id, harness, machine, account, reach, read_only, model, models_json, mcp_servers_json, effort, model_set_by, routing_profile";

function isAccount(value: string): value is AgentHarnessAccount {
  return (HARNESS_ACCOUNTS as readonly string[]).includes(value);
}

function isReach(value: string): value is AgentHarnessReach {
  return (HARNESS_REACHES as readonly string[]).includes(value);
}

/** A stored list of names; anything that is not one reads as none. */
function names(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string" && !!item) : [];
  } catch {
    return [];
  }
}

function rowOf(row: Row | undefined): AgentHarnessRow | undefined {
  if (!row || !isHarnessId(row.harness) || !isAccount(row.account) || !isReach(row.reach)) {
    return undefined;
  }
  return {
    agentId: row.agent_id,
    harness: row.harness,
    machine: row.machine || null,
    account: row.account,
    reach: row.reach,
    readOnly: row.read_only === 1,
    model: row.model || null,
    models: names(row.models_json),
    mcpServers: names(row.mcp_servers_json),
    effort: row.effort || null,
    modelSetBy: row.model ? modelSetter(row.model_set_by) : null,
    // A name that is no profile id reads as none: the harness's built-in profile.
    routingProfile: isRoutingProfileId(row.routing_profile) ? row.routing_profile : null,
  };
}

/** An agent's harness, or undefined when it is no harness agent or its row names what this image does not know. */
export function getAgentHarness(agentId: string): AgentHarnessRow | undefined {
  const key = agentProfileRowKey(agentId);
  if (!key) {
    return undefined;
  }
  return rowOf(
    getPlayerOneDb().prepare(`SELECT ${COLUMNS} FROM ${AGENT_HARNESS_TABLE} WHERE agent_id = ?`).get(key) as
      | Row
      | undefined,
  );
}

/**
 * A harness agent whose row names a harness this image no longer runs (Pi, removed on 22 Nov 2026): the name it stored.
 * Read so the agent is refused with a notice that says so, never taken for an ordinary agent or a crash.
 */
export type UnavailableAgentHarness = { unavailable: string };

/** An agent's harness row, what it stored when its harness is no longer one this image runs, or undefined. */
export function getAgentHarnessOrUnavailable(agentId: string): AgentHarnessRow | UnavailableAgentHarness | undefined {
  const key = agentProfileRowKey(agentId);
  if (!key) {
    return undefined;
  }
  const row = getPlayerOneDb().prepare(`SELECT ${COLUMNS} FROM ${AGENT_HARNESS_TABLE} WHERE agent_id = ?`).get(key) as
    | Row
    | undefined;
  const read = rowOf(row);
  if (read) {
    return read;
  }
  return row && typeof row.harness === "string" && row.harness && !isHarnessId(row.harness)
    ? { unavailable: row.harness }
    : undefined;
}

/** Every harness agent's row this image can read, by agent id. */
export function listAgentHarnesses(): AgentHarnessRow[] {
  const rows = getPlayerOneDb()
    .prepare(`SELECT ${COLUMNS} FROM ${AGENT_HARNESS_TABLE} ORDER BY agent_id`)
    .all() as Row[];
  return rows.flatMap((row) => rowOf(row) ?? []);
}

/**
 * Record an agent's harness, over whatever row it had. One statement, so no
 * reader finds the agent between two rows; a repeat writes the same row.
 */
export async function setAgentHarness(row: AgentHarnessRow): Promise<void> {
  const key = agentProfileRowKey(row.agentId);
  if (!key) {
    throw new Error("an agent harness row needs the agent's id");
  }
  const db = getPlayerOneDb();
  const now = new Date().toISOString();
  await runPlayerOneDbWrite(() => {
    db.prepare(
      `INSERT INTO ${AGENT_HARNESS_TABLE} (${COLUMNS}, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET
         harness = excluded.harness,
         machine = excluded.machine,
         account = excluded.account,
         reach = excluded.reach,
         read_only = excluded.read_only,
         model = excluded.model,
         models_json = excluded.models_json,
         mcp_servers_json = excluded.mcp_servers_json,
         effort = excluded.effort,
         model_set_by = excluded.model_set_by,
         routing_profile = excluded.routing_profile,
         updated_at = excluded.updated_at`,
    ).run(
      key,
      row.harness,
      row.machine,
      row.account,
      row.reach,
      row.readOnly ? 1 : 0,
      row.model,
      JSON.stringify(row.models),
      JSON.stringify(row.mcpServers),
      row.effort,
      row.model ? row.modelSetBy : null,
      row.routingProfile,
      now,
      now,
    );
  });
}

/** A deleted agent's row goes with it, so a new agent of the same id is no harness agent until it is made one. */
export function removeAgentHarness(agentId: string): void {
  const key = agentProfileRowKey(agentId);
  if (!key) {
    return;
  }
  getPlayerOneDb().prepare(`DELETE FROM ${AGENT_HARNESS_TABLE} WHERE agent_id = ?`).run(key);
}

/**
 * A new harness agent's row before anyone changes it: this instance, Arc's own
 * account (decision 7), its home and extra folders (decision 16), writes
 * allowed (decision 18), the harness's own default model and effort, and no
 * MCP server beyond Arc's.
 */
export function defaultAgentHarnessRow(agentId: string, harness: HarnessId): AgentHarnessRow {
  return {
    agentId,
    harness,
    machine: null,
    account: "arc",
    reach: "folder",
    readOnly: false,
    model: null,
    models: [],
    mcpServers: [],
    effort: null,
    modelSetBy: null,
    routingProfile: null,
  };
}
