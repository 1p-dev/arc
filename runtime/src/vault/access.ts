import { acpPolicyHarnessOf } from "../acp/policy.js";
import { resolveAgentLocalResourcePrincipal } from "../agents/policy/local-resource-principal.js";
import { resolveActiveProjectId } from "../agents/skills/resolution.js";
import { isHarnessId } from "../canon/harnesses/index.js";
import { composeAgentsIntoConfig } from "../config/mutate.js";
import { getSessionProjectId, resolveProjectIdByIdOrName } from "../projects/store.js";
import { isValidAgentId } from "../routing/session-key.js";
import { parseFlowWebhookPrincipalId } from "./flow-webhook-principal.js";
import type { VaultAccessRequest, VaultAuthorizationContext } from "./types.js";

const PASSTHROUGH_AGENT_ID = "passthrough";

type AgentConfig = {
  agents?: {
    list?: Array<{ id?: string; name?: string; default?: boolean }>;
  };
  /** The coding harnesses the operator allows; empty or absent allows every one. */
  acp?: { allowedAgents?: string[] };
};

export type VaultProjectIdResolver = (value: string) => string | undefined;

export type VaultAccessRequestIdentityValidation =
  | { ok: true }
  | {
      ok: false;
      reason:
        | "requester_invalid"
        | "requester_agent_not_found"
        | "requester_project_not_found"
        | "target_invalid"
        | "target_agent_not_found"
        | "target_harness_not_found"
        | "target_project_not_found"
        | "target_project_mismatch";
    };

export interface VaultToolContext {
  agentId?: unknown;
  sessionKey?: unknown;
  workspaceDir?: unknown;
  projectId?: unknown;
  senderIsOwner?: unknown;
  /** Set only by the authenticated operator UI transport. */
  operatorUi?: unknown;
  config?: AgentConfig;
  /**
   * Set only by a coding harness's session MCP (`mcp-server/tools/session-agent-tools.ts`):
   * the Vault is used by the harness as its own recipient (`harness` principal),
   * in its session (`sessionKey`), never by the agent the session names.
   */
  harness?: VaultHarnessToolContext;
}

export type VaultHarnessToolContext = {
  /** The harness agent as a grant names it (`claude`, `codex`, or one of the operator's own). */
  recipientId: string;
  /** The folder its session works in, for the audit row of a key file. */
  workdir?: string;
};

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim();
  return normalized || undefined;
}

function composedAgentConfig(config?: AgentConfig): AgentConfig {
  return composeAgentsIntoConfig((config ?? {}) as Record<string, any>) as AgentConfig;
}

function configuredAgents(config?: AgentConfig): Array<{ id: string; name?: string }> {
  const list = composedAgentConfig(config).agents?.list;
  if (!Array.isArray(list)) {
    return [];
  }
  return list.flatMap((entry) => {
    const id = nonEmptyString(entry?.id);
    if (!id) {
      return [];
    }
    return [{ id, name: nonEmptyString(entry.name) }];
  });
}

function defaultProjectIdResolver(value: string): string | undefined {
  try {
    return resolveProjectIdByIdOrName(value);
  } catch {
    return undefined;
  }
}

export function resolveVaultProjectId(
  value: string,
  resolver: VaultProjectIdResolver = defaultProjectIdResolver,
): string | undefined {
  const normalized = nonEmptyString(value);
  return normalized ? resolver(normalized) : undefined;
}

/**
 * A harness agent as a grant names it: the lower-case agent id its session
 * keys carry (`agent:claude:acp:...`, `agent:robin:acp:...`), a recipient as
 * itself (harness agents plan, decision 14 and contract 8). The seeded
 * `claude` and `codex` have their harness's own name, so a grant made to the
 * `claude` harness before harness agents is the seeded agent's.
 *
 * Undefined when the text is not a safe id, when it is neither a harness's
 * name nor an agent whose record runs on one (`acpPolicyHarnessOf`), or when
 * the operator limited the harnesses (`acp.allowedAgents`, which names
 * harnesses) and its harness is not one of them. An ordinary agent is never a
 * harness recipient, so a `harness` grant can never reach one, and its own
 * `agent` grants never reach its harness sessions.
 */
