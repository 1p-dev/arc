import { type AgentExecutionKind, isAgentExecutionKind } from "../lib/agentExecutionKind";
import { type AgentHarness, readAgentHarness, rememberHarnessAgents } from "../lib/harness-agents";
import type { GatewayClient } from "../gateway/client";
import { onContactsChanged } from "../gateway/contactsApi";
import type { SessionInfo } from "../gateway/types";
import { getOrchestrationEventStream } from "../gateway/orchestrationEvents";
import type { RoutingTable } from "../gateway/routing";
import { resolveAgentDisplayModel } from "../gateway/routingDisplay";
import { ResourceMonitor } from "./resource-monitor";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * How an agent looks: its picture, emoji and theme. Never its name, which is
 * the row's own `name`. The name, picture and emoji are read from the agent's
 * contact card by the runtime (operator rulings, 2026-10-27); the theme stays
 * on the registration.
 */
export interface AgentIdentity {
  theme?: string;
  emoji?: string;
  /**
   * The agent's picture, a bare path this instance serves (the card's).
   * Absent when it has none: the face is then generated (`lib/agentAvatar`).
   */
  avatarUrl?: string;
}

/**
 * The roster projection `agents.profiles` returns by default: what the agent
 * picker, the home grid and the agents page read for every agent. The full
 * card (capabilities, anti-patterns, skills lists, the per-agent tools config)
 * is detail the runtime ships only on `detail: true`; nothing in the UI reads
 * it today, so the monitor never asks for it.
 */
export interface AgentProfile {
  agentId: string;
  name: string;
  domain: string;
  role: "worker" | "coordinator" | "orchestrator";
  strengths: string;
  /** Clean, user-facing job description seeded at provisioning. May be absent on older runtime agents. */
  description?: string;
  /** The agent entry's model override, when it carries one. */
  model?: string;
  emoji?: string;
}

export interface AgentEntry {
  id: string;
  /**
   * The agent's one name, as `agents.list` resolved it: its contact card's,
   * else the default or the id. Absent only on a placeholder row a health ping
   * made before the roster answered.
   */
  name?: string;
  /**
   * The id of the agent's own contact card, local or imported, where its name,
   * picture and emoji live. A `contacts.changed` naming it is a rename or a new
   * face to pick up, and the agent's page links to it.
   */
  contactId?: string;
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
  /** True when this agent has a `sandbox` block in 1p.json (customer-facing, locked). */
  sandbox?: boolean;
  /**
   * How the agent's turns are executed, as the gateway reported it.
   *
   * Undefined in three cases, and all three mean the same thing to a reader:
   * the gateway named a kind this build does not know, the gateway could not
   * classify the id at all, or this row came from a health ping rather than
   * from the roster. A row with no value must not be shown or treated as a
   * local agent -- ask `agentRunsLocally`, never `!isRemoteAgent`.
   */
  executionKind?: AgentExecutionKind;
  /**
   * A harness agent's harness and its settings (`lib/harness-agents.ts`);
   * absent for every other agent. Its `executionKind` is then `acp`.
   */
  harness?: AgentHarness;
  /**
   * Plain notice for an agent whose stored harness this image no longer runs
   * (e.g. Gemini CLI, D-1215); absent for every other agent.
   */
  unavailableHarnessNotice?: string;
}

export interface AgentsState {
  defaultId: string;
  mainKey: string;
  agents: AgentEntry[];
}

// ---------------------------------------------------------------------------
// Response shapes from Player One runtime
// ---------------------------------------------------------------------------

/** A row of `agents.list` (the runtime's `GatewayAgentRow`). */
interface AgentsListRow {
  id: string;
  /** Always sent: the agent's resolved name. */
  name: string;
  model?: string;
  identity?: AgentIdentity;
  /** The agent's contact card. */
  contactId?: string;
  executionKind?: string;
  harness?: unknown;
  unavailableHarnessNotice?: string;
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
  // An agent's name, picture and emoji live on its contact card, so a rename or
  // a new picture on the Contacts page (or by an agent) arrives as
  // `contacts.changed` naming the card, and the roster is read again to pick it up.
  private contactsUnsub: (() => void) | null = null;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Ids a health ping named that the last full fetch had never described.
   *
   * A health event carries session counts and heartbeats and no roster facts at
   * all, so the row it produces for an unknown id has no execution kind, no
   * identity and no tags. The row still appears -- an agent the runtime is
   * plainly running should not be missing from the page -- but it is a placeholder
   * for an answer, so one full fetch is asked for and the authoritative row
   * replaces it. Remembering which ids were asked about is what keeps that from
   * becoming a refetch on every ping: health repeats itself every few seconds,
   * and an id the roster genuinely never lists would otherwise poll for ever.
   */
  private awaitingRoster = new Set<string>();

  override start(gateway: GatewayClient): void {
    super.start(gateway);
    this.orchestrationUnsub?.();
    this.orchestrationUnsub = getOrchestrationEventStream(gateway).subscribe((event) => {
      if (event.type === "agents.updated") {
        this.debouncedRefresh();
      }
    });
    this.contactsUnsub?.();
    this.contactsUnsub = onContactsChanged(gateway, (ids) => {
      const agents = this.data?.agents ?? [];
      if (agents.some((agent) => agent.contactId !== undefined && ids.has(agent.contactId))) {
        this.debouncedRefresh();
      }
    });
  }

