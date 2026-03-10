import type { GatewayClient } from "../gateway/client";
import type { SessionInfo } from "../gateway/types";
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
// Response shapes from OpenClaw gateway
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
  protected async fetchData(gw: GatewayClient): Promise<AgentsState> {
    const res = await gw.request("agents.list", {});
    if (!res.ok || !res.payload) {
      throw new Error(res.error?.message ?? "agents.list failed");
    }

    const payload = res.payload as AgentsListPayload;

    // Fetch capability profiles (non-blocking -- missing profiles are fine)
    let profileMap = new Map<string, AgentProfile>();
    let globalToolsConfig: ToolsConfig | undefined;
    try {
      const profileRes = await gw.request("agents.profiles", {});
      if (profileRes.ok && profileRes.payload) {
        const p = profileRes.payload as { profiles: AgentProfile[]; globalToolsConfig?: ToolsConfig };
        const profiles = p.profiles ?? [];
        profileMap = new Map(profiles.map((pr) => [pr.agentId, pr]));
        globalToolsConfig = p.globalToolsConfig;
      }
    } catch {
      // Plugin may not be deployed yet -- continue without profiles.
    }

    const agents: AgentEntry[] = (payload.agents ?? []).map((row) => ({
      id: row.id,
      name: row.name ?? row.identity?.name,
      isDefault: row.id === payload.defaultId,
      identity: row.identity,
      model: row.model ?? readLocalModel(row.id),
      profile: profileMap.get(row.id),
      sessions: { count: 0 },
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