export function resolveVaultHarnessId(
  config: AgentConfig | undefined,
  value: string,
  harnessOf: (agentId: string) => string = acpPolicyHarnessOf,
): string | undefined {
  const normalized = nonEmptyString(value);
  if (!normalized || !isValidAgentId(normalized)) {
    return undefined;
  }
  const id = normalized.toLowerCase();
  const harness = harnessOf(id);
  if (!isHarnessId(harness)) {
    return undefined;
  }
  const allowed = (config?.acp?.allowedAgents ?? [])
    .map((entry) => nonEmptyString(entry)?.toLowerCase())
    .filter((entry): entry is string => Boolean(entry));
  return allowed.length === 0 || allowed.includes(harness) ? id : undefined;
}

/** Resolve an exact configured agent ID or one unambiguous exact display name. */
export function resolveConfiguredVaultAgentId(config: AgentConfig | undefined, value: string): string | undefined {
  const normalized = nonEmptyString(value);
  if (!normalized) {
    return undefined;
  }
  const agents = configuredAgents(config);
  const byId = agents.find((entry) => entry.id === normalized);
  if (byId) {
    return byId.id;
  }
  const defaultAgentId = resolveDefaultAgentId(composedAgentConfig(config));
  if (normalized === defaultAgentId) {
    return defaultAgentId;
  }
  const foldedName = normalized.toLocaleLowerCase();
  const byName = agents.filter((entry) => entry.name?.toLocaleLowerCase() === foldedName);
  return byName.length === 1 ? byName[0].id : undefined;
}

function isConfiguredVaultAgentId(config: AgentConfig | undefined, value: string): boolean {
  const normalized = nonEmptyString(value);
  if (!normalized) {
    return false;
  }
  return (
    configuredAgents(config).some((entry) => entry.id === normalized) ||
    resolveDefaultAgentId(composedAgentConfig(config)) === normalized
  );
}

function isCurrentVaultProjectId(value: string | undefined, resolver: VaultProjectIdResolver): boolean {
  const normalized = nonEmptyString(value);
  return Boolean(normalized && resolveVaultProjectId(normalized, resolver) === normalized);
}

/** Revalidate the immutable IDs stored in a pending approval against the current catalogues. */
export function validateVaultAccessRequestIdentities(
  config: AgentConfig | undefined,
  request: VaultAccessRequest,
  resolver: VaultProjectIdResolver = defaultProjectIdResolver,
): VaultAccessRequestIdentityValidation {
  if (request.requester.principalType !== "agent" || !request.requester.principalId || !request.requester.projectId) {
    return { ok: false, reason: "requester_invalid" };
  }
  if (!isConfiguredVaultAgentId(config, request.requester.principalId)) {
    return { ok: false, reason: "requester_agent_not_found" };
  }
  if (!isCurrentVaultProjectId(request.requester.projectId, resolver)) {
    return { ok: false, reason: "requester_project_not_found" };
  }

  const target = request.target;
  if (!target.projectId || !isCurrentVaultProjectId(target.projectId, resolver)) {
    return { ok: false, reason: "target_project_not_found" };
  }
  if (target.principalType === "agent") {
    if (!target.principalId) {
      return { ok: false, reason: "target_invalid" };
    }
    return isConfiguredVaultAgentId(config, target.principalId)
      ? { ok: true }
      : { ok: false, reason: "target_agent_not_found" };
  }
  if (target.principalType === "harness") {
    if (!target.principalId) {
      return { ok: false, reason: "target_invalid" };
    }
    return resolveVaultHarnessId(config, target.principalId) === target.principalId
      ? { ok: true }
      : { ok: false, reason: "target_harness_not_found" };
  }
  if (target.principalType === "project") {
    if (!target.principalId) {
      return { ok: false, reason: "target_invalid" };
    }
    if (target.principalId !== target.projectId) {
      return { ok: false, reason: "target_project_mismatch" };
    }
    return resolveVaultProjectId(target.principalId, resolver) === target.principalId
      ? { ok: true }
      : { ok: false, reason: "target_project_not_found" };
  }
  if (target.principalType === "trusted-agents") {
    return { ok: true };
  }
  if (target.principalType === "integration") {
    // Only a flow webhook is ever asked for (`oc_vault` access_request).
    return parseFlowWebhookPrincipalId(target.principalId) ? { ok: true } : { ok: false, reason: "target_invalid" };
  }
  return { ok: false, reason: "target_invalid" };
}

