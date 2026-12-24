/**
 * Shared eligibility checks for running an ordinary Arc agent (no
 * `agent_harness` row) on a coding harness.
 *
 * One owner shared across target selection (`session-target-decision.ts`),
 * session authority (`harness-permissions/session.ts`), credential standing
 * (`mcp-server/harness-session/standing.ts`), MCP tool limits
 * (`mcp-server/tools/session-agent-tools.ts`), and hand-over
 * (`acp/control-plane/manager.hand-over.ts`).
 */

import { type HarnessId, isMachineSignedInHarness } from "../../canon/harnesses/index.js";
import { loadConfig, type PlayerOneConfig } from "../../config/config.js";
import { ENGRAM_AGENT_ID, PASSTHROUGH_AGENT_ID } from "../../projects/types.js";
import { isValidAgentId, normalizeAgentId } from "../../routing/session-key.js";
import { resolveAgentProfileId } from "../agent-profiles/resolve.js";
import { isRegisteredAgentId, resolveAgentConfig } from "../agent-scope.js";
import { resolveEffectiveToolPolicy } from "../pi-tools.policy.js";
import {
  agentHasLocalResourcePrincipal,
  agentPrincipalOnRegistration,
  isAgentJailed,
} from "../policy/local-resource-principal.js";
import { resolveSandboxRuntimeStatus } from "../sandbox/runtime-status.js";
import { isToolAllowedByPolicies } from "../tool-policy-match.js";
import { resolveToolProfilePolicy } from "../tool-policy-shared.js";
import { mergeAlsoAllowPolicy } from "../tool-policy.js";
import { readAgentToolPolicySync } from "../tools/policy/allowlist.js";
import { readHarnessAgentState } from "./execution-kind.js";
import { hasOrdinaryHarnessComputerConsent, ordinaryHarnessNeedsComputerReach } from "./ordinary-computer-consent.js";

const REQUIRED_GATEWAY_SHELL_AND_FILE_TOOLS = ["exec", "read", "write", "edit"] as const;

export type OrdinaryAgentTrustVerdict =
  | { ok: true }
  | {
      ok: false;
      code: "ordinary_agent_not_local" | "ordinary_agent_sandboxed" | "ordinary_agent_public";
      messageFor: (displayName: string) => string;
    };

export type OrdinaryAgentGatewayVerdict =
  | { ok: true }
  | {
      ok: false;
      code:
        | "ordinary_agent_not_local"
        | "ordinary_agent_sandboxed"
        | "ordinary_agent_public"
        | "ordinary_agent_no_gateway_shell";
      messageFor: (displayName: string) => string;
    };

/**
 * Whether an ordinary agent (no `agent_harness` row) is a registered, local,
 * non-sandboxed, non-public agent. Fails closed on reserved agents, imported
 * agents, unreadable registries, sandboxed agents, and public-profile agents.
 */
export function checkOrdinaryAgentTrust(agentIdRaw: string, cfg?: PlayerOneConfig): OrdinaryAgentTrustVerdict {
  const agentId = normalizeAgentId(agentIdRaw);
  if (!isValidAgentId(agentId) || agentId === ENGRAM_AGENT_ID || agentId === PASSTHROUGH_AGENT_ID) {
    return {
      ok: false,
      code: "ordinary_agent_not_local",
      messageFor: (displayName) => `${agentId} cannot run on ${displayName}. Nothing was started.`,
    };
  }
  const registeredLocal = cfg
    ? isRegisteredAgentId(cfg, agentId) && agentHasLocalResourcePrincipal(agentId)
    : agentPrincipalOnRegistration(agentId) === "local";
  if (!registeredLocal) {
    return {
      ok: false,
      code: "ordinary_agent_not_local",
      messageFor: (displayName) =>
        `${agentId} is not a local registered agent and cannot run on ${displayName}. Nothing was started.`,
    };
  }
  const runtimeSandboxed = cfg
    ? resolveSandboxRuntimeStatus({ cfg, sessionKey: `agent:${agentId}:main` }).sandboxed
    : false;
  if (runtimeSandboxed || isAgentJailed(agentId)) {
    return {
      ok: false,
      code: "ordinary_agent_sandboxed",
      messageFor: (displayName) =>
        `${agentId} is a sandboxed agent and cannot run on ${displayName}. Nothing was started.`,
    };
  }
  let profile: string | undefined;
  try {
    profile = resolveAgentProfileId(agentId);
  } catch {
    profile = undefined;
  }
  if (profile === "public") {
    return {
      ok: false,
      code: "ordinary_agent_public",
      messageFor: (displayName) =>
        `${agentId} is a public-facing agent and cannot run on ${displayName}. Nothing was started.`,
    };
  }
  return { ok: true };
}

