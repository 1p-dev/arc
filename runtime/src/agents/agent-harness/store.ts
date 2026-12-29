/**
 * The `agent_harness` table of 1p.db: every read and write of it.
 *
 * One row per harness agent: an ordinary registered agent whose chats run on
 * a coding harness (plan `harness-agents`, part 2). The row says which harness,
 * where it runs, how far it reaches, whether it is read-only, its routing
 * profile, its models and the MCP servers it is given. Every harness runs
 * through Arc's endpoint (Frank, 22 Nov 2026: "we can get rid of harnesses using
 * their own keys method"), so the stored `account` is no longer read: a row an
 * older build wrote as `own` reads as every row does, on Arc's accounts with its
 * harness's own routing profile, and every write stores `arc`, which an older
 * image reads the same way. The schema, and why the block is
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
import { isMachineSignInHome } from "../../canon/machine-sign-in.js";
import { getPlayerOneDb, runPlayerOneDbWrite } from "../../player-one-db/database.js";
import { agentProfileRowKey } from "../agent-profiles/store.js";
import { isRoutingProfileId } from "../routing/profile-id.js";
import { notifyAgentHarnessSeatChanged } from "./seat-events.js";

export const AGENT_HARNESS_TABLE = "agent_harness";

/** What every write stores in the closed `account` column, which an older image still reads (plan decision 7). */
const STORED_ACCOUNT = "arc";
/** What an older build may have stored there: read as any row, whichever it holds. */
const STORED_ACCOUNTS: ReadonlySet<string> = new Set(["arc", "own"]);

/** Its home and extra folders, or the whole computer with the sandbox off (plan decision 16). */
export const HARNESS_REACHES = ["folder", "computer"] as const;
export type AgentHarnessReach = (typeof HARNESS_REACHES)[number];

/** What happens when all seats on the configured machine seat resource are held. */
export const HARNESS_SEAT_ON_FULL = ["queue", "refuse"] as const;
export type HarnessSeatOnFull = (typeof HARNESS_SEAT_ON_FULL)[number];

/** Shared machine-seat lock configuration held by each live process of this harness agent. */
export type AgentHarnessSeat = {
  /** Shared lock resource name, normalised as `readLockResource` does (e.g. `machine:my-pc-agy`). */
  resource: string;
  /** Maximum concurrent seats on `resource` (1..1000). */
  seats: number;
  /** Queue in FIFO order (default) or refuse starts immediately when full. */
  onFull: HarnessSeatOnFull;
  /** Optional queue wait cap in minutes (when `onFull === "queue"`). */
  waitMinutes?: number;
};

export type AgentHarnessRow = {
  agentId: string;
  harness: HarnessId;
  /** A machine's id in the machines list, or null for this instance. */
  machine: string | null;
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
   * Who attached `routingProfile`: `"operator"` or `"agent"`, written by the runtime from who made the change, never
   * from input; absent/null when unset or written before it was recorded.
   */
  routingProfileSetBy?: HarnessModelSetter | null;
  /**
   * Who set the default model: the operator, whose choice stands as his yes for starts of the agent on it, or an agent,
   * whose yes was spent once, at setting. Written by the runtime from who made the change, never from input; null for no
   * default, or a row written before it was recorded, which counts as no operator's choice.
   */
  modelSetBy: HarnessModelSetter | null;
  /** Shared machine-seat lock held by each live session process of this agent, or null when unset. */
  seat?: AgentHarnessSeat | null;
  /**
   * For a harness on the person's own sign-in on a paired computer: one folder name under the home of the account
   * Sidekick runs as there, the CLI's home for this agent, so its sign-in is its own. Null or absent is the
   * account's own home, shared by every agent there that has none.
   */
  signInHome?: string | null;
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
  routing_profile_set_by: string | null;
  seat_json: string | null;
  sign_in_home: string | null;
};

const COLUMNS =
  "agent_id, harness, machine, account, reach, read_only, model, models_json, mcp_servers_json, effort, model_set_by, routing_profile, routing_profile_set_by, seat_json, sign_in_home";

