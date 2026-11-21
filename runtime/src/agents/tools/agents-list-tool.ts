import { Type } from "@sinclair/typebox";
import { hasAgentExecutionKind } from "../../canon/agent-execution-kind.js";
import { loadConfig } from "../../config/config.js";
import { DEFAULT_AGENT_ID, normalizeAgentId, parseAgentSessionKey } from "../../routing/session-key.js";
import type { GatewayAgentHarness } from "../../shared/session-types.js";
import { readHarnessAgentRows, rosterHarnessOf } from "../agent-harness/execution-kind.js";
import { agentProfileRowKey } from "../agent-profiles/store.js";
import { resolveAgentProjectScope, type AgentProjectScopeDependencies } from "../agent-project-scope.js";
import { loadAgentRegistry, type AgentRegistryRecord } from "../agent-registry.js";
import { listAgentIds, resolveAgentConfig } from "../agent-scope.js";
import { systemAgentDispatchBlock } from "../policy/system-agents.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult } from "./common.js";
import { resolveInternalSessionKey, resolveMainSessionAlias } from "./sessions-helpers.js";

const AgentsListToolSchema = Type.Object({
  agentId: Type.Optional(
    Type.String({
      description: "Return only this agent. Use with detail to get one agent's full record.",
    }),
  ),
  detail: Type.Optional(
    Type.Boolean({
      description:
        "Include the full record per agent (capabilities, anti-patterns, search keywords, full strengths, workspace, model, tools, skills). Default false returns the brief roster.",
    }),
  ),
  tools: Type.Optional(
    Type.Boolean({
      description:
        "The agent's resolved tool policy. Large, so pair it with `agentId` rather than requesting it for the whole roster.",
    }),
  ),
  all: Type.Optional(
    Type.Boolean({
      description:
        "List every registered agent on the instance, including agents outside this Project, ignoring dispatch policy. Available to the main agent only. Sandboxed agents are flagged by the `sandbox` field in every listing, not filtered out by it.",
    }),
  ),
});

type AgentListEntry = {
  id: string;
  name: string;
  description: string;
  role?: string;
  domain?: string;
  sandbox: boolean;
  /** False when this agent cannot be started as a teammate or given task
   *  work. Listed anyway so callers can see it exists and why it is not an
   *  option, rather than concluding it is missing. */
  dispatchable: boolean;
  notDispatchableReason?: string;
  /**
   * A harness agent's harness and its settings (`agents/agent-harness/`), the
   * list its page shows; absent for every other agent. Start one with
   * `teammate` start naming it.
   */
  harness?: GatewayAgentHarness;
  detail?: Record<string, unknown>;
  tools?: unknown;
};

/**
 * Why an agent cannot take delegated work, or null when it can.
 *
 * Keyed on identity and sandbox status rather than on the profile card: the
 * card is operator-editable and passthrough's has been seen carrying
 * `role: worker`, which would otherwise advertise the relay as a teammate.
 */
/**
 * Why this agent cannot be given work, or null when it can.
 *
 * READ OFF THE REGISTRATION, so this and the dispatch gate cannot disagree.
 * `isAuthorizedSessionAgent` refuses every imported id centrally, so a roster
 * that called one dispatchable sent a coordinator to a job assignment that
 * refuses -- the exact dead end `agents-list-dispatch-agreement.test.ts` was
 * written for, arriving through the third agent kind its own docstring warned
 * about. The grant's state is deliberately NOT consulted: a roster row is read
 * far more often than a turn is sent, and being remote is the whole reason this
 * surface cannot dispatch, whatever the connection is doing.
 *
 * NOT DISPATCHABLE IS NOT UNREACHABLE. An imported agent runs no session here,
 * so it still takes no job task and cannot be started as a local helper. What
 * it can do is be CONSULTED: the `teammate` tool's remote arm
 * (`team-chat/remote-teammate.ts`) sends to it by `agentId` and its answer
 * wakes the sender. The reason sentence says both halves, because the first
 * half alone sent coordinators away from the one thing that works.
 */
