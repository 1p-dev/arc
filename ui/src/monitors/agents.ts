import type { GatewayClient } from "../gateway/client";
import type { SessionInfo } from "../gateway/types";
import { getOrchestrationEventStream } from "../gateway/orchestrationEvents";
import { loadServerConfig } from "../gateway/serverConfigCache";
import { ResourceMonitor } from "./resource-monitor";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface AgentIdentity {
  name?: string;
  theme?: string;
  emoji?: string;
  avatar?: string;
  avatarUrl?: string;
}

export interface AgentProfile {
  agentId: string;
  name: string;
  domain: string;
  role: "worker" | "coordinator" | "orchestrator";
  capabilities: string[];
  strengths: string;
  /** Optional expertise-depth label shown as a pill on the agent card. May be absent. */
  depth?: string;
  /** Clean, user-facing job description seeded at provisioning. May be absent on older runtime agents. */
  description?: string;
  antiPatterns: string[];
  preloadSkills?: string[];
  /** Skills listed in openclaw.json (appear in <available_skills> in the system prompt). */
  provisionSkills?: string[];
  /** Per-agent tools config from openclaw.json. */
  toolsConfig?: {
    profile?: string;
    allow?: string[];
    alsoAllow?: string[];
    deny?: string[];
  } | null;
}

export interface AgentEntry {
  id: string;
  name?: string;
  isDefault: boolean;
  identity?: AgentIdentity;
  model?: string;
  profile?: AgentProfile;
  heartbeat?: {
    enabled: boolean;
    every: string;
    model?: string;
  };
  sessions: {
    count: number;
    recent?: SessionInfo[];
  };
  tags?: string[];
  /** True when this agent has a `sandbox` block in openclaw.json (customer-facing, locked). */
  sandbox?: boolean;
}

export interface ToolsConfig {
  profile?: string;
  allow?: string[];
  alsoAllow?: string[];
  deny?: string[];
}

export interface AgentsState {
  defaultId: string;
  mainKey: string;
  agents: AgentEntry[];
  globalToolsConfig?: ToolsConfig;
}

// ---------------------------------------------------------------------------
// Response shapes from EasyClaw gateway
// ---------------------------------------------------------------------------

interface AgentsListRow {
  id: string;
  name?: string;
  model?: string;
  identity?: AgentIdentity;
}

interface AgentsListPayload {
  defaultId: string;
  mainKey: string;
  agents: AgentsListRow[];
}

interface HealthEventPayload {
  ok?: boolean;
  agents?: Array<{
    agentId: string;
    name?: string;
    isDefault?: boolean;
    heartbeat?: { enabled: boolean; every: string; model?: string };
    sessions?: { count: number; recent?: SessionInfo[] };
  }>;
}

// ---------------------------------------------------------------------------
// Per-agent model persistence (localStorage)
// ---------------------------------------------------------------------------

const MODEL_KEY_PREFIX = "oc:agent-model:";

function readLocalModel(agentId: string): string | undefined {
  try {
    return localStorage.getItem(`${MODEL_KEY_PREFIX}${agentId}`) ?? undefined;
  } catch {
    return undefined;
  }
}

export function writeLocalModel(agentId: string, model: string): void {
  try {
    localStorage.setItem(`${MODEL_KEY_PREFIX}${agentId}`, model);
  } catch {
    // Storage full or unavailable -- ignore.
  }
}

// ---------------------------------------------------------------------------
// AgentsMonitor
// ---------------------------------------------------------------------------

export class AgentsMonitor extends ResourceMonitor<AgentsState> {
  // Subscribe to the orchestration event stream in addition to the base
  // class's WebSocket "health" subscription. `agents.updated` is dispatched
  // through the polled orchestration channel (every ~2.5s), not the live
  // WebSocket, so without this the UI only sees health pings -- which
  // preserve identity from the previous snapshot and never surface a
  // newly-forged agent's fresh avatar URL until a manual reload.
  private orchestrationUnsub: (() => void) | null = null;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;

  override start(gateway: GatewayClient): void {
    super.start(gateway);
    this.orchestrationUnsub?.();
    this.orchestrationUnsub = getOrchestrationEventStream(gateway).subscribe((event) => {
      if (event.type === "agents.updated") {
        this.debouncedRefresh();
      }
    });
  }

  override stop(): void {
    this.orchestrationUnsub?.();
    this.orchestrationUnsub = null;
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    super.stop();
  }

