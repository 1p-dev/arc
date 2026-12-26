/**
 * The agent page's harness settings (round brief, milestone 4):
 * `agent.harness.get`, what the page shows and may offer, and
 * `agent.harness.set`, a change the operator makes there, through the one
 * check the agent tool uses too (`update.ts`). Both are the operator's own
 * calls: the page is the operator's, so a change here never waits for a card.
 * `agent.harness.models` is a harness chat's: the models its composer's picker
 * offers and the one its session runs (`../harness-chat-model/chat-models.ts`).
 *
 * `agent.harness.set` takes `{ agentId, harness }`, where `harness` names the
 * settings to change: `mayChange` (nothing, folder or anything),
 * `machine`, `model`, `models`, `effort`, `mcpServers`, `routingProfile`, `signInHome` (a harness on its own
 * sign-in: one folder under the computer account's home its CLI runs in, or null for that home), and still the older `reach` and
 * `readOnly`, which must agree with `mayChange` when both are given. It
 * answers `{ agentId, harness, changed }` (plus `scopeNarrowed` when moving to
 * another paired computer without naming a scope narrowed `anything` to
 * `folder`), `harness` as the roster gives it (`mayChange` beside `reach` and
 * `readOnly`), or `{ error, message }`.
 */

import { readAcpSessionEntry } from "../../acp/runtime/session-meta.js";
import { HARNESS_IDS } from "../../canon/harnesses/index.js";
import { loadConfig } from "../../config/config.js";
import { normalizeConfiguredMcpServers } from "../../config/mcp-config.js";
import {
  isInternalLoopbackToolCaller,
  isOwnerOperatorCaller,
} from "../../gateway/server-methods/agent-config-writer.js";
import type { GatewayClient } from "../../gateway/server-methods/types.js";
import { listMachines } from "../../machines/store.js";
import { harnessChatModels } from "../harness-chat-model/chat-models.js";
import { mcpServerNeedsSecret } from "../harness-permissions/index.js";
import { readRoutingProfiles } from "../routing/profiles.js";
import { CREATABLE_HARNESSES } from "./creatable.js";
import { harnessHasReadOnly } from "./creation.js";
import { rosterHarnessOf } from "./execution-kind.js";
import { type HarnessOfferedModels, harnessOfferedModels } from "./offered-models.js";
import { listOrdinaryComputerConsents, revokeOrdinaryComputerConsent } from "./ordinary-computer-consent-ops.js";
import { HARNESS_CHANGE_SCOPES, type HarnessChangeScope } from "./scope.js";
import { unavailableHarnessNotice } from "./start-target.js";
import { getAgentHarnessOrUnavailable } from "./store.js";
import { defaultHarnessUpdateDeps } from "./update-deps.js";
import { updateHarnessAgent } from "./update.js";

type Respond = (ok: boolean, payload?: unknown) => void;
type Host = {
  registerGatewayMethod: (
    name: string,
    handler: (call: { params?: unknown; client?: GatewayClient | null; respond: Respond }) => Promise<void> | void,
  ) => void;
};

function readAgentId(params: unknown): string {
  const agentId = (params as { agentId?: unknown } | undefined)?.agentId;
  return typeof agentId === "string" ? agentId.trim() : "";
}

function readSessionKey(params: unknown): string {
  const sessionKey = (params as { sessionKey?: unknown } | undefined)?.sessionKey;
  return typeof sessionKey === "string" ? sessionKey.trim() : "";
}

/**
 * What the page may offer for a harness agent's settings: `mayChange` the
 * three choices of what it may change, narrowest first (`nothing` only where
 * `readOnly` says the harness has a read-only setting), `operatorOnly` marks
 * a server an agent may not give, and `machines` are the computers paired
 * through Sidekick it may run on. The models Arc offers an agent
 * (`models`) are read for one agent, by `agent.harness.get`.
 */
export type HarnessSettingChoices = {
  harnesses: string[];
  mayChange: HarnessChangeScope[];
  readOnly: Record<string, boolean>;
  mcpServers: Array<{ name: string; operatorOnly: boolean }>;
  machines: string[];
  /**
   * The routing profiles an agent may be pointed at (`agents/routing/profiles.ts`): every one, a built-in one with the
   * harness whose rule it is, and its models in order. Empty when the routing table cannot be read.
   */
  routingProfiles: Array<{ id: string; label: string; models: string[]; harness?: string }>;
};

export function harnessSettingChoices(): HarnessSettingChoices {
  const servers = normalizeConfiguredMcpServers(loadConfig().mcp?.servers);
  return {
    harnesses: [...CREATABLE_HARNESSES],
    mayChange: [...HARNESS_CHANGE_SCOPES],
    readOnly: Object.fromEntries(HARNESS_IDS.map((id) => [id, harnessHasReadOnly(id)])),
    mcpServers: Object.entries(servers)
      .map(([name, server]) => ({ name, operatorOnly: mcpServerNeedsSecret(server) }))
      .toSorted((a, b) => a.name.localeCompare(b.name)),
    machines: listMachines()
      .filter((machine) => machine.kind === "sidekick")
      .map((machine) => machine.name),
    routingProfiles: readProfileChoices(),
  };
}