export function resolveDefaultAgentId(config?: AgentConfig): string {
  const configured = config?.agents?.list?.find((entry) => entry.default === true && nonEmptyString(entry.id));
  return nonEmptyString(configured?.id) ?? "main";
}

export function isVaultAgentSurfaceAllowed(context: VaultToolContext): boolean {
  if (context.harness) {
    // A harness's surface is its own: a session to hold its files, and a harness the operator allows.
    return Boolean(
      nonEmptyString(context.sessionKey) && resolveVaultHarnessId(context.config, context.harness.recipientId),
    );
  }
  const agentId = nonEmptyString(context.agentId);
  if (!agentId || agentId === PASSTHROUGH_AGENT_ID) {
    return false;
  }
  // The credential surface belongs to a FULL local agent and to nothing else.
  // A jailed agent holds none of it, and neither does one whose turns run on
  // another instance -- refused here rather than only at the Vault's grant
  // evaluation, because a grant naming it would otherwise be a grant that could
  // be written and would then work.
  return resolveAgentLocalResourcePrincipal(agentId) === "local";
}

export function isVaultManagementSurfaceAllowed(context: VaultToolContext): boolean {
  return context.senderIsOwner === true && context.operatorUi === true;
}

export function createVaultOperatorContext(
  context: VaultToolContext,
  input: { consumer: string; purpose: string },
): VaultAuthorizationContext {
  if (!isVaultManagementSurfaceAllowed(context)) {
    throw new Error("vault_surface_unavailable");
  }
  return {
    principalType: "operator",
    principalId: "operator-ui",
    projectId: nonEmptyString(context.projectId),
    sessionKey: nonEmptyString(context.sessionKey),
    consumer: input.consumer,
    purpose: input.purpose,
    operator: true,
  };
}

export function createVaultAgentContext(
  context: VaultToolContext,
  input: { consumer: string; purpose: string; runtimeIdentity?: string },
): VaultAuthorizationContext {
  if (!isVaultAgentSurfaceAllowed(context)) {
    throw new Error("vault_surface_unavailable");
  }
  const harnessId = context.harness ? resolveVaultHarnessId(context.config, context.harness.recipientId) : undefined;
  const harnessSessionKey = nonEmptyString(context.sessionKey);
  if (harnessId && harnessSessionKey) {
    // The harness, as itself, in its session's project: the context its key files are delivered under.
    return createVaultHarnessContext({
      harnessId,
      sessionKey: harnessSessionKey,
      projectId: getSessionProjectId(harnessSessionKey),
      runtimeIdentity: input.runtimeIdentity,
      consumer: input.consumer,
      purpose: input.purpose,
    });
  }
  if (context.harness) {
    throw new Error("vault_surface_unavailable");
  }
  const agentId = nonEmptyString(context.agentId);
  if (!agentId) {
    throw new Error("vault_surface_unavailable");
  }
  const sessionKey = nonEmptyString(context.sessionKey);
  const projectId = resolveActiveProjectId({
    agentId,
    sessionKey,
    projectId: nonEmptyString(context.projectId),
    workspaceDir: nonEmptyString(context.workspaceDir),
  });
  return {
    principalType: "agent",
    principalId: agentId,
    agentId,
    projectId,
    sessionKey,
    runtimeIdentity: input.runtimeIdentity,
    consumer: input.consumer,
    purpose: input.purpose,
    mainAgent: agentId === resolveDefaultAgentId(context.config),
    sandboxed: false,
    passthrough: false,
  };
}

/**
 * The context a coding harness's key files are delivered under. The gateway's
 * delivery of them builds one (`harness-key-files.ts`), and so does the
 * harness's own `oc_vault` on its session MCP (`createVaultAgentContext` with
 * `context.harness`), which only that MCP sets: no agent's tool or command
 * surface presents a harness, so a grant to one cannot be reached by an agent's
 * own commands, and a `vault:` reference in an agent's command never resolves
 * through it.
 */
export function createVaultHarnessContext(input: {
  harnessId: string;
  sessionKey: string;
  projectId?: string;
  runtimeIdentity?: string;
  consumer: string;
  purpose: string;
}): VaultAuthorizationContext {
  return {
    principalType: "harness",
    principalId: input.harnessId,
    projectId: input.projectId,
    sessionKey: input.sessionKey,
    runtimeIdentity: input.runtimeIdentity,
    consumer: input.consumer,
    purpose: input.purpose,
    sandboxed: false,
    passthrough: false,
  };
}
