import type { VaultAuthorizationContext } from "openclaw/plugin-sdk/vault";
import { isAgentSandboxed } from "./agent-sandbox.js";
import { resolveActiveProjectId } from "./skill-resolution.js";

const PASSTHROUGH_AGENT_ID = "passthrough";

type AgentConfig = {
  agents?: {
    list?: Array<{ id?: string; name?: string; default?: boolean }>;
  };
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
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  return normalized || undefined;
}

export function resolveDefaultAgentId(config?: AgentConfig): string {
  const configured = config?.agents?.list?.find(
    (entry) => entry.default === true && nonEmptyString(entry.id),
  );
  return nonEmptyString(configured?.id) ?? "main";
}

export function isVaultAgentSurfaceAllowed(context: VaultToolContext): boolean {
  const agentId = nonEmptyString(context.agentId);
  if (!agentId || agentId === PASSTHROUGH_AGENT_ID) return false;
  return !isAgentSandboxed(agentId);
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
  const agentId = nonEmptyString(context.agentId);
  if (!agentId) throw new Error("vault_surface_unavailable");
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