/**
 * Whether an ordinary agent's effective tool policy grants shell (`exec`) and
 * file (`read`, `write`, `edit`) work on the gateway host. Fails closed when
 * the agent's policy cannot be read.
 */
export function ordinaryAgentHasGatewayShellAndFileRights(cfg: PlayerOneConfig, agentIdRaw: string): boolean {
  const agentId = normalizeAgentId(agentIdRaw);
  const agentConfig = resolveAgentConfig(cfg, agentId);
  const diskPolicy = agentConfig ? undefined : readAgentToolPolicySync(agentId);
  const effectiveCfg: PlayerOneConfig =
    agentConfig || !diskPolicy
      ? cfg
      : {
          ...cfg,
          agents: {
            ...cfg.agents,
            list: [...(cfg.agents?.list ?? []), { id: agentId, tools: diskPolicy as never }],
          },
        };
  const policy = resolveEffectiveToolPolicy({ config: effectiveCfg, agentId });
  const profilePolicy = resolveToolProfilePolicy(policy.profile);
  const profileWithAlsoAllow = mergeAlsoAllowPolicy(profilePolicy, policy.profileAlsoAllow);
  const policies = [profileWithAlsoAllow, policy.globalPolicy, policy.agentPolicy];
  return REQUIRED_GATEWAY_SHELL_AND_FILE_TOOLS.every((tool) => isToolAllowedByPolicies(tool, policies));
}

/** Full Commit-5 eligibility check for an ordinary agent running on the gateway host. */
export function checkOrdinaryAgentGatewayEligibility(
  agentIdRaw: string,
  cfg: PlayerOneConfig,
): OrdinaryAgentGatewayVerdict {
  const trust = checkOrdinaryAgentTrust(agentIdRaw, cfg);
  if (!trust.ok) {
    return trust;
  }
  const agentId = normalizeAgentId(agentIdRaw);
  if (!ordinaryAgentHasGatewayShellAndFileRights(cfg, agentId)) {
    return {
      ok: false,
      code: "ordinary_agent_no_gateway_shell",
      messageFor: (displayName) =>
        `${agentId} does not have shell and file rights on this machine, so it cannot run on ${displayName} here. Nothing was started.`,
    };
  }
  return { ok: true };
}

/**
 * Whether an ordinary agent is allowed to hold a live harness session on the
 * given harness and place, requiring a readable `agent_harness` table (so a
 * dropped/unreadable table always fails closed). When running on a paired
 * computer with a harness that has no folder sandbox, also requires active
 * operator consent for `(agentId, nodeId)`.
 */
export function isOrdinaryAgentAuthorizedForHarnessTarget(params: {
  agentId: string;
  harness: HarnessId;
  placeKind: "gateway" | "sidekick";
  nodeId?: string;
  cfg?: PlayerOneConfig;
}): boolean {
  if (readHarnessAgentState(params.agentId) !== "ordinary") {
    return false;
  }
  const gatewayEndpoint = params.placeKind === "gateway" && (params.harness === "claude" || params.harness === "codex");
  const sidekickMachineSignIn = params.placeKind === "sidekick" && isMachineSignedInHarness(params.harness);
  if (!gatewayEndpoint && !sidekickMachineSignIn) {
    return false;
  }
  if (params.placeKind === "sidekick" && ordinaryHarnessNeedsComputerReach(params.harness)) {
    const nodeId = params.nodeId?.trim();
    if (!nodeId || !hasOrdinaryHarnessComputerConsent({ agentId: params.agentId, nodeId })) {
      return false;
    }
  }
  const cfg = params.cfg ?? loadConfig();
  return checkOrdinaryAgentGatewayEligibility(params.agentId, cfg).ok;
}
