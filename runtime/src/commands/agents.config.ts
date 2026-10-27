import { resolveAgentEmoji } from "../agents/agent-emoji.js";
import { resolveAgentName } from "../agents/agent-name.js";
import {
  listAgentEntries,
  resolveAgentDir,
  resolveAgentWorkspaceDir,
  resolveDefaultAgentId,
} from "../agents/agent-scope.js";
import { composeAgentsListFromFiles } from "../config/agent-files.js";
import { listRouteBindings, partitionBindingsForDeletedAgent } from "../config/bindings.js";
import type { PlayerOneConfig } from "../config/config.js";
import { normalizeAgentId } from "../routing/session-key.js";

export type AgentSummary = {
  id: string;
  /** The agent's name: its contact card's (`agents/agent-name.ts`). */
  name: string;
  /** Its emoji: its contact card's (`agents/agent-emoji.ts`). */
  identityEmoji?: string;
  identitySource?: "card";
  workspace: string;
  agentDir: string;
  model?: string;
  bindings: number;
  bindingDetails?: string[];
  routes?: string[];
  providers?: string[];
  isDefault: boolean;
};

type AgentEntry = NonNullable<NonNullable<PlayerOneConfig["agents"]>["list"]>[number];

export { listAgentEntries };

/**
 * The config with its agents as the runtime sees them: `agents.list` composed
 * with the per-agent registration files (`<state>/agents/<id>/agent.json`) by
 * the same `composeAgentsListFromFiles` the runtime's config view is built
 * with. In the default files-only mode the config file carries no
 * `agents.list`, so a lookup on the file alone finds only the default agent
 * and answers "not found" for every agent the runtime lists. Look agents up
 * through this; write the config the command read, never this view.
 */
export function withRegisteredAgents(cfg: PlayerOneConfig): PlayerOneConfig {
  return composeAgentsListFromFiles(cfg);
}

/** Every registered agent's entry, from the config and the registration files. */
export function listRegisteredAgentEntries(cfg: PlayerOneConfig): AgentEntry[] {
  return listAgentEntries(withRegisteredAgents(cfg));
}

export function findAgentEntryIndex(list: AgentEntry[], agentId: string): number {
  const id = normalizeAgentId(agentId);
  return list.findIndex((entry) => normalizeAgentId(entry.id) === id);
}

function resolveAgentModel(cfg: PlayerOneConfig, agentId: string) {
  const entry = listAgentEntries(cfg).find((agent) => normalizeAgentId(agent.id) === normalizeAgentId(agentId));
  if (entry?.model) {
    if (typeof entry.model === "string" && entry.model.trim()) {
      return entry.model.trim();
    }
    if (typeof entry.model === "object") {
      const primary = entry.model.primary?.trim();
      if (primary) {
        return primary;
      }
    }
  }
  const raw = cfg.agents?.defaults?.model;
  if (typeof raw === "string") {
    return raw;
  }
  return raw?.primary?.trim() || undefined;
}

export function buildAgentSummaries(fileConfig: PlayerOneConfig): AgentSummary[] {
  const cfg = withRegisteredAgents(fileConfig);
  const defaultAgentId = normalizeAgentId(resolveDefaultAgentId(cfg));
  const configuredAgents = listAgentEntries(cfg);
  const orderedIds =
    configuredAgents.length > 0 ? configuredAgents.map((agent) => normalizeAgentId(agent.id)) : [defaultAgentId];
  const bindingCounts = new Map<string, number>();
  for (const binding of listRouteBindings(cfg)) {
    const agentId = normalizeAgentId(binding.agentId);
    bindingCounts.set(agentId, (bindingCounts.get(agentId) ?? 0) + 1);
  }

  const ordered = orderedIds.filter((id, index) => orderedIds.indexOf(id) === index);

  return ordered.map((id) => {
    const workspace = resolveAgentWorkspaceDir(cfg, id);
    const identityEmoji = resolveAgentEmoji(id);
    const identitySource = identityEmoji ? "card" : undefined;
    return {
      id,
      name: resolveAgentName(cfg, id),
      identityEmoji,
      identitySource,
      workspace,
      agentDir: resolveAgentDir(cfg, id),
      model: resolveAgentModel(cfg, id),
      bindings: bindingCounts.get(id) ?? 0,
      isDefault: id === defaultAgentId,
    };
  });
}

