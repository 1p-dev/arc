/**
 * Changing a harness agent's settings (round brief, milestone 4): from its page
 * (`agent.harness.set`) and through the `harness_agent_update` tool, by the one
 * check here, so the two never disagree.
 *
 * WHAT CHANGES: its routing profile, what it may change (`mayChange`: nothing, its
 * folder or anything, `scope.ts`; or the old spelling, `reach` and
 * `readOnly`), the default model, the models it may use and its default
 * effort, and its MCP servers. The harness itself stays as it was made: it is
 * part of who the agent is, and its chats are accepted on its row's harness
 * (round contract 3), so to use another harness the operator makes a new agent
 * (the orchestrator, 21 Nov). The machine is the operator's: this
 * installation, or a computer paired through Sidekick.
 *
 * WHO MAY: the operator, as on creation; an agent through the gates a
 * creation has, and never to widen what the operator set: no turning
 * read-only off, no other machine, and no MCP server that needs a secret,
 * which is the operator's yes (decision 13). An agent may widen an agent's
 * folder to anything on this installation, where the container is the limit;
 * on a paired computer that widening raises a card for the operator
 * (`harness-reach`), writes nothing and ends nothing meanwhile, and is applied
 * on their yes by `reach-request.ts`. All of it is the harness rules'
 * (`agents/harness-permissions/`: `harnessCreatorRefusal`,
 * `harnessSettingRefusal`, `harnessScopeVerdict`). A field it does not name
 * keeps its value, whatever it is. The servers are checked and written through
 * the one registry's selection (`agents/harness-mcp-selection.ts`, lane D), as
 * every choice of them is.
 *
 * Settings apply to the agent's sessions from their next start; a session
 * running now keeps what it started with.
 */

import { harnessDefinitionOf, harnessIdOf } from "../../canon/harnesses/index.js";
import type { HarnessReachRequestChange } from "../../canon/permission-requests-harness-reach.js";
import { type ConfigMcpServers, normalizeConfiguredMcpServers } from "../../config/mcp-config.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { selectHarnessAgentMcpServers } from "../harness-mcp-selection.js";
import {
  harnessChangeTightens,
  harnessCreatorRefusal,
  harnessSettingRefusal,
  mcpServerNeedsSecret,
} from "../harness-permissions/index.js";
import type { askForAccess } from "../tools/permission-request-tool.js";
import type { OperatorDeviceTurn } from "../tools/policy/operator-devices.js";
import {
  type HarnessCreationDeps,
  type HarnessCreationRefusal,
  type HarnessCreator,
  parseHarnessBlock,
} from "./creation.js";
import { harnessDefaultModelPinRefusal, spendHarnessDefaultModelPin } from "./default-model-gate.js";
import { type HarnessOfferedModels, offeredModelRefusal } from "./offered-models.js";
import { routingProfileChoice } from "./profile-gate.js";
import type { AgentHarnessRow } from "./store.js";

/** The fields a change may name. */
const PATCH_FIELDS = [
  "name",
  "machine",
  "mayChange",
  "reach",
  "readOnly",
  "model",
  "models",
  "effort",
  "mcpServers",
  "routingProfile",
] as const;

/** The row's fields what the agent may change is stored in (`scope.ts`). */
const SCOPE_COLUMNS: ReadonlySet<string> = new Set(["reach", "readOnly"]);

const refuse = (error: string, message: string): HarnessCreationRefusal => ({ ok: false, error, message });

/**
 * The settings after a change, or the refusal. Pure: who asks is already checked. With `ask`, the change widens what
 * the agent may change on a paired computer and waits for the operator's yes: `row` is the row as it is, and nothing
 * is written.
 */
