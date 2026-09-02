/**
 * Gateway RPC handlers for per-agent tool configuration.
 *
 * Exposes three methods used by the UI Tools tab on AgentDetail:
 * - `agent.tools.get` -- read stored group + overrides + resolved config
 * - `agent.tools.set` -- write group + overrides, resolve, patch openclaw.json
 * - `agent.tools.catalogue` -- list groups + every known tool for the picker
 *
 * Config writes go through `mutateConfigFile` (locked composed read + atomic
 * write + in-process runtime snapshot refresh), so the running gateway sees
 * the change immediately -- no dependence on the config-file watcher, which
 * never fires on k8s volumes. Resolution goes through `resolveAgentTools`,
 * the same path the provisioning sweep uses, so operator saves keep the
 * agent's dynamic tools and a sandboxed agent stays pinned to the jail group.
 */
import {
  composeAgentsIntoConfig,
  mutateConfigFile,
  SKIP_WRITE,
} from "../../config/mutate.js";
import * as fs from "fs/promises";
import { resolveEasyConfigPath } from "../../canon/paths.js";
import {
  ensureOrdinaryAgentRuntimeTools,
  isRetainedAgentToolPolicy,
  resolveAgentTools,
} from "../registry/provision.js";
import { isActiveSandboxMode } from "../sandbox/sandboxed-agents.js";
import type { AgentRole } from "../registry/agent-workspace-bootstrap.js";

import {
  getGroupTemplate,
  isKnownGroup,
  listGroups,
  sameResolvedConfig,
  type ResolvedToolConfig,
  type ToolGroup,
} from "./policy/agent-groups.js";
import {
  deleteAgentToolConfig,
  getAgentToolConfig,
  setAgentToolConfig,
} from "./registry/agent-tool-config.js";
import { listTools } from "./registry/catalog.js";

type Logger = {
  info: (msg: string) => void;
  warn: (msg: string) => void;
  error?: (msg: string) => void;
};

type GatewayMethodContext = {
  params: Record<string, unknown> | null | undefined;
  respond: (ok: boolean, payload?: unknown) => void;
};

type RegisterGatewayMethod = (
  name: string,
  handler: (ctx: GatewayMethodContext) => Promise<void> | void,
) => void;

/**
 * What the registrar needs from its host: a way to register a method, and a
 * logger. The plugin passes its `api`; nothing here depends on that type.
 */
export type AgentToolsRpcHost = {
  registerGatewayMethod: RegisterGatewayMethod;
  logger: Logger;
};

export function registerAgentToolsRpc(api: AgentToolsRpcHost): void {
  api.registerGatewayMethod("agent.tools.get", handleGet);
  api.registerGatewayMethod("agent.tools.set", (ctx) => handleSet(ctx, api.logger));
  api.registerGatewayMethod("agent.tools.catalogue", handleCatalogue);
}

// ── agent.tools.get ──────────────────────────────────────────────────

async function handleGet(ctx: GatewayMethodContext): Promise<void> {
  const agentId = typeof ctx.params?.agentId === "string" ? ctx.params.agentId : null;
  if (!agentId) {
    ctx.respond(false, { error: "missing_agent_id" });
    return;
  }
  const stored = getAgentToolConfig(agentId);
  const entry = await readAgentEntry(agentId);
  if (!entry) {
    ctx.respond(false, { error: "unknown_agent", agentId });
    return;
  }
  const currentTools = (entry?.tools as ResolvedToolConfig | undefined) ?? {};
  const isSandbox = isActiveSandboxMode(entry.sandbox);
  const retainedAgentPolicy =
    !stored && isRetainedAgentToolPolicy(currentTools, agentId, isSandbox);
  const retainedResolved = retainedAgentPolicy
    ? ensureOrdinaryAgentRuntimeTools(currentTools, agentId, isSandbox)
    : currentTools;

  // A retained hand-authored policy has no named-group input. Report the
  // actual policy instead of inferring Worker and silently broadening it on save.
  const group = retainedAgentPolicy ? null : (stored?.group ?? inferGroupFromConfig(currentTools));
  const alsoAllow = retainedAgentPolicy
    ? (retainedResolved.alsoAllow ?? retainedResolved.allow ?? [])
    : (stored?.alsoAllow ?? []);
  const deny = retainedAgentPolicy ? (retainedResolved.deny ?? []) : (stored?.deny ?? []);
  // Resolve through the SAME path set/clear writes (dynamic tools applied,
  // sandbox pinned to the jail group) so get can never report a config that
  // set would refuse to apply.
  const resolved = retainedAgentPolicy
    ? retainedResolved
    : resolveAgentTools(agentId, deriveStoredRole(entry), !!entry.default, isSandbox);

  ctx.respond(true, {
    agentId,
    stored: stored !== null,
    policySource: retainedAgentPolicy
      ? "agent-config"
      : stored
        ? "operator-override"
        : "role-default",
    group,
    alsoAllow,
    deny,
    resolved,
    current: currentTools,
  });
}

