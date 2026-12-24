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
import { isAgentConfigWriter } from "../../gateway/server-methods/agent-config-writer.js";
import type { GatewayClient } from "../../gateway/server-methods/types.js";
import { listMachines, readMachine } from "../../machines/store.js";
import { harnessChatModels } from "../harness-chat-model/chat-models.js";
import { mcpServerNeedsSecret } from "../harness-permissions/index.js";
import { readRoutingProfiles } from "../routing/profiles.js";
import { CREATABLE_HARNESSES } from "./creatable.js";
import { harnessHasReadOnly } from "./creation.js";
import { rosterHarnessOf } from "./execution-kind.js";
import { type HarnessOfferedModels, harnessOfferedModels } from "./offered-models.js";
import {
  listOrdinaryHarnessComputerConsents,
  revokeOrdinaryHarnessComputerConsent,
} from "./ordinary-computer-consent.js";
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
  api.registerGatewayMethod("agent.harness.get", async ({ params, respond }) => {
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
  api.registerGatewayMethod("agent.harness.models", async ({ params, respond }) => {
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
  api.registerGatewayMethod("agent.harness.set", async ({ params, respond }) => {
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
  api.registerGatewayMethod("agent.harnessComputerConsent.list", ({ params, respond }) => {
    const p = (params ?? {}) as { agentId?: unknown; nodeId?: unknown; machine?: unknown };
    const agentId = typeof p.agentId === "string" && p.agentId.trim() ? p.agentId.trim() : undefined;
    let nodeId = typeof p.nodeId === "string" && p.nodeId.trim() ? p.nodeId.trim() : undefined;
    if (!nodeId && typeof p.machine === "string" && p.machine.trim()) {
      const found = readMachine(p.machine.trim());
      if (found?.kind === "sidekick") {
        nodeId = found.nodeId;
      } else {
        respond(true, { consents: [] });
        return;
      }
    }
    respond(true, {
      consents: listOrdinaryHarnessComputerConsents({
        ...(agentId ? { agentId } : {}),
        ...(nodeId ? { nodeId } : {}),
      }),
    });
  });

  // Operator-only revocation of stored ordinary-agent paired-computer unsandboxed consent.
  api.registerGatewayMethod("agent.harnessComputerConsent.revoke", async ({ params, client, respond }) => {
    if (isAgentConfigWriter(client)) {
      respond(false, {
        error: "operator_only",
        message: "Only the operator can revoke paired-computer harness consent.",
      });
      return;
    }
    const p = (params ?? {}) as { agentId?: unknown; nodeId?: unknown; machine?: unknown };
    const agentId = typeof p.agentId === "string" ? p.agentId.trim() : "";
    if (!agentId) {
      respond(false, { error: "invalid_params", message: "agentId is required." });
      return;
    }
    let nodeId = typeof p.nodeId === "string" && p.nodeId.trim() ? p.nodeId.trim() : undefined;
    if (!nodeId && typeof p.machine === "string" && p.machine.trim()) {
      const machineName = p.machine.trim();
      const found = readMachine(machineName);
      if (found?.kind !== "sidekick") {
        respond(false, {
          error: "machine_not_found",
          message: `No paired computer named "${machineName}" was found.`,
        });
        return;
      }
      nodeId = found.nodeId;
    }
    const revoked = revokeOrdinaryHarnessComputerConsent({
      agentId,
      ...(nodeId ? { nodeId } : {}),
      reason: "operator_revoked",
    });
    try {
      const { getAcpSessionManager } = await import("../../acp/control-plane/manager.js");
      await getAcpSessionManager().endOrdinaryHarnessSessionsOnComputer({
        agentId,
        ...(nodeId ? { nodeId } : {}),
        reason: "ordinary-computer-consent-revoked",
      });
    } catch {
      // Best-effort: runtime authorization and warm-handle checks also fail closed.
    }
    respond(true, { agentId, ...(nodeId ? { nodeId } : {}), revoked });
  });
}
