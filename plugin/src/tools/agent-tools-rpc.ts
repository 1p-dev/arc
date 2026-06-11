/**
 * Gateway RPC handlers for per-agent tool configuration.
 *
 * Exposes three methods used by the UI Tools tab on AgentDetail:
 * - `agent.tools.get` -- read stored group + overrides + resolved config
 * - `agent.tools.set` -- write group + overrides, resolve, patch openclaw.json
 * - `agent.tools.catalogue` -- list groups + every known tool for the picker
 *
 * Config writes go through a direct openclaw.json update. The gateway's
 * config watcher detects the change and hot-reloads (agents.list[].tools is
 * in the hot path -- no SIGUSR1 needed). Run health monitor + cron are not
 * affected by tool changes.
 */
import { composeAgentsIntoConfig } from "../config-write.js";
import * as fs from "fs/promises";
import { writeConfigAtomic } from "../config-atomic-write.js";
import { getConfigPath } from "../openclaw-paths.js";

import {
  getGroupTemplate,
  isKnownGroup,
  listGroups,
  resolveTools,
  type ResolvedToolConfig,
  type ToolGroup,
} from "../agent-groups.js";
import {
  deleteAgentToolConfig,
  getAgentToolConfig,
  setAgentToolConfig,
} from "../agent-tool-config.js";
import { listTools } from "../tool-registry.js";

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

type PluginApi = {
  registerGatewayMethod: RegisterGatewayMethod;
  logger: Logger;
};

export function registerAgentToolsRpc(api: PluginApi): void {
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
  const currentTools = await readCurrentAgentTools(agentId);

  // If no stored config, report the currently-resolved group as "default" so
  // the UI can show the user which group the agent lands in today.
  const group = stored?.group ?? inferGroupFromConfig(currentTools);
  const alsoAllow = stored?.alsoAllow ?? [];
  const deny = stored?.deny ?? [];
  const resolved = group ? resolveTools(group, { alsoAllow, deny }) : currentTools;

  ctx.respond(true, {
    agentId,
    stored: stored !== null,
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
  };
  const agentId = typeof params.agentId === "string" ? params.agentId : null;
  if (!agentId) {
    ctx.respond(false, { error: "missing_agent_id" });
    return;
  }

  // Explicit "clear" removes the operator override and falls back to the
  // role default resolved by the provisioning sweep.
  if (params.clear === true) {
    try {
      await deleteAgentToolConfig(agentId);
    } catch (err) {
      ctx.respond(false, { error: "clear_failed", message: String(err) });
      return;
    }
    const fallback = await reconcileAgentTools(agentId, null, logger);
    ctx.respond(true, { agentId, cleared: true, resolved: fallback });
    return;
  }

  if (!isKnownGroup(params.group ?? "")) {
    ctx.respond(false, { error: "invalid_group", value: params.group });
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

  const resolved = await reconcileAgentTools(agentId, stored, logger);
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

async function readCurrentAgentTools(agentId: string): Promise<ResolvedToolConfig> {
  try {
    const raw = await fs.readFile(getConfigPath(), "utf-8");
    const config = composeAgentsIntoConfig(JSON.parse(raw));
    const entry = (config?.agents?.list ?? []).find((a: any) => a.id === agentId);
    return (entry?.tools as ResolvedToolConfig | undefined) ?? {};
  } catch {
    return {};
  }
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
 * Write the resolved tool config for an agent back to openclaw.json.
 * Re-reads the file to avoid clobbering other concurrent writers.
 */
async function reconcileAgentTools(
  agentId: string,
  stored: { group: ToolGroup; alsoAllow: string[]; deny: string[] } | null,
  logger: Logger,
): Promise<ResolvedToolConfig> {
  let raw: string;
  try {
    raw = await fs.readFile(getConfigPath(), "utf-8");
  } catch (err) {
    logger.warn(`agent.tools.set: failed to read openclaw.json: ${String(err)}`);
    return {};
  }
  let config: any;
  try {
    config = composeAgentsIntoConfig(JSON.parse(raw));
  } catch (err) {
    logger.warn(`agent.tools.set: failed to parse openclaw.json: ${String(err)}`);
    return {};
  }
  const list = Array.isArray(config?.agents?.list) ? (config.agents.list as any[]) : null;
  if (!list) {
    logger.warn("agent.tools.set: agents.list missing in openclaw.json");
    return {};
  }
  const entry = list.find((a) => a.id === agentId);
  if (!entry) {
    logger.warn(`agent.tools.set: agent ${agentId} not found in openclaw.json`);
    return {};
  }

  // If stored is null we fall back to a safe default based on the current
  // entry's role hints. Otherwise resolve from the stored group + overrides.
  let target: ResolvedToolConfig;
  if (stored) {
    target = resolveTools(stored.group, {
      alsoAllow: stored.alsoAllow,
      deny: stored.deny,
    });
  } else {
    const inferred = inferGroupFromConfig(entry.tools ?? {});
    target = resolveTools(inferred);
  }

  entry.tools = target;

  try {
    await writeConfigAtomic(getConfigPath(), config);
    logger.info(
      `agent.tools.set: wrote ${agentId} (${target.profile ?? "no-profile"}, ${((target.allow ?? target.alsoAllow) ?? []).length} allow, ${(target.deny ?? []).length} deny)`,
    );
  } catch (err) {
    logger.warn(`agent.tools.set: failed to write openclaw.json: ${String(err)}`);
  }

  return target;
}
