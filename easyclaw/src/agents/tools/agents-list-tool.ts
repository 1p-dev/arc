import { Type } from "@sinclair/typebox";
import { loadConfig } from "../../config/config.js";
import { getSessionProjectId, projectMembershipSet } from "../../projects/store.js";
import {
  DEFAULT_AGENT_ID,
  normalizeAgentId,
  parseAgentSessionKey,
} from "../../routing/session-key.js";
import { resolveAgentConfig } from "../agent-scope.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult } from "./common.js";
import { resolveInternalSessionKey, resolveMainSessionAlias } from "./sessions-helpers.js";

const AgentsListToolSchema = Type.Object({});

type AgentListEntry = {
  id: string;
  name?: string;
  configured: boolean;
};

export type AgentsListToolDependencies = {
  loadConfig: typeof loadConfig;
  getSessionProjectId: typeof getSessionProjectId;
  projectMembershipSet: typeof projectMembershipSet;
};

export function createAgentsListTool(
  opts?: {
    agentSessionKey?: string;
    /** Explicit agent ID override for cron/hook sessions. */
    requesterAgentIdOverride?: string;
  },
  dependencies: Partial<AgentsListToolDependencies> = {},
): AnyAgentTool {
  return {
    label: "Agents",
    name: "agents_list",
    description:
      'List agent ids in the current Project that you can target with `sessions_spawn` when `runtime="subagent"` (based on Project membership and subagent allowlists).',
    parameters: AgentsListToolSchema,
    execute: async () => {
      const cfg = (dependencies.loadConfig ?? loadConfig)();
      const { mainKey, alias } = resolveMainSessionAlias(cfg);
      const requesterInternalKey =
        typeof opts?.agentSessionKey === "string" && opts.agentSessionKey.trim()
          ? resolveInternalSessionKey({
              key: opts.agentSessionKey,
              alias,
              mainKey,
            })
          : alias;
      const requesterAgentId = normalizeAgentId(
        opts?.requesterAgentIdOverride ??
          parseAgentSessionKey(requesterInternalKey)?.agentId ??
          DEFAULT_AGENT_ID,
      );
      const projectId = (dependencies.getSessionProjectId ?? getSessionProjectId)(
        requesterInternalKey,
      );
      const projectAgentIds = new Set(
        Array.from(
          (dependencies.projectMembershipSet ?? projectMembershipSet)(projectId, "agent"),
        ).map((id) => normalizeAgentId(id)),
      );

      const allowAgents =
        resolveAgentConfig(cfg, requesterAgentId)?.subagents?.allowAgents ??
        cfg.agents?.defaults?.subagents?.allowAgents ??
        [];
      const allowAny = allowAgents.some((value) => value.trim() === "*");
      const allowSet = new Set(
        allowAgents
          .filter((value) => value.trim() && value.trim() !== "*")
          .map((value) => normalizeAgentId(value)),
      );

      const configuredAgents = Array.isArray(cfg.agents?.list) ? cfg.agents?.list : [];
      const configuredIds = configuredAgents.map((entry) => normalizeAgentId(entry.id));
      const configuredNameMap = new Map<string, string>();
      for (const entry of configuredAgents) {
        const name = entry?.name?.trim() ?? "";
        if (!name) {
          continue;
        }
        configuredNameMap.set(normalizeAgentId(entry.id), name);
      }

      const allowed = new Set<string>();
      allowed.add(requesterAgentId);
      if (allowAny) {
        for (const id of configuredIds) {
          allowed.add(id);
        }
      } else {
        for (const id of allowSet) {
          allowed.add(id);
        }
      }

      const all = Array.from(allowed).filter((id) => projectAgentIds.has(id));
      const rest = all
        .filter((id) => id !== requesterAgentId)
        .toSorted((a, b) => a.localeCompare(b));
      const ordered = all.includes(requesterAgentId) ? [requesterAgentId, ...rest] : rest;
      const agents: AgentListEntry[] = ordered.map((id) => ({
        id,
        name: configuredNameMap.get(id),
        configured: configuredIds.includes(id),
      }));

      return jsonResult({
        requester: requesterAgentId,
        projectId,
        allowAny,
        agents,
      });
    },
  };
}
