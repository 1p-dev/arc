/**
 * Changing a harness agent's settings (round brief, milestone 4): from its page
 * (`agent.harness.set`) and through the `harness_agent_update` tool, by the one
 * check here, so the two never disagree.
 *
 * WHAT CHANGES: the account, the reach, read-only, the default model and the
 * models it may use, and its MCP servers. The harness itself stays as it was
 * made: it is part of who the agent is, and its chats are accepted on its
 * row's harness (round contract 3), so to use another harness the operator
 * makes a new agent (the orchestrator, 21 Nov). The machine is the operator's:
 * this installation, or a computer paired through Sidekick.
 *
 * WHO MAY: the operator, as on creation; an agent through the gates a
 * creation has (`harnessCreatorRefusal`), and never to widen what the operator
 * set: no `computer` reach, no turning read-only off, no other machine, and
 * no MCP server that needs a secret, which is the operator's yes (decision 13). A field it does
 * not name keeps its value, whatever it is. The servers are checked and
 * written through the one registry's selection (`agents/harness-mcp-selection.ts`,
 * lane D), as every choice of them is.
 *
 * Settings apply to the agent's sessions from their next start; a session
 * running now keeps what it started with.
 */

import { harnessIdOf } from "../../canon/harnesses/index.js";
import { type ConfigMcpServers, normalizeConfiguredMcpServers } from "../../config/mcp-config.js";
import { selectHarnessAgentMcpServers } from "../harness-mcp-selection.js";
import {
  type HarnessCreationDeps,
  type HarnessCreationRefusal,
  type HarnessCreator,
  harnessCreatorRefusal,
  parseHarnessBlock,
} from "./creation.js";
import type { AgentHarnessRow } from "./store.js";

/** The fields a change may name. */
const PATCH_FIELDS = ["name", "machine", "account", "reach", "readOnly", "model", "models", "mcpServers"] as const;

const refuse = (error: string, message: string): HarnessCreationRefusal => ({ ok: false, error, message });

/**
 * Whether a server needs a secret to run: anything in its environment or
 * headers, a vault reference, or a signed connection. An agent adds only a
 * server that needs none (decision 13: "with Frank's yes for any that needs a
 * secret").
 */
export function mcpServerNeedsSecret(server: Readonly<Record<string, unknown>> | undefined): boolean {
  if (!server) {
    return true;
  }
  const filled = (value: unknown) => typeof value === "object" && value !== null && Object.keys(value).length > 0;
  return (
    filled(server.env) ||
    filled(server.headers) ||
    server.auth !== undefined ||
    JSON.stringify(server).includes("vault:")
  );
}

/** The settings after a change, or the refusal. Pure: who asks is already checked. */
export function planHarnessUpdate(
  current: AgentHarnessRow,
  patch: unknown,
  ctx: {
    editor: HarnessCreator;
    mcpServers: ConfigMcpServers;
    readOnlySupported?: Parameters<typeof parseHarnessBlock>[1]["readOnlySupported"];
    readMachine?: Parameters<typeof parseHarnessBlock>[1]["readMachine"];
  },
): { ok: true; row: AgentHarnessRow; changed: string[] } | HarnessCreationRefusal {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    return refuse("invalid_harness", "harness is an object naming the settings to change.");
  }
  const given = patch as Record<string, unknown>;
  const unknown = Object.keys(given).find((key) => !(PATCH_FIELDS as readonly string[]).includes(key));
  if (unknown !== undefined) {
    return refuse("invalid_harness", `harness takes ${PATCH_FIELDS.join(", ")}, not '${unknown.slice(0, 40)}'.`);
  }
  if (given.name !== undefined && harnessIdOf(typeof given.name === "string" ? given.name : "") !== current.harness) {
    return refuse(
      "harness_fixed",
      "A harness agent keeps the harness it was made on. To use another harness, make a new agent.",
    );
  }
  const { agentId, harness, ...settings } = current;
  const before = { harness, ...settings };
  const parsed = parseHarnessBlock(
    { name: harness, ...settings, ...given },
    {
      creator: ctx.editor,
      mcpServers: ctx.mcpServers,
      current: before,
      ...(ctx.readOnlySupported ? { readOnlySupported: ctx.readOnlySupported } : {}),
      ...(ctx.readMachine ? { readMachine: ctx.readMachine } : {}),
    },
  );
  if (!parsed.ok) {
    return parsed;
  }
  if (ctx.editor.kind === "agent") {
    const added = parsed.row.mcpServers.find(
      (name) => !before.mcpServers.includes(name) && mcpServerNeedsSecret(ctx.mcpServers[name]),
    );
    if (added !== undefined) {
      return refuse(
        "harness_mcp_server_operator",
        `The MCP server '${added}' needs a secret, so only the operator gives it to an agent, on the agent's page.`,
      );
    }
  }
  const row: AgentHarnessRow = { agentId, ...parsed.row };
  const changed = (Object.keys(parsed.row) as Array<keyof typeof parsed.row>).filter(
    (key) => JSON.stringify(parsed.row[key]) !== JSON.stringify(before[key]),
  );
  return { ok: true, row, changed };
}