// ── agent.tools.set ──────────────────────────────────────────────────

async function handleSet(ctx: GatewayMethodContext, logger: Logger): Promise<void> {
  const params = (ctx.params ?? {}) as {
    agentId?: string;
    group?: string;
    alsoAllow?: unknown;
    deny?: unknown;
    clear?: boolean;
    replaceAgentPolicy?: boolean;
  };
  const agentId = typeof params.agentId === "string" ? params.agentId : null;
  if (!agentId) {
    ctx.respond(false, { error: "missing_agent_id" });
    return;
  }
  if (agentId === "engram") {
    ctx.respond(false, {
      error: "protected_system_agent",
      message: "Engram's target-scoped tool surface is fixed.",
    });
    return;
  }
  const entry = await readAgentEntry(agentId);
  if (!entry) {
    ctx.respond(false, { error: "unknown_agent", agentId });
    return;
  }
  const storedCurrent = getAgentToolConfig(agentId);
  const currentTools = (entry.tools as ResolvedToolConfig | undefined) ?? {};
  const retainedAgentPolicy =
    !storedCurrent &&
    isRetainedAgentToolPolicy(currentTools, agentId, isActiveSandboxMode(entry.sandbox));

  // Explicit "clear" removes the operator override and falls back to the
  // role default resolved by the provisioning sweep.
  if (params.clear === true) {
    if (!storedCurrent) {
      const retainedResolved = retainedAgentPolicy
        ? ensureOrdinaryAgentRuntimeTools(
            currentTools,
            agentId,
            isActiveSandboxMode(entry.sandbox),
          )
        : currentTools;
      ctx.respond(true, {
        agentId,
        cleared: false,
        unchanged: true,
        resolved: retainedResolved,
      });
      return;
    }
    try {
      await deleteAgentToolConfig(agentId);
    } catch (err) {
      ctx.respond(false, { error: "clear_failed", message: String(err) });
      return;
    }
    const fallback = await reconcileAgentTools(agentId, logger);
    ctx.respond(true, { agentId, cleared: true, resolved: fallback });
    return;
  }

  if (!isKnownGroup(params.group ?? "")) {
    ctx.respond(false, { error: "invalid_group", value: params.group });
    return;
  }
  if (retainedAgentPolicy && params.replaceAgentPolicy !== true) {
    ctx.respond(false, {
      error: "agent_policy_replacement_requires_confirmation",
      message:
        "This agent has a custom restricted tool policy. Confirm replacing it with a named tool group.",
    });
    return;
  }
  const alsoAllow = sanitiseList(params.alsoAllow);
  const deny = sanitiseList(params.deny);

  let stored;
  try {
    stored = await setAgentToolConfig(agentId, {
      group: params.group as ToolGroup,
      alsoAllow,
      deny,
    });
  } catch (err) {
    ctx.respond(false, { error: "persist_failed", message: String(err) });
    return;
  }

  const resolved = await reconcileAgentTools(agentId, logger);
  ctx.respond(true, { agentId, stored, resolved });
}

// ── agent.tools.catalogue ────────────────────────────────────────────

function handleCatalogue(ctx: GatewayMethodContext): void {
  const groups = listGroups().map((g) => ({
    ...g,
    template: getGroupTemplate(g.id as ToolGroup),
  }));
  const tools = listTools().map((t) => ({
    name: t.name,
    label: t.label ?? null,
    description: t.description,
    source: t.source,
  }));
  ctx.respond(true, { groups, tools });
}

// ── Helpers ──────────────────────────────────────────────────────────

function sanitiseList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === "string" && v.length > 0);
}