function readProfileChoices(): HarnessSettingChoices["routingProfiles"] {
  try {
    return readRoutingProfiles({ cfg: loadConfig() }).map((profile) => ({
      id: profile.id,
      label: profile.label,
      models: profile.models,
      ...(profile.harness ? { harness: profile.harness } : {}),
    }));
  } catch {
    return [];
  }
}

export function registerHarnessAgentRpcs(api: Host): void {
  // A harness agent's settings, and what its page may offer.
  api.registerGatewayMethod("agent.harness.get", async ({ params, client, respond }) => {
    if (!isOwnerOperatorCaller(client) && !isInternalLoopbackToolCaller(client)) {
      respond(false, {
        error: "operator_only",
        message: "Only the operator can read a harness agent's settings.",
      });
      return;
    }
    const agentId = readAgentId(params);
    const row = agentId ? getAgentHarnessOrUnavailable(agentId) : undefined;
    if (row && "unavailable" in row) {
      respond(false, {
        error: "harness_unavailable",
        message: unavailableHarnessNotice(agentId, row.unavailable),
      });
      return;
    }
    if (!row) {
      respond(false, {
        error: "not_a_harness_agent",
        message: `${agentId || "That agent"} runs on no coding harness.`,
      });
      return;
    }
    const models: HarnessOfferedModels = await harnessOfferedModels({ cfg: loadConfig(), row });
    respond(true, {
      agentId: row.agentId,
      harness: rosterHarnessOf(row),
      choices: { ...harnessSettingChoices(), models },
    });
  });

  // A harness chat's models, new or open: what its picker offers and what its session runs.
  api.registerGatewayMethod("agent.harness.models", async ({ params, client, respond }) => {
    if (!isOwnerOperatorCaller(client) && !isInternalLoopbackToolCaller(client)) {
      respond(false, {
        error: "operator_only",
        message: "Only the operator can read a harness chat's models.",
      });
      return;
    }
    const sessionKey = readSessionKey(params);
    if (!sessionKey) {
      respond(false, { error: "invalid_params", message: "sessionKey is required." });
      return;
    }
    const cfg = loadConfig();
    const entry = readAcpSessionEntry({ sessionKey, cfg })?.entry;
    const models = await harnessChatModels({ cfg, sessionKey, ...(entry ? { entry } : {}) });
    if (!models) {
      respond(false, { error: "not_a_harness_chat", message: "That chat runs on no coding harness." });
      return;
    }
    respond(true, models);
  });

  // Change a harness agent's settings, by the check the agent tool uses too.
  api.registerGatewayMethod("agent.harness.set", async ({ params, client, respond }) => {
    if (!isOwnerOperatorCaller(client)) {
      respond(false, {
        error: "operator_only",
        message: "Only the operator can change a harness agent's settings through agent.harness.set.",
      });
      return;
    }
    const agentId = readAgentId(params);
    if (!agentId) {
      respond(false, { error: "invalid_params", message: "agentId is required." });
      return;
    }
    const result = await updateHarnessAgent(
      { agentId, patch: (params as { harness?: unknown }).harness, editor: { kind: "operator" } },
      defaultHarnessUpdateDeps(),
    );
    if (!result.ok) {
      respond(false, { error: result.error, message: result.message });
      return;
    }
    respond(true, {
      agentId: result.agentId,
      harness: rosterHarnessOf(result.harness),
      changed: result.changed,
      ...(result.scopeNarrowed ? { scopeNarrowed: result.scopeNarrowed } : {}),
    });
  });

  // Operator-only listing of stored ordinary-agent paired-computer unsandboxed consents.
  api.registerGatewayMethod("agent.harnessComputerConsent.list", ({ params, client, respond }) => {
    if (!isOwnerOperatorCaller(client)) {
      respond(false, {
        error: "operator_only",
        message: "Only the operator can list paired-computer harness consents.",
      });
      return;
    }
    const p = (params ?? {}) as { agentId?: unknown; nodeId?: unknown; machine?: unknown };
    respond(true, {
      consents: listOrdinaryComputerConsents({
        ...(typeof p.agentId === "string" ? { agentId: p.agentId } : {}),
        ...(typeof p.nodeId === "string" ? { nodeId: p.nodeId } : {}),
        ...(typeof p.machine === "string" ? { machine: p.machine } : {}),
      }),
    });
  });

  // Operator-only revocation of stored ordinary-agent paired-computer unsandboxed consent.
  api.registerGatewayMethod("agent.harnessComputerConsent.revoke", async ({ params, client, respond }) => {
    if (!isOwnerOperatorCaller(client)) {
      respond(false, {
        error: "operator_only",
        message: "Only the operator can revoke paired-computer harness consent.",
      });
      return;
    }
    const p = (params ?? {}) as { agentId?: unknown; nodeId?: unknown; machine?: unknown };
    const result = await revokeOrdinaryComputerConsent({
      ...(typeof p.agentId === "string" ? { agentId: p.agentId } : {}),
      ...(typeof p.nodeId === "string" ? { nodeId: p.nodeId } : {}),
      ...(typeof p.machine === "string" ? { machine: p.machine } : {}),
      reason: "operator_revoked",
    });
    if (!result.ok) {
      respond(false, { error: result.error, message: result.message });
      return;
    }
    respond(true, {
      ...(result.agentId ? { agentId: result.agentId } : {}),
      ...(result.nodeId ? { nodeId: result.nodeId } : {}),
      revoked: result.revoked,
    });
  });
}