  private debouncedRefresh(): void {
    if (this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.refresh();
    }, 300);
  }

  protected async fetchData(gw: GatewayClient): Promise<AgentsState> {
    const res = await gw.request("agents.list", {});
    if (!res.ok || !res.payload) {
      throw new Error(res.error?.message ?? "agents.list failed");
    }

    const payload = res.payload as AgentsListPayload;

    // Fetch capability profiles and per-agent models (non-blocking)
    let profileMap = new Map<string, AgentProfile>();
    let globalToolsConfig: ToolsConfig | undefined;
    const agentModelMap = new Map<string, string>();
    let agentTagsMap = new Map<string, string[]>();
    let sandboxedIds = new Set<string>();
    try {
      const [profileRes, configPayload, tagsRes, sandboxRes] = await Promise.all([
        gw.request("agents.profiles", {}),
        // Shared (deduped) config snapshot -- fetchConnectedModels fetches the
        // same config.get on connect; routing both through the cache collapses
        // the two ~178 KB round-trips into one.
        loadServerConfig(gw).catch(() => null),
        gw.request("agent-tags.bulk", {}).catch(() => null),
        gw.request("agent.sandbox.list", {}).catch(() => null),
      ]);
      if (sandboxRes && sandboxRes.ok && sandboxRes.payload) {
        const payload = sandboxRes.payload as { sandboxed?: string[] };
        sandboxedIds = new Set(payload.sandboxed ?? []);
      }
      if (profileRes.ok && profileRes.payload) {
        const p = profileRes.payload as { profiles: AgentProfile[]; globalToolsConfig?: ToolsConfig };
        const profiles = p.profiles ?? [];
        profileMap = new Map(profiles.map((pr) => [pr.agentId, pr]));
        globalToolsConfig = p.globalToolsConfig;
      }
      if (configPayload) {
        const cfg = configPayload as {
          config?: {
            agents?: {
              defaults?: { model?: string | { primary?: string } };
              list?: Array<{ id: string; model?: string | { primary?: string; fallbacks?: string[] } }>;
            };
          };
        };
        // Resolve global default primary model
        const defaultsModel = cfg.config?.agents?.defaults?.model;
        const globalPrimary = typeof defaultsModel === "string"
          ? defaultsModel
          : defaultsModel?.primary ?? null;
        // Build per-agent model map (primary only for display)
        for (const entry of cfg.config?.agents?.list ?? []) {
          if (!entry?.id) continue;
          const m = entry.model;
          const primary = typeof m === "string" ? m : m?.primary;
          // Use per-agent primary, fall back to global default
          agentModelMap.set(entry.id, primary ?? globalPrimary ?? "");
        }
        // For agents not in the list, use global default
        if (globalPrimary) {
          for (const row of payload.agents ?? []) {
            if (!agentModelMap.has(row.id)) {
              agentModelMap.set(row.id, globalPrimary);
            }
          }
        }
      }
      if (tagsRes && tagsRes.ok && tagsRes.payload) {
        const tagData = (tagsRes.payload as { agentTags: Record<string, string[]> }).agentTags;
        agentTagsMap = new Map(Object.entries(tagData));
      }
    } catch {
      // Plugin or config may not be available -- continue gracefully.
    }

    const httpBase = gw.httpBaseUrl;

    const agents: AgentEntry[] = (payload.agents ?? []).map((row) => ({
      id: row.id,
      name: row.name ?? row.identity?.name,
      isDefault: row.id === payload.defaultId,
      identity: row.identity
        ? {
            ...row.identity,
            avatarUrl:
              row.identity.avatarUrl?.startsWith("/") && httpBase
                ? `${httpBase}${row.identity.avatarUrl}`
                : row.identity.avatarUrl,
          }
        : row.identity,
      model: row.model ?? agentModelMap.get(row.id) ?? readLocalModel(row.id),
      profile: profileMap.get(row.id),
      sessions: { count: 0 },
      tags: agentTagsMap.get(row.id) ?? [],
      sandbox: sandboxedIds.has(row.id),
    }));

    // Merge session counts from the health snapshot if available
    const snapshot = gw.snapshot;
    if (snapshot?.health?.agents) {
      const healthMap = new Map(
        snapshot.health.agents.map((a) => [a.agentId, a]),
      );
      for (const agent of agents) {
        const health = healthMap.get(agent.id);
        if (health) {
          agent.sessions = health.sessions;
          agent.heartbeat = health.heartbeat;
        }
      }
    }

    return {
      defaultId: payload.defaultId,
      mainKey: payload.mainKey,
      agents,
      globalToolsConfig,
    };
  }

  protected eventNames(): string[] {
    return ["health"];
  }

  protected applyEvent(
    current: AgentsState | null,
    _event: string,
    payload: unknown,
  ): AgentsState | null {
    const health = payload as HealthEventPayload | undefined;
    if (!health?.agents) return null;

    // Build updated entries from the health event, preserving identity
    // data from the last full fetch (health events don't include identity).
    const existingById = new Map(
      (current?.agents ?? []).map((a) => [a.id, a]),
    );

    const agents: AgentEntry[] = health.agents.map((ha) => {
      const existing = existingById.get(ha.agentId);
      return {
        id: ha.agentId,
        name: ha.name ?? existing?.name,
        isDefault: ha.isDefault ?? existing?.isDefault ?? false,
        identity: existing?.identity,
        model: existing?.model ?? readLocalModel(ha.agentId),
        profile: existing?.profile,
        heartbeat: ha.heartbeat ?? existing?.heartbeat,
        sessions: ha.sessions ?? existing?.sessions ?? { count: 0 },
        tags: existing?.tags ?? [],
      };
    });

    return {
      defaultId: current?.defaultId ?? agents.find((a) => a.isDefault)?.id ?? "",
      mainKey: current?.mainKey ?? "",
      agents,
      globalToolsConfig: current?.globalToolsConfig,
    };
  }
}