function isAccount(value: string): boolean {
  return STORED_ACCOUNTS.has(value);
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

/** A stored machine-seat block; anything malformed reads as none so a bad row never blocks boot or reads. */
function seatOf(json: string | null): AgentHarnessSeat | null {
  if (!json) {
    return null;
  }
  try {
    const parsed = JSON.parse(json) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const resource = typeof parsed.resource === "string" ? parsed.resource.trim().toLowerCase() : "";
    const seats = parsed.seats;
    const onFull = parsed.onFull;
    const waitMinutes = parsed.waitMinutes;
    if (
      !resource ||
      typeof seats !== "number" ||
      !Number.isInteger(seats) ||
      seats < 1 ||
      seats > 1_000 ||
      (onFull !== "queue" && onFull !== "refuse")
    ) {
      return null;
    }
    const validWait =
      typeof waitMinutes === "number" && Number.isFinite(waitMinutes) && waitMinutes > 0 && waitMinutes <= 24 * 60
        ? waitMinutes
        : undefined;
    return {
      resource,
      seats,
      onFull,
      ...(validWait !== undefined ? { waitMinutes: validWait } : {}),
    };
  } catch {
    return null;
  }
}

function rowOf(row: Row | undefined): AgentHarnessRow | undefined {
  if (!row || !isHarnessId(row.harness) || !isAccount(row.account) || !isReach(row.reach)) {
    return undefined;
  }
  const routingProfile = isRoutingProfileId(row.routing_profile) ? row.routing_profile : null;
  const routingProfileSetBy = routingProfile ? modelSetter(row.routing_profile_set_by) : null;
  return {
    agentId: row.agent_id,
    harness: row.harness,
    machine: row.machine || null,
    reach: row.reach,
    readOnly: row.read_only === 1,
    model: row.model || null,
    models: names(row.models_json),
    mcpServers: names(row.mcp_servers_json),
    effort: row.effort || null,
    modelSetBy: row.model ? modelSetter(row.model_set_by) : null,
    // A name that is no profile id reads as none: the harness's built-in profile.
    routingProfile,
    ...(routingProfileSetBy ? { routingProfileSetBy } : {}),
    seat: seatOf(row.seat_json),
    // A stored name that is no folder name reads as none: the account's own home, never a path of its spelling.
    signInHome: isMachineSignInHome(row.sign_in_home) ? row.sign_in_home : null,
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
  return row && typeof row.harness === "string" && row.harness ? { unavailable: row.harness } : undefined;
}

/** Every harness agent's row this image can read, by agent id. */
export function listAgentHarnesses(): AgentHarnessRow[] {
  const rows = getPlayerOneDb()
    .prepare(`SELECT ${COLUMNS} FROM ${AGENT_HARNESS_TABLE} ORDER BY agent_id`)
    .all() as Row[];
  return rows.flatMap((row) => rowOf(row) ?? []);
}

/** Every harness agent row naming a harness this image no longer runs, by agent id. */
export function listUnavailableAgentHarnesses(): Array<{ agentId: string; harness: string }> {
  const rows = getPlayerOneDb()
    .prepare(`SELECT ${COLUMNS} FROM ${AGENT_HARNESS_TABLE} ORDER BY agent_id`)
    .all() as Row[];
  return rows.flatMap((row) =>
    !rowOf(row) && typeof row.harness === "string" && row.harness && !isHarnessId(row.harness)
      ? [{ agentId: row.agent_id, harness: row.harness }]
      : [],
  );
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
  const previousSeat = getAgentHarness(key)?.seat ?? null;
  const serializedSeat = row.seat ? JSON.stringify(row.seat) : null;
  const nextSeat = seatOf(serializedSeat);
  const db = getPlayerOneDb();
  const now = new Date().toISOString();
  await runPlayerOneDbWrite(() => {
    db.prepare(
      `INSERT INTO ${AGENT_HARNESS_TABLE} (${COLUMNS}, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
         routing_profile_set_by = excluded.routing_profile_set_by,
         seat_json = excluded.seat_json,
         sign_in_home = excluded.sign_in_home,
         updated_at = excluded.updated_at`,
    ).run(
      key,
      row.harness,
      row.machine,
      STORED_ACCOUNT,
      row.reach,
      row.readOnly ? 1 : 0,
      row.model,
      JSON.stringify(row.models),
      JSON.stringify(row.mcpServers),
      row.effort,
      row.model ? row.modelSetBy : null,
      row.routingProfile,
      row.routingProfile ? (row.routingProfileSetBy ?? null) : null,
      serializedSeat,
      isMachineSignInHome(row.signInHome) ? row.signInHome : null,
      now,
      now,
    );
  });
  if (previousSeat?.resource !== nextSeat?.resource || previousSeat?.seats !== nextSeat?.seats) {
    await notifyAgentHarnessSeatChanged({ agentId: key, previousSeat, nextSeat });
  }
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
 * Rewrite saved model refs (`model` and `models`) across all `agent_harness` rows through
 * `setAgentHarness`, keeping `store.ts` as the single writer of `agent_harness`.
 */
export async function rewriteAgentHarnessModels(params: {
  rewriteModel: (model: string) => string | undefined;
  rewriteModels: (models: readonly string[]) => string[] | undefined;
}): Promise<number> {
  const rows = listAgentHarnesses();
  let updated = 0;
  for (const row of rows) {
    let changed = false;
    let nextModel = row.model;
    if (typeof row.model === "string" && row.model.trim()) {
      const moved = params.rewriteModel(row.model);
      if (moved && moved !== row.model) {
        nextModel = moved;
        changed = true;
      }
    }
    const movedModels = row.models.length > 0 ? params.rewriteModels(row.models) : undefined;
    const nextModels = movedModels ?? row.models;
    if (movedModels) {
      changed = true;
    }
    if (!changed) {
      continue;
    }
    await setAgentHarness({ ...row, model: nextModel, models: nextModels });
    updated += 1;
  }
  return updated;
}

/**
 * A new harness agent's row before anyone changes it: this instance, its
 * harness's own routing profile, its home and extra folders (decision 16), writes
 * allowed (decision 18), the harness's own default model and effort, and no
 * MCP server beyond Arc's.
 */
export function defaultAgentHarnessRow(agentId: string, harness: HarnessId): AgentHarnessRow {
  return {
    agentId,
    harness,
    machine: null,
    reach: "folder",
    readOnly: false,
    model: null,
    models: [],
    mcpServers: [],
    effort: null,
    modelSetBy: null,
    routingProfile: null,
    seat: null,
    signInHome: null,
  };
}