async function readAgentEntry(agentId: string): Promise<Record<string, any> | null> {
  try {
    const raw = await fs.readFile(resolveEasyConfigPath(), "utf-8");
    const config = composeAgentsIntoConfig(JSON.parse(raw));
    return (config?.agents?.list ?? []).find((a: any) => a.id === agentId) ?? null;
  } catch {
    return null;
  }
}

/**
 * Role derivation for resolveAgentTools, shared by get + set/clear. Mirrors
 * the boot sweep's profile check, PLUS the deny-all signal the sweep never
 * needs: core `passthrough` is enforced by a separate boot path the sweep
 * skips, so without this branch a `clear` here would live-widen deny-all to
 * the worker toolset until the next boot.
 */
function deriveStoredRole(entry: Record<string, any>): AgentRole {
  if (entry.tools?.deny?.includes("*")) return "passthrough";
  if (entry.tools?.profile === "messaging") return "coordinator";
  return "worker";
}

/** Best-effort guess of the group for an agent that has no stored override. */
function inferGroupFromConfig(tools: ResolvedToolConfig): ToolGroup {
  if (tools.deny?.includes("*")) return "passthrough";
  if (
    tools.allow?.includes("onboarding_complete") ||
    tools.sandbox?.tools?.allow?.includes("onboarding_complete")
  ) {
    return "support";
  }
  if (tools.profile === "messaging") return "coordinator";
  if (tools.profile === "full") return "main";
  return "worker";
}

/**
 * Recompute the agent's effective tool config and write it back, live.
 *
 * Resolution is `resolveAgentTools` -- the SAME path the boot provisioning
 * sweep uses -- so the stored override (just written or just cleared by the
 * caller) is layered on the group template, the agent's dynamic tools are
 * re-applied (`applyDynamicTools`; the old inline resolveTools() call here
 * silently dropped them), and a sandboxed agent stays pinned to the jail
 * group regardless of any stored override. Persisted via `mutateConfigFile`,
 * whose atomic write also refreshes the in-process runtime snapshot -- the
 * old `writeConfigAtomic` was disk-only and relied on a file watcher that
 * never fires on k8s volumes.
 *
 * A resolution the agent's entry already holds is acknowledged WITHOUT a
 * write (`SKIP_WRITE`), by the same predicate the boot sweep skips on
 * (`sameResolvedConfig`), so the two writers of `agents.list[].tools` agree
 * on what counts as a change. Rewriting the live config for a no-op save is
 * the class the 2026-06-04 no-op `config.patch` rule closed on the other
 * config surface: acknowledge, do not write.
 */
async function reconcileAgentTools(agentId: string, logger: Logger): Promise<ResolvedToolConfig> {
  let target: ResolvedToolConfig = {};
  let found = false;
  let unchanged = false;
  try {
    const result = await mutateConfigFile((config) => {
      const list = Array.isArray(config?.agents?.list) ? (config.agents.list as any[]) : null;
      const entry = list?.find((a) => a.id === agentId);
      if (!entry) return SKIP_WRITE;
      found = true;
      const isSandbox = isActiveSandboxMode(entry.sandbox);
      target = resolveAgentTools(agentId, deriveStoredRole(entry), !!entry.default, isSandbox);
      const current: ResolvedToolConfig = (entry.tools ?? {}) as ResolvedToolConfig;
      if (sameResolvedConfig(current, target)) {
        unchanged = true;
        return SKIP_WRITE;
      }
      entry.tools = target;
      return true;
    }, { label: "agent-tools-reconcile" });
    if (result === SKIP_WRITE && !found) {
      logger.warn(`agent.tools.set: agent ${agentId} not found in openclaw.json`);
      return {};
    }
    if (unchanged) {
      logger.info(
        `agent.tools.set: ${agentId} already resolved (${target.profile ?? "no-profile"}, ${(target.allow ?? target.alsoAllow ?? []).length} allow, ${(target.deny ?? []).length} deny); nothing written`,
      );
      return target;
    }
    logger.info(
      `agent.tools.set: wrote ${agentId} (${target.profile ?? "no-profile"}, ${(target.allow ?? target.alsoAllow ?? []).length} allow, ${(target.deny ?? []).length} deny)`,
    );
  } catch (err) {
    logger.warn(`agent.tools.set: failed to write openclaw.json: ${String(err)}`);
  }
  return target;
}