/**
 * Whether a change takes something from the agent's open sessions: read-only turned on, computer reach dropped, its
 * machine changed, a server taken away. Such a change ends them, so they reopen with it (the orchestrator's ruling on
 * the security review of `arc/ha-int` 60122f12a3, M8); a session would otherwise keep running as it was until the
 * gateway restarts.
 */
export function harnessChangeTightens(before: AgentHarnessRow, after: AgentHarnessRow): boolean {
  return (
    (!before.readOnly && after.readOnly) ||
    (before.reach === "computer" && after.reach !== "computer") ||
    before.machine !== after.machine ||
    before.mcpServers.some((name) => !after.mcpServers.includes(name))
  );
}

export type HarnessUpdateDeps = HarnessCreationDeps & {
  getHarness: (agentId: string) => AgentHarnessRow | undefined;
  setHarness: (row: AgentHarnessRow) => Promise<void>;
  /** Tells the pages the roster changed. */
  announce: (agentId: string) => void;
  /** Ends the agent's open sessions, which reopen with the new settings at their next turn; answers how many. */
  endSessions: (agentId: string, reason: string) => Promise<number>;
};

export type HarnessUpdateResult =
  | { ok: true; agentId: string; harness: AgentHarnessRow; changed: string[] }
  | HarnessCreationRefusal;

/** Change a harness agent's settings, after the gates. A change that changes nothing writes nothing. */
export async function updateHarnessAgent(
  params: { agentId: string; patch: unknown; editor: HarnessCreator },
  deps: HarnessUpdateDeps,
): Promise<HarnessUpdateResult> {
  const forbidden = await harnessCreatorRefusal(params.editor, deps, { what: "change", done: "Nothing was changed." });
  if (forbidden) {
    return forbidden;
  }
  const current = deps.getHarness(params.agentId);
  if (!current) {
    return refuse("not_a_harness_agent", `${params.agentId} runs on no coding harness, so it has no harness settings.`);
  }
  const cfg = deps.config();
  const plan = planHarnessUpdate(current, params.patch, {
    editor: params.editor,
    mcpServers: normalizeConfiguredMcpServers(cfg.mcp?.servers),
    readMachine: deps.readMachine,
  });
  if (!plan.ok) {
    return plan;
  }
  if (plan.changed.length === 0) {
    return { ok: true, agentId: current.agentId, harness: plan.row, changed: [] };
  }
  // The servers through the registry's selection (lane D), which checks them
  // again and writes them; a refusal there leaves the row as it was. Then the
  // rest, over the same servers.
  if (plan.changed.includes("mcpServers")) {
    const selected = await selectHarnessAgentMcpServers(
      { agentId: current.agentId, names: plan.row.mcpServers, cfg },
      { getHarness: deps.getHarness, setHarness: deps.setHarness },
    );
    if (!selected.ok) {
      return refuse("refused_mcp_server", selected.error);
    }
  }
  if (plan.changed.some((key) => key !== "mcpServers")) {
    await deps.setHarness(plan.row);
  }
  deps.announce(current.agentId);
  if (harnessChangeTightens(current, plan.row)) {
    await deps.endSessions(current.agentId, "settings-tightened").catch(() => 0);
  }
  return { ok: true, agentId: current.agentId, harness: plan.row, changed: plan.changed };
}