export function applyAgentConfig(
  cfg: PlayerOneConfig,
  params: {
    agentId: string;
    // No name, emoji or picture: every agent's are its contact card's
    // (`flowdown/runtime/agent-card.ts`, `agent-card-picture.ts`) and never go
    // in its registration.
    workspace?: string;
    agentDir?: string;
    model?: string;
    /**
     * The execution kind. Only ever set when an agent is created as something
     * other than the default embedded runtime -- today, an A2A import, whose
     * approval writes the entry and the store mapping together. Omitting it
     * leaves whatever the entry already had, so an ordinary update cannot turn
     * an imported agent into a local one by silence.
     */
    runtime?: AgentEntry["runtime"];
  },
): PlayerOneConfig {
  const agentId = normalizeAgentId(params.agentId);
  const list = listAgentEntries(cfg);
  const index = findAgentEntryIndex(list, agentId);
  const base = index >= 0 ? list[index] : { id: agentId };
  const nextEntry: AgentEntry = {
    ...base,
    ...(params.workspace ? { workspace: params.workspace } : {}),
    ...(params.agentDir ? { agentDir: params.agentDir } : {}),
    ...(params.model ? { model: params.model } : {}),
    ...(params.runtime ? { runtime: params.runtime } : {}),
  };
  const nextList = [...list];
  if (index >= 0) {
    nextList[index] = nextEntry;
  } else {
    if (nextList.length === 0 && agentId !== normalizeAgentId(resolveDefaultAgentId(cfg))) {
      nextList.push({ id: resolveDefaultAgentId(cfg) });
    }
    nextList.push(nextEntry);
  }
  return {
    ...cfg,
    agents: {
      ...cfg.agents,
      list: nextList,
    },
  };
}

export function pruneAgentConfig(
  cfg: PlayerOneConfig,
  agentId: string,
): {
  config: PlayerOneConfig;
  /** Route/ACP bindings that named this agent. */
  removedBindings: number;
  /**
   * Delivery pins whose session belonged to this agent. Counted separately from
   * `removedBindings`: the two kinds behave differently once the agent is gone,
   * and "removed 2 bindings" should not hide which was which.
   */
  removedPins: number;
  removedAllow: number;
} {
  const id = normalizeAgentId(agentId);
  const agents = listAgentEntries(cfg);
  const nextAgentsList = agents.filter((entry) => normalizeAgentId(entry.id) !== id);
  const nextAgents = nextAgentsList.length > 0 ? nextAgentsList : undefined;

  // Shared with the plugin's `agent_delete` teardown through
  // `plugin-sdk/config-runtime`. The two delete paths disagreed until
  // 2026-08-19 -- this one filtered, the tool removed nothing -- so the rule
  // lives in one place rather than in two filters kept aligned by discipline.
  const partition = partitionBindingsForDeletedAgent(cfg.bindings, id);
  const filteredBindings = partition.kept;

  const allow = cfg.tools?.agentToAgent?.allow ?? [];
  const filteredAllow = allow.filter((entry) => entry !== id);

  const nextAgentsConfig = cfg.agents
    ? { ...cfg.agents, list: nextAgents }
    : nextAgents
      ? { list: nextAgents }
      : undefined;
  const nextTools = cfg.tools?.agentToAgent
    ? {
        ...cfg.tools,
        agentToAgent: {
          ...cfg.tools.agentToAgent,
          allow: filteredAllow.length > 0 ? filteredAllow : undefined,
        },
      }
    : cfg.tools;

  return {
    config: {
      ...cfg,
      agents: nextAgentsConfig,
      bindings: filteredBindings.length > 0 ? filteredBindings : undefined,
      tools: nextTools,
    },
    removedBindings: partition.removedRoutes.length,
    removedPins: partition.removedPins.length,
    removedAllow: allow.length - filteredAllow.length,
  };
}