function resolveDispatchBlock(record: AgentRegistryRecord): string | null {
  const systemBlock = systemAgentDispatchBlock(record.agentId);
  if (systemBlock) {
    return systemBlock;
  }
  if (record.sandbox) {
    return "Sandboxed customer-facing agent: runs on a tight exclusive allowlist with no shell or workspace access, so internal work assigned to it fails immediately.";
  }
  if (hasAgentExecutionKind(record.entry.runtime, "a2a")) {
    return "Runs on another instance: it cannot take job tasks or be started as a helper here, and it sees nothing on this instance. It can be consulted: teammate with its agentId sends it a message, and its answer arrives in your chat.";
  }
  return null;
}

export type AgentsListToolDependencies = {
  loadConfig: typeof loadConfig;
  loadAgentRegistry: typeof loadAgentRegistry;
} & AgentProjectScopeDependencies;

/** Everything except the tool policy, which is requested separately: a
 *  resolved allow list runs to hundreds of entries per agent and would
 *  dominate a roster response. */
function buildDetail(record: AgentRegistryRecord): Record<string, unknown> {
  const { entry, profile } = record;
  return {
    capabilities: profile?.capabilities ?? [],
    antiPatterns: profile?.antiPatterns ?? [],
    searchKeywords: profile?.searchKeywords ?? [],
    preloadSkills: profile?.preloadSkills ?? [],
    strengths: profile?.strengths ?? null,
    // Its contact card's (`agents/agent-emoji.ts`), never a profile's copy.
    emoji: record.emoji ?? null,
    // Provisioning, straight off the registration entry. The agent's ROLE.md
    // and AGENTS.md are deliberately not inlined -- read them from `workspace`
    // with the ordinary workspace tools when the personality text is needed.
    workspace: entry.workspace ?? null,
    agentDir: entry.agentDir ?? null,
    model: entry.model ?? null,
    skills: entry.skills ?? [],
    // `sentry` is the current name for what older configs called `heartbeat`.
    sentry: entry.sentry ?? null,
    subagents: entry.subagents ?? null,
  };
}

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
      "The authoritative roster of Arc agents. Lists the agent ids in the current Project, each with a one-line description and a `dispatchable` flag: false means the agent exists but cannot be started as a teammate or given task work (the relay endpoint, sandboxed customer-facing agents), with `notDispatchableReason` saying why. Pass detail for a full record, agentId for one agent, and tools for that agent's tool policy. Call this before concluding that a named agent does not exist.",
    parameters: AgentsListToolSchema,
    execute: async (_id, rawParams) => {
      const params = (rawParams ?? {}) as Record<string, unknown>;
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
      const overrideAgentId = opts?.requesterAgentIdOverride;
      const parsedAgentId = parseAgentSessionKey(requesterInternalKey)?.agentId;
      const requesterAgentId = normalizeAgentId(overrideAgentId ?? parsedAgentId ?? DEFAULT_AGENT_ID);
      // Whether anything actually NAMED the principal. An absent or
      // unparseable session key falls back to DEFAULT_AGENT_ID for ordinary
      // scoping, which is fine for a dispatch roster but must never satisfy a
      // privileged check -- tools-invoke-http takes sessionKey from the
      // request body.
      const principalIdentified = Boolean(overrideAgentId ?? parsedAgentId);
      const isSubagentSession = requesterInternalKey.includes(":subagent:");
      const { projectId, agentIds: projectAgentIds } = resolveAgentProjectScope(
        {
          cfg,
          requesterSessionKey: requesterInternalKey,
          requesterAgentId,
        },
        dependencies,
      );

      const wantAll = params.all === true;
      const wantDetail = params.detail === true;
      const wantTools = params.tools === true;
      const onlyAgentId =
        typeof params.agentId === "string" && params.agentId.trim() ? normalizeAgentId(params.agentId) : null;

      // The instance-wide view is the operator's, not a dispatch surface: it
      // deliberately ignores Project membership and agent-to-agent policy, so
      // it stays with the main agent's own sessions.
      //
      // The subject is the literal main agent, NOT resolveDefaultAgentId:
      // that returns agents[0] when no entry carries `default: true`, and in
      // the default file-per-agent storage mode agents.list is composed sorted
      // by id -- so it resolves to the alphabetically first agent, which would
      // both deny main and hand the instance view to an arbitrary agent.
      if (wantAll && (!principalIdentified || isSubagentSession || requesterAgentId !== DEFAULT_AGENT_ID)) {
        return jsonResult({
          requester: requesterAgentId,
          projectId,
          scope: "project",
          error: "forbidden",
          message:
            "all:true lists every agent on the instance and is available to the main agent's own sessions only. Call agents_list without `all` for the agents you can dispatch to.",
          agents: [],
        });
      }

      const registry = (dependencies.loadAgentRegistry ?? loadAgentRegistry)(cfg);

      const allowAgents =
        resolveAgentConfig(cfg, requesterAgentId)?.subagents?.allowAgents ??
        cfg.agents?.defaults?.subagents?.allowAgents ??
        [];
      const allowAny = allowAgents.some((value) => value.trim() === "*");
      const allowSet = new Set(
        allowAgents.filter((value) => value.trim() && value.trim() !== "*").map((value) => normalizeAgentId(value)),
      );

      const configuredIds = listAgentIds(cfg);
      const configuredIdSet = new Set(configuredIds);

      const allowed = new Set<string>();
      if (wantAll) {
        for (const id of configuredIds) {
          allowed.add(id);
        }
      } else {
        if (configuredIdSet.has(requesterAgentId)) {
          allowed.add(requesterAgentId);
        }
        if (allowAny) {
          for (const id of configuredIds) {
            allowed.add(id);
          }
        } else {
          for (const id of allowSet) {
            if (configuredIdSet.has(id)) {
              allowed.add(id);
            }
          }
        }
      }

      const all = wantAll ? Array.from(allowed) : Array.from(allowed).filter((id) => projectAgentIds.has(id));
      const rest = all.filter((id) => id !== requesterAgentId).toSorted((a, b) => a.localeCompare(b));
      const ordered = all.includes(requesterAgentId) ? [requesterAgentId, ...rest] : rest;
      const selected = onlyAgentId ? ordered.filter((id) => id === onlyAgentId) : ordered;

      const harnessRows = readHarnessAgentRows();
      const agents: AgentListEntry[] = selected.map((id) => {
        const record = registry.get(id);
        const blocked = record ? resolveDispatchBlock(record) : null;
        const listed: AgentListEntry = {
          id,
          name: record?.name ?? id,
          description: record?.brief ?? "",
          sandbox: record?.sandbox ?? false,
          dispatchable: !blocked,
        };
        if (blocked) {
          listed.notDispatchableReason = blocked;
        }
        const harnessRow = harnessRows.get(agentProfileRowKey(id));
        if (harnessRow) {
          listed.harness = rosterHarnessOf(harnessRow);
        }
        if (record?.role) {
          listed.role = record.role;
        }
        if (record?.domain) {
          listed.domain = record.domain;
        }
        if (wantDetail && record) {
          listed.detail = buildDetail(record);
        }
        if (wantTools && record) {
          listed.tools = record.entry.tools ?? null;
        }
        return listed;
      });

      if (onlyAgentId && agents.length === 0) {
        return jsonResult({
          requester: requesterAgentId,
          projectId,
          scope: wantAll ? "instance" : "project",
          error: "not_found",
          // Deliberately ONE message for both "no such agent" and "exists but
          // is out of your scope". Distinguishing them turns agentId into an
          // oracle that enumerates the instance's agent-id namespace one probe
          // at a time.
          message: `No agent "${onlyAgentId}" is available to you in this Project.`,
          agents: [],
        });
      }

      return jsonResult({
        requester: requesterAgentId,
        projectId,
        scope: wantAll ? "instance" : "project",
        // allowAny describes the caller's dispatch policy, so it is meaningful
        // only for the dispatch-scoped listing. Under `all` the returned
        // agents are NOT derived from it and may not be dispatchable at all --
        // reporting it there would read as "you may dispatch to everything
        // listed", which is false.
        ...(wantAll ? {} : { allowAny }),
        agents,
      });
    },
  };
}