export function planHarnessUpdate(
  current: AgentHarnessRow,
  patch: unknown,
  ctx: {
    editor: HarnessCreator;
    mcpServers: ConfigMcpServers;
    readOnlySupported?: Parameters<typeof parseHarnessBlock>[1]["readOnlySupported"];
    readMachine?: Parameters<typeof parseHarnessBlock>[1]["readMachine"];
    routingProfileExists?: (id: string) => boolean;
  },
): { ok: true; row: AgentHarnessRow; changed: string[]; ask?: HarnessReachRequestChange } | HarnessCreationRefusal {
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
  // Who set the default is the runtime's to write, from who makes the change, so it is never part of the block. What it
  // may change is read from `current` unless the change names it (`scope.ts`), so its columns stay out of it too.
  const { agentId, harness, modelSetBy: _setBy, reach: _reach, readOnly: _readOnly, ...settings } = current;
  const { agentId: _id, ...before } = current;
  const parsed = parseHarnessBlock(
    { name: harness, ...settings, ...given },
    {
      creator: ctx.editor,
      mcpServers: ctx.mcpServers,
      current: before,
      ...(ctx.readOnlySupported ? { readOnlySupported: ctx.readOnlySupported } : {}),
      ...(ctx.readMachine ? { readMachine: ctx.readMachine } : {}),
      ...(ctx.routingProfileExists ? { routingProfileExists: ctx.routingProfileExists } : {}),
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
  if (parsed.scopeVerdict === "ask") {
    // The card carries one change alone, so the operator's yes is to exactly what it says.
    if (changed.some((key) => !SCOPE_COLUMNS.has(key))) {
      return refuse(
        "harness_reach_alone",
        `Letting ${agentId} change anything on ${current.machine ?? "its computer"} waits for the operator's yes on a card, which asks for that alone. Ask for mayChange alone, then make the other changes. Nothing was changed.`,
      );
    }
    return {
      ok: true,
      row: current,
      changed: [],
      ask: { kind: "harness-reach", from: "folder", to: "anything", machine: current.machine ?? "" },
    };
  }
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
  /** Puts a widening that waits for the operator to them on a card in the asking chat. */
  askForAccess: typeof askForAccess;
};

/** A change that waits for the operator's yes on a card: nothing was written. */
export type HarnessUpdateAsked = {
  ok: true;
  asked: { requestId: string; question: string; alreadyAsked: boolean; message: string };
  agentId: string;
  harness: AgentHarnessRow;
  changed: [];
};

export type HarnessUpdateResult =
  | { ok: true; agentId: string; harness: AgentHarnessRow; changed: string[]; asked?: undefined }
  | HarnessUpdateAsked
  | HarnessCreationRefusal;

/** Change a harness agent's settings, after the gates. A change that changes nothing writes nothing. */
export async function updateHarnessAgent(
  params: {
    agentId: string;
    patch: unknown;
    editor: HarnessCreator;
    /** Why, one sentence the operator reads on the card a widening raises. */
    reason?: string;
    /** Read against the row as the change finds it: a sentence refuses it, and nothing is written (`reach-request.ts`). */
    stale?: (row: AgentHarnessRow) => string | null;
    /** The asking turn, for whether it is the operator's own chat; read from the editor's session and run without it. */
    operatorDeviceTurn?: OperatorDeviceTurn;
  },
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
  const stale = params.stale?.(current);
  if (stale) {
    return refuse("stale_request", stale);
  }
  const cfg = deps.config();
  const plan = planHarnessUpdate(current, params.patch, {
    editor: params.editor,
    mcpServers: normalizeConfiguredMcpServers(cfg.mcp?.servers),
    readMachine: deps.readMachine,
    ...(deps.routingProfileExists ? { routingProfileExists: deps.routingProfileExists } : {}),
  });
  if (!plan.ok) {
    return plan;
  }
  if (plan.ask) {
    return await askOperator(current, plan.ask, params, deps);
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
  // A routing profile an agent chooses meets the same rules, for its models (`profile-gate.ts`).
  const profileChoice = await routingProfileChoice({
    editor: params.editor,
    harness: current.harness,
    before: current.routingProfile,
    after: plan.row.routingProfile,
    done: "changed",
    deps,
  });
  if ("refusal" in profileChoice) {
    return profileChoice.refusal;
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
  const spent = spendHarnessDefaultModelPin(pin) ?? profileChoice.spend?.();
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

/** The card for a widening that waits for the operator; nothing is written, announced or ended. */
async function askOperator(
  current: AgentHarnessRow,
  change: HarnessReachRequestChange,
  params: { editor: HarnessCreator; reason?: string; operatorDeviceTurn?: OperatorDeviceTurn },
  deps: HarnessUpdateDeps,
): Promise<HarnessUpdateResult> {
  const sessionKey = params.editor.kind === "agent" ? (params.editor.sessionKey?.trim() ?? "") : "";
  const reason = params.reason?.trim() ?? "";
  if (!sessionKey) {
    return refuse("harness_reach_operator", "Only the operator lets a harness agent change anything there.");
  }
  if (!reason) {
    return refuse(
      "harness_reach_reason",
      `Letting ${current.agentId} change anything on ${change.machine} waits for the operator's yes on a card: give a reason, one sentence they read on it. Nothing was changed.`,
    );
  }
  const requesterId = resolveAgentIdFromSessionKey(sessionKey);
  const runId = params.editor.kind === "agent" ? params.editor.runId : undefined;
  // Only the operator's own chats ask (`policy/operator-devices.ts`), so a contact cannot have an agent ask for this.
  const asked = await deps.askForAccess({
    requesterId,
    targetId: current.agentId,
    change,
    reason,
    sessionKey,
    operatorDeviceTurn: params.operatorDeviceTurn ?? { sessionKey, agentId: requesterId, ...(runId ? { runId } : {}) },
  });
  if (!asked.ok) {
    return refuse(asked.denial ? "operator_only" : "ask_refused", asked.message);
  }
  return {
    ok: true,
    asked: {
      requestId: asked.requestId,
      question: asked.question,
      alreadyAsked: asked.alreadyAsked,
      message: asked.message,
    },
    agentId: current.agentId,
    harness: current,
    changed: [],
  };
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
        offered,
        changed: [...new Set(changed)],
        harnessName: harnessDefinitionOf(after.harness)?.displayName ?? after.harness,
      })
    : undefined;
  return message ? refuse("harness_model_not_offered", `${message} Nothing was changed.`) : undefined;
}
