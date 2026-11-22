/**
 * Changing a harness agent's settings (round brief, milestone 4): from its page
 * (`agent.harness.set`) and through the `harness_agent_update` tool, by the one
 * check here, so the two never disagree.
 *
 * WHAT CHANGES: the account, the reach, read-only, the default model, the
 * models it may use and its default effort, and its MCP servers. The harness
 * itself stays as it was made: it is part of who the agent is, and its chats
 * are accepted on its row's harness (round contract 3), so to use another
 * harness the operator makes a new agent (the orchestrator, 21 Nov). The
 * machine is the operator's: this installation, or a computer paired through
 * Sidekick.
 *
 * WHO MAY: the operator, as on creation; an agent through the gates a
 * creation has, and never to widen what the operator set: no `computer`
 * reach, no turning read-only off, no other machine, and no MCP server that
 * needs a secret, which is the operator's yes (decision 13). Both are the
 * harness rules' (`agents/harness-permissions/`: `harnessCreatorRefusal`,
 * `harnessSettingRefusal`). A field it does not name keeps its value,
 * whatever it is. The servers are checked and
 * written through the one registry's selection (`agents/harness-mcp-selection.ts`,
 * lane D), as every choice of them is.
 *
 * Settings apply to the agent's sessions from their next start; a session
 * running now keeps what it started with.
 */

import { harnessDefinitionOf, harnessIdOf } from "../../canon/harnesses/index.js";
import { type ConfigMcpServers, normalizeConfiguredMcpServers } from "../../config/mcp-config.js";
import { selectHarnessAgentMcpServers } from "../harness-mcp-selection.js";
import {
  harnessChangeTightens,
  harnessCreatorRefusal,
  harnessSettingRefusal,
  mcpServerNeedsSecret,
} from "../harness-permissions/index.js";
import {
  type HarnessCreationDeps,
  type HarnessCreationRefusal,
  type HarnessCreator,
  parseHarnessBlock,
} from "./creation.js";
import { harnessDefaultModelPinRefusal, spendHarnessDefaultModelPin } from "./default-model-gate.js";
import { type HarnessOfferedModels, offeredModelRefusal } from "./offered-models.js";
import type { AgentHarnessRow } from "./store.js";

/** The fields a change may name. */
const PATCH_FIELDS = [
  "name",
  "machine",
  "account",
  "reach",
  "readOnly",
  "model",
  "models",
  "effort",
  "mcpServers",
] as const;

const refuse = (error: string, message: string): HarnessCreationRefusal => ({ ok: false, error, message });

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
  // Who set the default is the runtime's to write, from who makes the change, so it is never part of the block.
  const { agentId, harness, modelSetBy: _setBy, ...settings } = current;
  const { agentId: _id, ...before } = current;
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
  for (const name of parsed.row.mcpServers.filter((server) => !before.mcpServers.includes(server))) {
    const refused = harnessSettingRefusal(ctx.editor, {
      field: "mcpServer",
      name,
      operatorOnly: mcpServerNeedsSecret(ctx.mcpServers[name]),
    });
    if (refused) {
      return refused;
    }
  }
  const row: AgentHarnessRow = { agentId, ...parsed.row };
  const changed = (Object.keys(parsed.row) as Array<keyof typeof parsed.row>).filter(
    (key) => key !== "modelSetBy" && JSON.stringify(parsed.row[key]) !== JSON.stringify(before[key]),
  );
  return { ok: true, row, changed };
}

export type HarnessUpdateDeps = HarnessCreationDeps & {
  getHarness: (agentId: string) => AgentHarnessRow | undefined;
  setHarness: (row: AgentHarnessRow) => Promise<void>;
  /** Tells the pages the roster changed. */
  announce: (agentId: string) => void;
  /** Ends the agent's open sessions, which reopen with the new settings at their next turn; answers how many. */
  endSessions: (agentId: string, reason: string) => Promise<number>;
  /**
   * The models each account offers the agent as its row would be after the change (`offered-models.ts`). Absent:
   * no model is checked, as where nothing can say what is offered.
   */
  offeredModels?: (row: AgentHarnessRow) => Promise<HarnessOfferedModels | undefined>;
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
  const notOffered = await notOfferedRefusal(current, plan.row, deps);
  if (notOffered) {
    return notOffered;
  }
  // An agent's new default model meets the operator's rules, asked now; its one yes is spent after the last refusal.
  const pin = {
    editor: params.editor,
    model: plan.row.model,
    before: current.model,
    gate: deps.pinGate,
    done: "changed",
  } as const;
  const pinRefusal = harnessDefaultModelPinRefusal(pin);
  if (pinRefusal) {
    return pinRefusal;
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
  // Nothing after here refuses the change (review of lane I's fixes, note 1): a refused one never spends the yes. A
  // grant spent in between by another choice still refuses the model, with the servers already chosen above.
  const spent = spendHarnessDefaultModelPin(pin);
  if (spent) {
    return spent;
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

/**
 * A default or allowed model the account does not offer, refused with what is offered. Only a model the change adds
 * or sets is checked, so a row that already holds a model the account no longer serves can still change its other
 * settings. The refusal is how an agent learns the list.
 */
async function notOfferedRefusal(
  before: AgentHarnessRow,
  after: AgentHarnessRow,
  deps: HarnessUpdateDeps,
): Promise<HarnessCreationRefusal | undefined> {
  const changed = [
    ...(after.model !== null && after.model !== before.model ? [after.model] : []),
    ...after.models.filter((model) => !before.models.includes(model)),
  ];
  if (changed.length === 0 || !deps.offeredModels) {
    return undefined;
  }
  const offered = await deps.offeredModels(after).catch(() => undefined);
  const message = offered
    ? offeredModelRefusal({
        account: after.account,
        offered,
        changed: [...new Set(changed)],
        harnessName: harnessDefinitionOf(after.harness)?.displayName ?? after.harness,
      })
    : undefined;
  return message ? refuse("harness_model_not_offered", `${message} Nothing was changed.`) : undefined;
}