  override stop(): void {
    this.orchestrationUnsub?.();
    this.orchestrationUnsub = null;
    this.contactsUnsub?.();
    this.contactsUnsub = null;
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    this.awaitingRoster.clear();
    super.stop();
  }

  /** A fetch that describes an id answers the question a health ping raised. */
  protected override onDataLoaded(data: AgentsState): void {
    for (const agent of data.agents) {
      this.awaitingRoster.delete(agent.id);
    }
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

    // Fetch capability profiles and per-agent display models (non-blocking).
    // Routing is the model authority; the legacy agents.* config fields are no
    // longer read after migration.
    let profileMap = new Map<string, AgentProfile>();
    const agentModelMap = new Map<string, string>();
    let agentTagsMap = new Map<string, string[]>();
    let sandboxedIds = new Set<string>();
    try {
      const [profileRes, routingRes, tagsRes, sandboxRes] = await Promise.all([
        gw.request("agents.profiles", {}),
        gw.request("routing.get", {}).catch(() => null),
        gw.request("agent-tags.bulk", {}).catch(() => null),
        gw.request("agent.sandbox.list", {}).catch(() => null),
      ]);
      if (sandboxRes && sandboxRes.ok && sandboxRes.payload) {
        const payload = sandboxRes.payload as { sandboxed?: string[] };
        sandboxedIds = new Set(payload.sandboxed ?? []);
      }
      if (profileRes.ok && profileRes.payload) {
        const p = profileRes.payload as { profiles: AgentProfile[] };
        const profiles = p.profiles ?? [];
        profileMap = new Map(profiles.map((pr) => [pr.agentId, pr]));
      }
      if (routingRes?.ok && routingRes.payload) {
        const table = (routingRes.payload as { table?: RoutingTable }).table ?? {};
        for (const row of payload.agents ?? []) {
          const model = resolveAgentDisplayModel(table, row.id);
          if (model) agentModelMap.set(row.id, model);
        }
      }
      if (tagsRes && tagsRes.ok && tagsRes.payload) {
        const tagData = (tagsRes.payload as { agentTags: Record<string, string[]> }).agentTags;
        agentTagsMap = new Map(Object.entries(tagData));
      }
    } catch {
      // Optional plugin surfaces may not be available -- continue gracefully.
    }

    const agents: AgentEntry[] = (payload.agents ?? []).map((row) => {
      const harness = readAgentHarness(row.harness);
      return {
      id: row.id,
      name: row.name,
      ...(row.contactId ? { contactId: row.contactId } : {}),
      isDefault: row.id === payload.defaultId,
      // The path as the runtime gave it: `resolveAvatarRef` makes it a URL
      // where it is drawn, and nowhere earlier.
      identity: row.identity,
      model: row.model ?? agentModelMap.get(row.id) ?? readLocalModel(row.id),
      profile: profileMap.get(row.id),
      sessions: { count: 0 },
      tags: agentTagsMap.get(row.id) ?? [],
      sandbox: sandboxedIds.has(row.id),
      executionKind: isAgentExecutionKind(row.executionKind) ? row.executionKind : undefined,
      ...(harness ? { harness } : {}),
      ...(typeof row.unavailableHarnessNotice === "string" && row.unavailableHarnessNotice
        ? { unavailableHarnessNotice: row.unavailableHarnessNotice }
        : {}),
      };
    });
    rememberHarnessAgents(agents);

    // Merge session counts from the health snapshot if available. The client
    // keeps it at the newest health broadcast, not the one from connect.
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

    // Spread what the last full fetch knew, then override only the fields a
    // health event actually carries. Listing the survivors by hand meant every
    // field added to AgentEntry had to be remembered here too, and `sandbox`
    // was not: a health ping arrives every few seconds, so the sandbox locks
    // vanished from the agents page within moments of loading it and came back
    // only on the next full refresh.
    const agents: AgentEntry[] = health.agents.map((ha) => {
      const existing = existingById.get(ha.agentId);
      return {
        ...existing,
        id: ha.agentId,
        name: ha.name ?? existing?.name,
        isDefault: ha.isDefault ?? existing?.isDefault ?? false,
        model: existing?.model ?? readLocalModel(ha.agentId),
        heartbeat: ha.heartbeat ?? existing?.heartbeat,
        sessions: ha.sessions ?? existing?.sessions ?? { count: 0 },
        tags: existing?.tags ?? [],
      };
    });

    // The rows above that had no `existing` are inventions of this event: they
    // carry whatever health sent and nothing the roster owns, including the
    // execution kind that decides whether the page may offer local controls.
    // They must not be the last word, so the roster is asked once per id. Only
    // after a real fetch has answered, because before that there is no "the
    // last fetch did not know" -- there is no last fetch.
    if (current) {
      let unanswered = false;
      for (const ha of health.agents) {
        if (!existingById.has(ha.agentId) && !this.awaitingRoster.has(ha.agentId)) {
          this.awaitingRoster.add(ha.agentId);
          unanswered = true;
        }
      }
      if (unanswered) {
        this.debouncedRefresh();
      }
    }

    return {
      defaultId: current?.defaultId ?? agents.find((a) => a.isDefault)?.id ?? "",
      mainKey: current?.mainKey ?? "",
      agents,
    };
  }
}
