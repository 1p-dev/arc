import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { GatewayClient } from "../gateway/client";
import { GatewayContext } from "../gateway/store";
import { useContext } from "react";
import type { ResourceMonitor } from "./resource-monitor";
import type { AgentEntry, AgentsState } from "./agents";
import type { SkillEntry, SkillsState } from "./skills";
import type { MemorySystemRow, MemorySystemsState } from "./memory-systems";
import type { SystemResourcesState } from "./system-resources";
import { agentsMonitor, skillsMonitor, memorySystemsMonitor, systemResourcesMonitor } from "./instances";
import { useOrchestrationEvents } from "../gateway/useOrchestrationEvents";
import { getOrchestrationEventStream, type OrchestrationEvent } from "../gateway/orchestrationEvents";
import { createSessionGroupRefresher, sessionGroupEventVerdict } from "./sessionGroupEvents";
import {
  getModelCatalogRevision,
  subscribeModelCatalogRevision,
} from "../gateway/modelCatalogRevision";
import type { AccountKind } from "../lib/accountKind";
import type { AccountUsesView } from "../lib/accountUse";
import type { CoveredAccount } from "../lib/coveredAccounts";
import type { ModelAvailabilityInfo, ModelAvailabilityVerdict } from "../lib/modelAvailability";
import type { ModelServedByInfo, ModelServingRefusalInfo } from "../lib/modelServedBy";
import type { ModelNotRoutable } from "../lib/notRoutable";

// ---------------------------------------------------------------------------
// Generic hook -- works with any ResourceMonitor<T>
// ---------------------------------------------------------------------------

export interface MonitorSnapshot<T> {
  data: T | null;
  loading: boolean;
  error: string | null;
}

export function useMonitor<T>(monitor: ResourceMonitor<T>): MonitorSnapshot<T> {
  const [snapshot, setSnapshot] = useState<MonitorSnapshot<T>>({
    data: monitor.data,
    loading: monitor.loading,
    error: monitor.error,
  });

  useEffect(() => {
    const sync = () =>
      setSnapshot({
        data: monitor.data,
        loading: monitor.loading,
        error: monitor.error,
      });

    const unsubChange = monitor.on("change", sync);
    const unsubError = monitor.on("error", sync);

    // Sync in case state changed between render and effect
    sync();

    return () => { unsubChange(); unsubError(); };
  }, [monitor]);

  return snapshot;
}

// ---------------------------------------------------------------------------
// Agents convenience hooks
// ---------------------------------------------------------------------------

export function useAgentsMonitor(): MonitorSnapshot<AgentsState> {
  return useMonitor(agentsMonitor);
}

export function useAgentList(): AgentEntry[] {
  const { data } = useAgentsMonitor();
  return data?.agents ?? [];
}

// ---------------------------------------------------------------------------
// Skills convenience hooks
// ---------------------------------------------------------------------------

// The skills list is consumed only by the Skills page, AgentDetail, and
// PromptTab -- never the home/new-chat route. So the SkillsMonitor is started
// LAZILY on first use rather than at app boot, which keeps its ~205 KB
// skills.status response off every other route's initial load. Once a skill
// surface mounts it stays live for the session (the monitor handles its own
// reconnect refresh); start() is guarded so concurrent/repeat mounts don't
// re-trigger it (start() resets + refetches).
let skillsMonitorStarted = false;

export function useSkillsMonitor(): MonitorSnapshot<SkillsState> {
  const gw = useContext(GatewayContext);
  useEffect(() => {
    if (!skillsMonitorStarted) {
      skillsMonitorStarted = true;
      skillsMonitor.start(gw);
    }
  }, [gw]);
  return useMonitor(skillsMonitor);
}

export function useSkillList(): SkillEntry[] {
  const { data } = useSkillsMonitor();
  return data?.skills ?? [];
}

/** Where an agent declares a skill name (the runtime's `DeclaredSkillSource`). */
export type DeclaredSkillSource = "force-loaded" | "hinted" | "skills" | "preloadSkills";

/** A skill name the agent declares that the runtime resolves to nothing. */
export interface UnresolvedSkill {
  name: string;
  declaredIn: DeclaredSkillSource[];
}

/**
 * Resolve one agent's effective skill list in the selected project context,
 * with the names it declares that exist nowhere. The runtime decides which
 * those are; this only reads its answer.
 */
export async function listAgentSkillStatus(
  gateway: GatewayClient,
  agentId: string,
  projectId?: string,
): Promise<{ skills: SkillEntry[]; unresolved: UnresolvedSkill[] }> {
  const response = await gateway.request("skills.status", {
    agentId,
    ...(projectId ? { projectId } : {}),
  });
  if (!response.ok || !response.payload) {
    throw new Error(response.error?.message ?? "skills.status failed");
  }
  const payload = response.payload as { skills?: SkillEntry[]; unresolved?: UnresolvedSkill[] };
  return { skills: payload.skills ?? [], unresolved: payload.unresolved ?? [] };
}

/** Resolve one agent's effective skill list in the selected project context. */
export async function listAgentSkills(
  gateway: GatewayClient,
  agentId: string,
  projectId?: string,
): Promise<SkillEntry[]> {
  return (await listAgentSkillStatus(gateway, agentId, projectId)).skills;
}

/**
 * Resolve one agent's skills without exposing rows from a previous project
 * scope. `skills` is null until the current scope answers; `failed` separates
 * "the lookup broke" from "this agent has no skills", so a caller can fall back
 * instead of rendering an empty roster over an error.
 */
export function useScopedAgentSkillList(
  gateway: GatewayClient,
  agentId: string,
  projectId: string | undefined,
  enabled: boolean,
  refreshKey: string,
): { skills: SkillEntry[] | null; failed: boolean; unresolved: UnresolvedSkill[] } {
  const scopeKey = enabled
    ? JSON.stringify([agentId, projectId ?? null])
    : null;
  const [result, setResult] = useState<{
    scopeKey: string;
    skills: SkillEntry[] | null;
    unresolved: UnresolvedSkill[];
  } | null>(null);

  if (!enabled && result !== null) setResult(null);

  useEffect(() => {
    if (scopeKey === null) return;
    let cancelled = false;
    void listAgentSkillStatus(gateway, agentId, projectId)
      .then(({ skills, unresolved }) => {
        if (!cancelled) setResult({ scopeKey, skills, unresolved });
      })
      .catch(() => {
        if (!cancelled) setResult({ scopeKey, skills: null, unresolved: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [agentId, gateway, projectId, refreshKey, scopeKey]);

  const settled = scopeKey !== null && result?.scopeKey === scopeKey;
  return {
    skills: settled ? result.skills : null,
    failed: settled && result.skills === null,
    unresolved: settled ? result.unresolved : [],
  };
}

// ---------------------------------------------------------------------------
// Memory systems convenience hooks
// ---------------------------------------------------------------------------

// memory_systems.list is consumed only by the Memories page, so -- like the
// skills monitor -- start it LAZILY on first use rather than at app boot, which
// keeps its ~13 KB response off every other route's initial load.
let memorySystemsMonitorStarted = false;

export function useMemorySystemsMonitor(): MonitorSnapshot<MemorySystemsState> {
  const gw = useContext(GatewayContext);
  useEffect(() => {
    if (!memorySystemsMonitorStarted) {
      memorySystemsMonitorStarted = true;
      memorySystemsMonitor.start(gw);
    }
  }, [gw]);
  return useMonitor(memorySystemsMonitor);
}

export function useMemorySystemList(): MemorySystemRow[] {
  const { data } = useMemorySystemsMonitor();
  return data?.systems ?? [];
}

// ---------------------------------------------------------------------------
// System resources convenience hook
// ---------------------------------------------------------------------------

// Like the skills monitor, started LAZILY on first use (topbar chip / System
// page mount) -- but ALSO capability-gated: `system.resources.status` only
// exists on runtimes that ship the resource sampler, so against an older
// runtime the monitor never starts, the chip renders null, and no failed RPCs
// are issued. The gate re-checks on every status flip because `features` is
// only populated after hello-ok.
let systemResourcesMonitorStarted = false;

// ONE shared 15s polling loop for ALL useSystemResources consumers. The topbar
// chip, the pressure banner and the System page each mount the hook; a loop per
// consumer would multiply the status RPC rate (two always-mounted consumers =
// one call every 7.5s instead of 15s). Refcounted: the first mounted consumer
// starts the loop, the last unmount stops it. Suspends while the tab is hidden
// and refreshes immediately on refocus, mirroring useVisiblePolling. The
// pressure broadcast only fires on state FLIPS, so without this poll the
// numbers would freeze at the connect-time snapshot; refresh() is a no-op
// while disconnected or before the monitor starts.
const SYSTEM_RESOURCES_POLL_MS = 15_000;
let systemResourcesPollRefs = 0;
let stopSystemResourcesPoll: (() => void) | null = null;

function startSystemResourcesPollLoop(): () => void {
  let interval: ReturnType<typeof setInterval> | null = null;
  const tick = () => {
    if (systemResourcesMonitorStarted) void systemResourcesMonitor.refresh();
  };
  const stopInterval = () => {
    if (interval) {
      clearInterval(interval);
      interval = null;
    }
  };
  const startInterval = () => {
    if (!interval && document.visibilityState === "visible") {
      interval = setInterval(tick, SYSTEM_RESOURCES_POLL_MS);
    }
  };
  const onVisibility = () => {
    if (document.visibilityState === "hidden") {
      stopInterval();
    } else {
      tick();
      startInterval();
    }
  };
  document.addEventListener("visibilitychange", onVisibility);
  startInterval();
  return () => {
    document.removeEventListener("visibilitychange", onVisibility);
    stopInterval();
  };
}

export function useSystemResources(): MonitorSnapshot<SystemResourcesState> {
  const gw = useContext(GatewayContext);

  useEffect(() => {
    const maybeStart = () => {
      if (systemResourcesMonitorStarted) return;
      if (gw.status !== "connected") return;
      if (!(gw.features?.methods ?? []).includes("system.resources.status")) return;
      systemResourcesMonitorStarted = true;
      systemResourcesMonitor.start(gw);
    };
    maybeStart();
    return gw.onStatus(maybeStart);
  }, [gw]);

  useEffect(() => {
    systemResourcesPollRefs += 1;
    if (systemResourcesPollRefs === 1) {
      stopSystemResourcesPoll = startSystemResourcesPollLoop();
    }
    return () => {
      systemResourcesPollRefs -= 1;
      if (systemResourcesPollRefs === 0) {
        stopSystemResourcesPoll?.();
        stopSystemResourcesPoll = null;
      }
    };
  }, []);

  return useMonitor(systemResourcesMonitor);
}

/** Refresh through the existing shared monitor; this never creates another poll loop. */
export async function refreshSystemResources(options?: { disk?: boolean }): Promise<void> {
  if (systemResourcesMonitorStarted) {
    await (options?.disk
      ? systemResourcesMonitor.refreshDisk()
      : systemResourcesMonitor.refresh());
  }
}

// ---------------------------------------------------------------------------
// Agent mutations (on-demand, not continuous)
// ---------------------------------------------------------------------------

export async function updateAgent(
  gw: GatewayClient,
  agentId: string,
  opts: { model?: string; name?: string; avatar?: string },
): Promise<void> {
  const res = await gw.request("agents.update", { agentId, ...opts });
  if (!res.ok) {
    throw new Error(res.error?.message ?? "agents.update failed");
  }
  await agentsMonitor.refresh();
}

// ---------------------------------------------------------------------------
// Agent tool configuration (groups + per-agent overrides)
// ---------------------------------------------------------------------------

export interface ResolvedToolConfig {
  profile?: string;
  /** Exclusive allowlist (support/engram groups). Replaces the surface. */
  allow?: string[];
  alsoAllow?: string[];
  deny?: string[];
}

export interface AgentToolsState {
  agentId: string;
  agentProfile?: string;
  /** Why its type cannot be changed ("it is sandboxed, ..."); absent when it can. */
  typeFixedBecause?: string;
  stored: boolean;
  policySource: "operator-override" | "role-default" | "agent-config";
  group: string | null;
  alsoAllow: string[];
  deny: string[];
  /** The names in `deny` the operator denied although the agent's type denies them too. */
  operatorDeny?: string[];
  resolved: ResolvedToolConfig;
  current: ResolvedToolConfig;
}

export interface ToolGroupInfo {
  id: string;
  label: string;
  description: string;
  notes?: string;
  template: ResolvedToolConfig;
}

export interface ToolInfo {
  name: string;
  label: string | null;
  description: string;
  source: "plugin" | "player-one";
}

/**
 * One Player One profile and the CORE tools it grants (#729).
 *
 * A group template carries plugin tools; `exec`, `read`, `memory_search` and
 * the rest of the core surface arrive from the profile the template names, and
 * a dozen of them appear in no template at all. Without this the Tools tab
 * cannot tell which tools an agent can actually call, which is why its deny
 * picker used to refuse to tick them.
 *
 * Optional: a gateway older than this UI does not send it, and the tab must
 * degrade to the pre-#729 group-template view rather than crash.
 */
export interface ToolProfileInfo {
  id: string;
  label: string;
  tools: string[];
}

/** An agent type the picker offers beside the groups, with the lists it puts on an agent. */
export interface AgentTypeInfo {
  id: string;
  label: string;
  /** "a coding agent", as a sentence names it. */
  noun: string;
  description: string;
  group: string;
  alsoAllow: string[];
  deny: string[];
}

export interface ToolCatalogue {
  groups: ToolGroupInfo[];
  types?: AgentTypeInfo[];
  profiles?: ToolProfileInfo[];
  tools: ToolInfo[];
}

export async function getAgentTools(
  gw: GatewayClient,
  agentId: string,
): Promise<AgentToolsState> {
  const res = await gw.request("agent.tools.get", { agentId });
  if (!res.ok || !res.payload) {
    const payload = res.payload as { error?: unknown; message?: unknown } | undefined;
    if (payload?.error === "unknown_agent") {
      throw new Error(`Agent "${agentId}" was not found. It may have been deleted.`);
    }
    throw new Error(
      (typeof payload?.message === "string" ? payload.message : null)
      ?? res.error?.message
      ?? "Could not load tool configuration.",
    );
  }
  return res.payload as AgentToolsState;
}

export async function setAgentTools(
  gw: GatewayClient,
  agentId: string,
  opts: {
    /** The tool group, or `profile` for a change of the agent's type. */
    group?: string;
    profile?: string;
    alsoAllow?: string[];
    deny?: string[];
    /** Which of `deny` are the operator's own, sent on a type change or when editing/leaving a coding agent. */
    operatorDeny?: string[];
    replaceAgentPolicy?: boolean;
  },
): Promise<AgentToolsState> {
  const res = await gw.request("agent.tools.set", { agentId, ...opts });
  if (!res.ok || !res.payload) {
    // A refusal's sentence is in the payload; the frame's error is the dispatcher's.
    const message = (res.payload as { message?: unknown } | undefined)?.message;
    throw new Error(typeof message === "string" ? message : (res.error?.message ?? "agent.tools.set failed"));
  }
  await agentsMonitor.refresh();
  return res.payload as AgentToolsState;
}

export async function clearAgentTools(
  gw: GatewayClient,
  agentId: string,
): Promise<void> {
  const res = await gw.request("agent.tools.set", { agentId, clear: true });
  if (!res.ok) {
    throw new Error(res.error?.message ?? "agent.tools.set clear failed");
  }
  await agentsMonitor.refresh();
}

/** One place a tool name was found: which store, and which list in it (#658). */
export interface StaleToolNameOccurrence {
  store: "override" | "config";
  list: string;
}

export interface StaleToolNameAgent {
  agentId: string;
  group: string | null;
  policySource: "operator-override" | "role-default" | "agent-config";
  occurrences: StaleToolNameOccurrence[];
  /** The name is emitted by the agent's group template or its dynamic tools:
   *  removing it from config would not survive the next provisioning sweep. */
  restoredByResolution: boolean;
  restoredFrom?: "group-template" | "dynamic-tool";
}

export interface StaleToolNamePreview {
  name: string;
  classification: "registered" | "alias" | "unknown";
  aliasOf?: string;
  agents: StaleToolNameAgent[];
  agentCount: number;
  occurrenceCount: number;
  removableCount: number;
}

export interface StaleToolNameResult {
  name: string;
  matched: number;
  removed: Array<{ agentId: string; occurrences: StaleToolNameOccurrence[] }>;
  skipped: Array<{ agentId: string; reason: string; group?: string | null }>;
  failed: Array<{ agentId: string; message: string }>;
}

function staleToolNameError(
  res: { ok: boolean; payload?: unknown; error?: { message?: string } },
  fallback: string,
): Error {
  const payload = res.payload as { error?: unknown } | undefined;
  if (payload?.error === "missing_tool_name") {
    return new Error("Type the tool name to look for.");
  }
  return new Error(res.error?.message ?? fallback);
}

/** Every agent and list carrying one tool name, across both policy stores. */
export async function previewStaleToolName(
  gw: GatewayClient,
  name: string,
): Promise<StaleToolNamePreview> {
  const res = await gw.request("agent.tools.staleName.preview", { name });
  if (!res.ok || !res.payload) {
    throw staleToolNameError(res, "Could not look for that tool name.");
  }
  return res.payload as StaleToolNamePreview;
}

/** Take that name out of every agent that carries it. */
export async function removeStaleToolName(
  gw: GatewayClient,
  name: string,
): Promise<StaleToolNameResult> {
  const res = await gw.request("agent.tools.staleName.remove", { name });
  if (!res.ok || !res.payload) {
    throw staleToolNameError(res, "Could not remove that tool name.");
  }
  await agentsMonitor.refresh();
  return res.payload as StaleToolNameResult;
}

export function useToolCatalogue(): {
  catalogue: ToolCatalogue | null;
  loading: boolean;
  error: string | null;
} {
  const gw = useContext(GatewayContext);
  const [catalogue, setCatalogue] = useState<ToolCatalogue | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      if (gw.status !== "connected") return;
      setLoading(true);
      setError(null);
      try {
        const res = await gw.request("agent.tools.catalogue", {});
        if (cancelled) return;
        if (!res.ok || !res.payload) {
          setError(res.error?.message ?? "agent.tools.catalogue failed");
        } else {
          setCatalogue(res.payload as ToolCatalogue);
          setError(null);
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    load();
    const unsub = gw.onStatus((status) => {
      if (status === "connected") load();
    });
    return () => { cancelled = true; unsub(); };
  }, [gw]);

  return { catalogue, loading, error };
}

export function useAgentTools(agentId: string): {
  state: AgentToolsState | null;
  loading: boolean;
  error: string | null;
  refetch: () => Promise<void>;
} {
  const gw = useContext(GatewayContext);
  const [state, setState] = useState<AgentToolsState | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!agentId || gw.status !== "connected") return;
    setLoading(true);
    setError(null);
    try {
      const next = await getAgentTools(gw, agentId);
      setState(next);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [gw, agentId]);

  useEffect(() => {
    void load();
    const unsub = gw.onStatus((status) => {
      if (status === "connected") void load();
    });
    return unsub;
  }, [gw, load]);

  return { state, loading, error, refetch: load };
}

// ---------------------------------------------------------------------------
// Model list (on-demand fetch, cached in state)
// ---------------------------------------------------------------------------

export interface ModelChoice {
  id: string;
  name: string;
  provider: string;
  contextWindow?: number;
  reasoning?: boolean;
  /** Supported input modalities (text/image/...) from the catalogue. */
  input?: string[];
  /** Public release date (YYYY-MM-DD). Drives the picker sort order so
   *  newer models surface above older ones in the same family. Optional
   *  — the picker falls back to a version-from-id heuristic when this
   *  isn't set yet (e.g. before the runtime plugin is rebuilt to
   *  populate it). */
  releasedAt?: string;
  /** Model Router role suitability grades from the curated catalogue.
   *  Absent role = unknown = allowed without a badge. Drives the red
   *  "may be unsuitable" warnings in routing chain editors. */
  capabilities?: Record<string, "native" | "limited" | "unsupported">;
  /** One-liner from the curated catalogue, over the wire, shown under the model
   *  in pickers. Sole source now (the local modelMeta fallback was deleted). */
  tagline?: string;
  /** Longer detail from the curated catalogue, over the wire, shown in the model
   *  adder. Sole source now (the local modelMeta fallback was deleted). */
  description?: string;
  /** The provider's default pick; routing leads with it when nothing is set. */
  recommended?: boolean;
  /** Most tokens one reply can write, from the curated catalogue (the
   *  picker's "N out"). Absent when the catalogue does not know it. */
  maxTokens?: number;
  /** Knowledge cutoff as the provider publishes it: YYYY-MM or YYYY-MM-DD. */
  knowledgeCutoff?: string;
  /** The provider's announced shutdown date, YYYY-MM-DD: the picker's
   *  "Retires" chip and line. */
  retiresOn?: string;
  /** The model's own page (https): the picker's "Learn more". */
  docs?: string;
  /** From models.list: the grades, 0 to 10 on ONE scale (10 = most capable,
   *  dearest, fastest), in two groups. `global` is the model itself across
   *  every provider; `provider` is the model on this provider (power at its
   *  default effort, cost from its list price, speed at its quickest setting,
   *  relative cost against the provider's other models). Absent on a model the
   *  catalogue does not grade. */
  grades?: ModelGrades;
  /** List price from the curated catalogue, USD per million tokens. Zero on a
   *  plan-billed surface, absent on an uncurated row. */
  cost?: ModelCost;
  /** Tokeniser identity from the curated catalogue. Models sharing a family
   *  count tokens identically; across families a measurement taken on one says
   *  nothing about the other, so the picker cannot size-check the switch in
   *  advance and warns instead. Compare for equality only — never parse it. */
  tokenizerFamily?: string;
  /** Per-model effort surface from the curated catalogue (UI mirror of the
   *  runtime EffortSpec). Absent on uncurated models — treat as a generic
   *  binary surface derived from `reasoning`. */
  effort?: ModelEffortSpec;
  /** Effective instance default for this model after per-model and global
   *  configuration, falling back to the catalogue default. */
  configuredEffort?: string;
  /** From models.list: true when the model router can currently reach this
   *  model (rule chain, catch-all default, or implicit provider-flagship
   *  default). false = manual selection only; the chat picker shows a
   *  "manual only" chip so excluding a model from routing doesn't read as a
   *  bug when it stays selectable (#181). Absent = unknown (older runtime or
   *  routing state unavailable) — show nothing. */
  routed?: boolean;
  /** From models.list: the runtime has a usable auth source for this provider.
   * Runtime-only providers use this because they have no onboard.status row. */
  connected?: boolean;
  /** From models.list (ruling 23): why this entry is not freely choosable, at
   * the level the reason lives (model ignored / accounts off / cooling), plus
   * the provider intent-off marker. Stamped only when something blocks;
   * absent = usable-as-today (older runtimes too) — show nothing. Rendering
   * rules live in `@/lib/modelAvailability`. */
  availability?: ModelAvailabilityInfo;
  /** From models.list (routable model lists plan): Player One never picks this
   * model by itself, because the operator put it in the Not routable list
   * (`level: "model"`) or every account of its provider is kept out of
   * automatic use (`level: "account"`). It stays selectable and serves when
   * chosen on purpose, so this is a mark, never an unavailable state. Absent =
   * routable (older runtimes too). Copy lives in `@/lib/notRoutable`. */
  notRoutable?: ModelNotRoutable;
  /** From models.list: how this model bills on its active account, as the
   * runtime's billing phrase (read via `billingPhraseFromWire`). */
  billing?: unknown;
  /** From models.list: for a model that bills and waits for its own yes, the accounts allowing it covers. */
  allowAccounts?: CoveredAccount[];
  /** From models.list: a router row's canonical `<provider>/<modelId>` in the catalogue, when it maps to one. */
  canonicalRef?: string;
  /** From models.list: display-only canonical maker provider id for an unmapped router row (from `/v1/models` `owned_by`). */
  maker?: string;
  /** From models.list: the service behind a router that serves this row, when
   * it is not the maker (Antigravity serving Claude). Shown as a "via" tag
   * through `@/lib/modelUpstream`. */
  upstream?: { kind: string; label: string };
  /** From models.list: ids of the router's upstreams that serve this row, into the reply's `routers` block. More
   * than one when the router picks which account runs it. Grouping reads them through `resolveModelFamily`. */
  upstreams?: string[];
  /** Additive unified availability verdict from `evaluateAvailability` (Unified Routing Phase 2). */
  verdict?: ModelAvailabilityVerdict;
  /** True when the model is switched off for chat (folds under "Switched off"). */
  off?: boolean;
  /** Which account will answer this model in this chat, from the #1049 order and partition (T-1207). */
  servedBy?: ModelServedByInfo;
  /** Refusal when the placed account cannot serve and only kept-out accounts remain (T-1207). */
  servingRefusal?: ModelServingRefusalInfo;
  /** Optional human summary of what decided this row's eligibility/routing. */
  decidedBy?: string;
  /** Option A effort-to-id dispatch map when effort-suffixed variants fold into this row. */
  effortVariants?: Record<string, string>;
  /** Underlying sibling model ids folded into this display row (always includes `id`). */
  foldedIds?: string[];
}

/** One company and plan behind a router, as models.list's `routers` block carries it (runtime RouterUpstream). Its
 *  id is stable within one source only: never key anything saved on it. */
export interface RouterUpstreamInfo {
  id: string;
  company: string;
  kind: "subscription" | "api" | "included" | "unknown";
  label: string;
  plan?: string;
  models?: string[];
  source?: "management" | "model-list" | "declared";
  /** How many accounts the router has on this plan (0 when it doesn't say); the accounts themselves aren't sent here. */
  accountCount?: number;
  /** The worst state among those accounts. */
  worstStatus?: "active" | "cooling" | "blocked" | "needs-sign-in" | "disabled" | "error";
}

/** What is behind one router the list has rows from (models.list's `routers` block). */
export interface ModelRouterDeclaration {
  provider: string;
  upstreams: RouterUpstreamInfo[];
}

/** A row's list price as models.list carries it, USD per million tokens. */
export interface ModelCost {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

/** The model on this provider, as models.list carries it (runtime ModelCatalogProviderGrades). */
export interface ModelProviderGrades {
  power: number;
  /** From the list price; absent without one. */
  cost?: number;
  speed: number;
  /** Against the provider's other models, 0 to 10; absent with no price to go on. */
  relativeCost?: number;
  relativeCostBasis?: "price" | "plan-rate" | "maker-price" | "estimate";
  tokensPerSecond?: number;
  timeToFirstToken?: number;
  speedBasis?: "measured" | "claim" | "borrowed" | "estimate";
}

export type GlobalGradeName = "overall" | "reasoning" | "coding" | "agent";

/** The model itself across every provider, as models.list carries it (runtime GlobalGrades). */
export interface ModelGlobalGrades {
  family: string;
  name: string;
  overall?: number;
  reasoning?: number;
  coding?: number;
  agent?: number;
  /** The reference speed, on the maker's own API. */
  speed?: number;
  evidence: Partial<Record<GlobalGradeName, "independent" | "maker-reported">>;
  /** `<provider>/<id>`: the maker's own row the reference speed comes from. */
  reference?: string;
}

/** A model's grades as models.list carries them (runtime ModelCatalogEntry.grades). */
export interface ModelGrades {
  global?: ModelGlobalGrades;
  provider?: ModelProviderGrades;
}

/** UI mirror of the runtime's catalogue EffortSpec (curated-models.ts). */
export interface ModelEffortSpec {
  /** Levels this model distinguishes, ascending; "adaptive" last when present. */
  levels: string[];
  /** Provider behavior when no level is sent. */
  native: string;
  /** Platform default for fresh sessions. */
  default: string;
  /** True when the model self-calibrates (adaptive modes). */
  adaptive?: boolean;
  /** True when the control is a plain on/off pair — render Off/On. */
  binary?: boolean;
  /** Extra per-model toggles (fast tier, verbosity). */
  toggles?: { fast?: boolean; verbosity?: boolean };
  /** One-line operator-facing caveat for the picker. */
  note?: string;
}

interface ModelsListPayload {
  models: ModelChoice[];
  routers?: ModelRouterDeclaration[];
}

export function useModelList(): { models: ModelChoice[]; loading: boolean; error: string | null } {
  const gw = useContext(GatewayContext);
  const [models, setModels] = useState<ModelChoice[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const fetchRef = useRef(0);

  const doFetch = useCallback(() => {
    if (gw.status !== "connected") {
      setModels([]);
      setLoading(false);
      return;
    }

    const id = ++fetchRef.current;
    setLoading(true);
    setError(null);

    gw.request("models.list", {}).then(
      (res) => {
        if (id !== fetchRef.current) return;
        if (!res.ok || !res.payload) {
          setError(res.error?.message ?? "models.list failed");
          setLoading(false);
          return;
        }
        const payload = res.payload as ModelsListPayload;
        setModels(payload.models ?? []);
        setLoading(false);
      },
      (err) => {
        if (id !== fetchRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      },
    );
  }, [gw]);

  useEffect(() => {
    doFetch();
    const unsub = gw.onStatus((status) => {
      if (status === "connected") doFetch();
    });
    return unsub;
  }, [gw, doFetch]);

  return { models, loading, error };
}

// ---------------------------------------------------------------------------
// Connected models (joins onboard.status + models.list)
// ---------------------------------------------------------------------------

export interface ProviderMeta {
  /** The account's id: the auth profile id (`<provider>:<label>`) for a stored account. */
  id?: string;
  provider: string;
  source: "profile" | "env" | "config";
  type?: string;
  preview?: string;
  /** Profile rows only: the operator marked this account as on a plan when connecting it. */
  accountPlan?: boolean;
  /** The provider's catalogue account block (notes, and how its accounts are billed), attached by the gateway. */
  catalogueAccount?: unknown;
  /** Profile rows only: the operator unticked "this account is on a plan". */
  accountPlanDeclined?: boolean;
  /** How the provider bills, per token or by plan, attached by the gateway for every provider the catalogue has a file for. */
  catalogueBilling?: unknown;
  /** The provider is the platform's own, provided with Player One. */
  catalogueIncluded?: boolean;
  /** Canonical account kind computed by the runtime (`"api" | "subscription" | "included"`). */
  accountKind?: AccountKind;
  /** Whether Player One may pick this account by itself for chat (`onboard.status`). */
  place?: "routable" | "not_routable";
  routable?: boolean;
  /** How the account bills, as the runtime's phrase (read it through `billingPhraseFromWire`). */
  billing?: unknown;
  /** Optional operator-assigned connection name from onboard.status. */
  customName?: string;
  /** Optional account summary from onboard.status (email, name, planLabel). */
  account?: { email?: string; name?: string; planLabel?: string };
  /** Optional virtual router transport binding from onboard.status (`via`). */
  via?: {
    adapter?: string;
    connectionProfileId?: string;
    prefix?: string;
    ref?: string;
    label?: string;
  };
  /** Account-use switches from onboard.status (`uses`). */
  uses?: AccountUsesView;
  /** True when the account's router copy is paused in CLIProxyAPI. */
  routerPaused?: boolean;
}

export interface ConnectedModelsResult {
  models: ModelChoice[];
  /** Every catalogue row `models.list` sent, connected or not: a coding harness reaches models through accounts of
   *  its own, so its chat's picker finds its rows here (lib/harness-chat-models.ts). */
  allModels?: ModelChoice[];
  /** What is behind each router `models.list` has rows from: the pickers group a router's rows by it. */
  routers?: ModelRouterDeclaration[];
  providers: ProviderMeta[];
  loading: boolean;
  error: string | null;
}

// ── Shared connected-models store ───────────────────────────────────────────
// ONE fetch, ONE cache, subscribed by EVERY useConnectedModels consumer, so the
// chat composer picker and the settings / model-routing picker can never show
// divergent lists. Previously each call site was an independent hook instance
// with its own fetch + state, so after a curation change one could refresh while
// the other stayed stale ("two separate lists"). Now they all read the same
// cached result; a refetch (first mount, runtime reconnect, or explicit refresh)
// updates everyone via the subscriber set.
interface ConnectedPoolSlot {
  state: ConnectedModelsResult;
  inflight: Promise<void> | null;
  inflightRevision: number;
  snapshotRevision: number;
  gen: number;
  subscribers: Set<() => void>;
}

function normalizePoolKey(poolId: string | null | undefined): string {
  const trimmed = typeof poolId === "string" ? poolId.trim().toLowerCase() : "";
  return trimmed && trimmed !== "default" ? trimmed : "";
}

const connectedPoolSlots = new Map<string, ConnectedPoolSlot>();

function getConnectedPoolSlot(poolKey: string): ConnectedPoolSlot {
  let slot = connectedPoolSlots.get(poolKey);
  if (!slot) {
    slot = {
      state: { models: [], allModels: [], routers: [], providers: [], loading: true, error: null },
      inflight: null,
      inflightRevision: -1,
      snapshotRevision: -1,
      gen: 0,
      subscribers: new Set<() => void>(),
    };
    connectedPoolSlots.set(poolKey, slot);
  }
  return slot;
}

function publishConnected(slot: ConnectedPoolSlot, next: Partial<ConnectedModelsResult>): void {
  slot.state = { ...slot.state, ...next };
  for (const cb of slot.subscribers) cb();
}

function fetchConnectedModels(gw: GatewayClient, poolKey = ""): Promise<void> {
  const slot = getConnectedPoolSlot(poolKey);
  const catalogRevision = getModelCatalogRevision();
  if (slot.inflight && slot.inflightRevision === catalogRevision) {
    return slot.inflight;
  }
  if (gw.status !== "connected") {
    publishConnected(slot, { models: [], allModels: [], routers: [], providers: [], loading: false });
    return Promise.resolve();
  }
  const gen = ++slot.gen;
  slot.inflightRevision = catalogRevision;
  publishConnected(slot, { loading: true, error: null });
  slot.inflight = Promise.all([
    gw.request("models.list", poolKey ? { poolId: poolKey } : {}),
    gw.request("onboard.status", {}),
  ])
    .then(([modelsRes, statusRes]) => {
      if (gen !== slot.gen) return; // superseded by a newer fetch
      if (!modelsRes.ok || !modelsRes.payload) {
        publishConnected(slot, { error: modelsRes.error?.message ?? "models.list failed", loading: false });
        return;
      }
      if (!statusRes.ok || !statusRes.payload) {
        publishConnected(slot, { error: statusRes.error?.message ?? "onboard.status failed", loading: false });
        return;
      }

      const allModels = (modelsRes.payload as ModelsListPayload).models ?? [];
      const routers = (modelsRes.payload as ModelsListPayload).routers ?? [];
      const providerInfos = (statusRes.payload as { providers?: ProviderMeta[] }).providers ?? [];

      // Connection truth is projected by the runtime for every model.
      const filtered = allModels.filter((model) => model.connected === true);
      slot.snapshotRevision = catalogRevision;
      publishConnected(slot, { models: filtered, allModels, routers, providers: providerInfos, loading: false, error: null });
    })
    .catch((err) => {
      if (gen !== slot.gen) return;
      publishConnected(slot, { error: err instanceof Error ? err.message : String(err), loading: false });
    })
    .finally(() => {
      if (gen === slot.gen) {
        slot.inflight = null;
        slot.inflightRevision = -1;
      }
    });
  return slot.inflight;
}

/** Refetch the shared connected-models list after a reconnect or catalogue
 * change. Requests for the same retained catalogue revision stay deduplicated. */
export function refreshConnectedModels(gw: GatewayClient, poolId?: string | null): void {
  if (poolId !== undefined) {
    void fetchConnectedModels(gw, normalizePoolKey(poolId));
    return;
  }
  if (connectedPoolSlots.size === 0) {
    void fetchConnectedModels(gw, "");
    return;
  }
  for (const [poolKey, slot] of connectedPoolSlots) {
    if (slot.subscribers.size > 0 || slot.inflight || !slot.state.loading) {
      void fetchConnectedModels(gw, poolKey);
    }
  }
}

/** Kick the shared connected-models fetch IF it hasn't run yet (no force; joins
 *  the in-flight request if one exists). Used by surfaces that DEFER the
 *  catalogue until needed -- e.g. the model picker on first open -- so the
 *  ~120 KB models.list isn't pulled at home-route mount. */
export function ensureConnectedModelsFetched(gw: GatewayClient, poolId?: string | null): void {
  const poolKey = normalizePoolKey(poolId);
  const slot = getConnectedPoolSlot(poolKey);
  const stale = slot.snapshotRevision !== getModelCatalogRevision();
  if ((slot.state.loading || stale) && gw.status === "connected") {
    void fetchConnectedModels(gw, poolKey);
  }
}

/**
 * Fetches `onboard.status` + `models.list` ONCE per account pool, shared across
 * all callers on that pool, and returns only models whose provider matches a
 * connected credential.
 *
 * `autoFetch` (default true) controls whether mounting kicks the fetch. The
 * composer model chip passes `false`: it subscribes to the shared list (so it
 * upgrades instantly once any other surface loads the catalogue) but defers the
 * heavy fetch to picker-open via ensureConnectedModelsFetched -- keeping the
 * 120 KB catalogue off the home/new-chat load.
 */
export function useConnectedModels(
  opts: { autoFetch?: boolean; poolId?: string | null } = {},
): ConnectedModelsResult {
  const autoFetch = opts.autoFetch ?? true;
  const poolKey = normalizePoolKey(opts.poolId);
  const slot = getConnectedPoolSlot(poolKey);
  const gw = useContext(GatewayContext);
  const [, setTick] = useState(0);
  useEffect(() => {
    const cb = () => setTick((t) => t + 1);
    slot.subscribers.add(cb);
    // First consumer to mount kicks the shared fetch. A retained revision also
    // catches provider changes that happened while every picker was unmounted.
    const stale = slot.snapshotRevision !== getModelCatalogRevision();
    if (autoFetch && (slot.state.loading || stale) && gw.status === "connected") {
      void fetchConnectedModels(gw, poolKey);
    }
    // Refetch while mounted whenever the catalogue revision moves: a reconnect,
    // a hot config change (provider add/remove/disable, effort defaults), a
    // routing-table change (`routed`, `availability`) or a cooldown starting or
    // ending. Which events count is decided once, in gateway/store.ts. Gated on
    // already-loaded so a mounted autoFetch:false consumer never forces the
    // deferred catalogue load it exists to avoid; the in-flight dedupe in
    // fetchConnectedModels keeps several mounted consumers to one request.
    const unsubRevision = subscribeModelCatalogRevision(() => {
      if (slot.inflight || !slot.state.loading) void fetchConnectedModels(gw, poolKey);
    });
    return () => {
      slot.subscribers.delete(cb);
      unsubRevision();
    };
  }, [gw, autoFetch, poolKey, slot]);
  return slot.state;
}

// --- Single-model lookup (for the current-model chip, no full catalogue) ------

/** Split a "provider/model" ref on the FIRST slash (model ids may contain
 *  slashes). Returns [null, null] when empty, [null, id] for a bare id. */
export function splitModelRef(ref: string | null | undefined): [string | null, string | null] {
  if (!ref) return [null, null];
  const i = ref.indexOf("/");
  return i < 0 ? [null, ref] : [ref.slice(0, i), ref.slice(i + 1)];
}

/** One `models.get` answer and the catalogue revision it was read at. */
interface SingleModelCacheEntry {
  model: ModelChoice | null;
  revision: number;
}

const singleModelCache = new Map<string, SingleModelCacheEntry>();
const singleModelInflight = new Map<string, { revision: number; promise: Promise<ModelChoice | null> }>();

interface SingleModelLookupState {
  key: string | null;
  model: ModelChoice | null;
  settled: boolean;
}

export interface SingleModelLookupResult {
  model: ModelChoice | null;
  settled: boolean;
}

/** What the cache holds for a key, stale or not: a stale row keeps painting
 *  while its refresh is in flight, so a catalogue change never blanks a label. */
function readSingleModelLookup(key: string | null): SingleModelLookupState {
  if (!key) return { key, model: null, settled: true };
  const cached = singleModelCache.get(key);
  if (!cached) return { key, model: null, settled: false };
  return { key, model: cached.model, settled: true };
}

function singleModelCacheKey(provider: string, id: string, poolKey: string): string {
  return poolKey ? `${provider}/${id}@pool:${poolKey}` : `${provider}/${id}`;
}

function fetchSingleModel(
  gw: GatewayClient,
  provider: string,
  id: string,
  poolKey = "",
): Promise<ModelChoice | null> {
  const key = singleModelCacheKey(provider, id, poolKey);
  const revision = getModelCatalogRevision();
  const cached = singleModelCache.get(key);
  if (cached && cached.revision === revision) return Promise.resolve(cached.model);
  const existing = singleModelInflight.get(key);
  if (existing && existing.revision === revision) return existing.promise;
  const promise = gw.request("models.get", poolKey ? { provider, id, poolId: poolKey } : { provider, id }).then(
    (res) => {
      if (singleModelInflight.get(key)?.promise === promise) singleModelInflight.delete(key);
      const m = res.ok ? ((res.payload as { model: ModelChoice | null }).model ?? null) : null;
      // A newer revision's answer may already be cached; never overwrite it
      // with this older read.
      const current = singleModelCache.get(key);
      if (!current || current.revision <= revision) singleModelCache.set(key, { model: m, revision });
      return singleModelCache.get(key)?.model ?? m;
    },
    () => {
      if (singleModelInflight.get(key)?.promise === promise) singleModelInflight.delete(key);
      return singleModelCache.get(key)?.model ?? null;
    },
  );
  singleModelInflight.set(key, { revision, promise });
  return promise;
}

/**
 * Resolve one model's metadata and expose whether the current key has settled.
 *
 * Re-reads on every catalogue revision (gateway/modelCatalogRevision.ts): the
 * row carries `configuredEffort` and the effort levels, which an Admin effort
 * default or a catalogue refresh moves. The cache used to be kept for the life
 * of the page, so the composer's effort label stayed on the old default.
 */
export function useSingleModelLookup(
  provider: string | null,
  modelId: string | null,
  poolId?: string | null,
): SingleModelLookupResult {
  const gw = useContext(GatewayContext);
  const poolKey = normalizePoolKey(poolId);
  const key = provider && modelId ? singleModelCacheKey(provider, modelId, poolKey) : null;
  const [lookup, setLookup] = useState<SingleModelLookupState>(() => readSingleModelLookup(key));

  // A model switch can change the lookup key without remounting this hook. Swap
  // to the new key during render so metadata from the previous model cannot
  // paint for one frame while the effect below starts its request.
  const currentLookup = lookup.key === key ? lookup : readSingleModelLookup(key);
  if (lookup.key !== key) setLookup(currentLookup);

  useEffect(() => {
    if (!key || !provider || !modelId) return;
    let cancelled = false;

    const resolve = () => {
      const cached = singleModelCache.get(key);
      if (cached) {
        setLookup((current) =>
          current.key === key && (current.model !== cached.model || !current.settled)
            ? { key, model: cached.model, settled: true }
            : current,
        );
        if (cached.revision === getModelCatalogRevision()) return;
      }
      if (gw.status !== "connected") return;
      void fetchSingleModel(gw, provider, modelId, poolKey).then((model) => {
        if (cancelled) return;
        setLookup((current) =>
          current.key === key && (current.model !== model || !current.settled)
            ? { key, model, settled: true }
            : current,
        );
      });
    };

    resolve();
    // A reconnect bumps the revision too (gateway/store.ts), so this one
    // subscription covers what a separate status listener used to.
    const unsubscribe = subscribeModelCatalogRevision(resolve);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [gw, key, provider, modelId, poolKey]);

  return { model: currentLookup.model, settled: currentLookup.settled };
}

/**
 * Resolve ONE model's display metadata via the lightweight models.get RPC,
 * instead of pulling the full ~120 KB catalogue. For surfaces that only need
 * the model row and do not need to distinguish loading from an unknown id.
 */
export function useSingleModel(
  provider: string | null,
  modelId: string | null,
  poolId?: string | null,
): ModelChoice | null {
  return useSingleModelLookup(provider, modelId, poolId).model;
}

// --- Authoritative per-session context usage --------------------------------

/**
 * The single source of truth for "how full is this thread's context window".
 * Server-computed by the plugin (`getSessionContextUsage`) and served via the
 * `session_index.context_usage` RPC -- the SAME numbers the agent's own
 * `oc_context_usage` tool sees.
 *
 * Why this exists rather than deriving it in the UI: the gauge used to divide
 * the row's `lastTurnPromptTokens` by `useSingleModel(activeModel).contextWindow`.
 * That denominator is the COMPOSER'S currently-selected/effective model, which
 * flickers as `routing.test` re-resolves (the "haiku-then-real flash"), so the
 * window jumped between e.g. 200k and 1M. When it briefly read small, the old
 * `pickEffectiveTokens` also discarded the real last-turn size and fell back to
 * the cumulative `inputTokens` -- a different, misleading quantity. Net effect:
 * the dial teleported (e.g. 397k <-> 196k <-> red) on a healthy thread.
 *
 * This RPC instead divides the model-reported last-turn prompt size by the
 * window the RUNTIME actually resolved for THIS session (its recorded
 * `contextTokens` + any per-session model override), so the reading is stable
 * and authoritative. Refreshes on the `session_index.updated` push (fires after
 * each `llm_output` / compaction for this session), so it tracks turns live
 * without polling.
 */
export interface SessionContextUsageResult {
  sessionKey: string;
  model: string | null;
  modelProvider: string | null;
  modelOverride: string | null;
  providerOverride: string | null;
  contextWindow: number | null;
  lastTurnPromptTokens: number;
  inputTokens: number;
  effective: number;
  pct: number | null;
  bucket: "ok" | "filling" | "near-compact" | "very-full" | "unknown";
  source: "last-turn" | "cumulative-capped" | "cumulative" | "harness" | "none";
  warningBoundaryTokens?: number;
  compactionTriggerTokens?: number;
  suppression?: "openai_server";
}

export function useSessionContextUsage(
  sessionKey: string | null | undefined,
  options?: { enabled?: boolean },
): SessionContextUsageResult | null {
  const enabled = options?.enabled !== false;
  const gw = useContext(GatewayContext);
  const [usage, setUsage] = useState<SessionContextUsageResult | null>(null);
  const activeKeyRef = useRef<string | null | undefined>(sessionKey);
  activeKeyRef.current = enabled ? sessionKey : null;

  const doFetch = useCallback(() => {
    if (!enabled || !sessionKey || gw.status !== "connected") return;
    const requestedKey = sessionKey;
    gw.request("session_index.context_usage", { sessionKey: requestedKey }).then(
      (res) => {
        if (activeKeyRef.current !== requestedKey) return;
        if (res.ok) setUsage(res.payload as SessionContextUsageResult);
      },
      () => {},
    );
  }, [enabled, gw, sessionKey]);

  useEffect(() => {
    // Clear stale data when switching sessions so we never show another
    // thread's usage for a frame, then fetch the new one.
    setUsage(null);
    if (!enabled || !sessionKey) return;
    doFetch();
  }, [enabled, sessionKey, doFetch]);

  // Refetch when THIS session's index row changes (post-turn / compaction).
  // The broadcast's entityId is the sessionKey; ignore other sessions to avoid
  // refetch storms from busy sibling agents.
  useOrchestrationEvents(
    useCallback(
      (event) => {
        if (!enabled) return;
        if (event.type !== "session_index.updated") return;
        if (event.entityId && event.entityId !== sessionKey) return;
        doFetch();
      },
      [enabled, sessionKey, doFetch],
    ),
  );

  return usage;
}

// ---------------------------------------------------------------------------
// Session group (parent <-> spawned-children tree) for the floating session
// tree. One read of `session_group.get` (the stored parent/child links) plus a
// batch `session_index.counts` for the badge, refreshed on session_index.updated.
// ---------------------------------------------------------------------------

export interface SessionGroupMemberRow {
  key: string;
  agentId: string;
  parentKey?: string;
  childKeys: string[];
  role: "root" | "child";
  depth: number;
  label?: string;
  displayName?: string;
  /** One sentence saying what this chat is for, from the agent that spawned
   * it. Shown under the title on the strip popup, the tree and the sidebar. */
  description?: string;
  /** The chat's own role, free text such as "manager", "worker" or
   * "specialist" (`runtime/src/sessions/session-role.ts`); `role` above is its
   * place in this group. With Arc's teams (`runtime/src/sessions/arc-team.ts`):
   * the team it is a member of and the team it leads, absent outside an arc. */
  sessionRole?: string;
  arcTeam?: string;
  arcTeamsLed?: string[];
  /** The operator's go-ahead for the arc this chat leads, when given
   * (`runtime/src/sessions/arc-approval.ts`); absent otherwise. */
  arcApprovedAt?: number;
  /** Whether this chat is an arc's main chat, said by a team read only for the
   * top row it returns (`runtime/src/chat-catalog/session-team-arc-main.ts`).
   * Absent when the read did not look, which says nothing either way. */
  arcMain?: boolean;
  task?: string;
  status?: string;
  pauseReason?: "disk" | "operator";
  startedAt?: number;
  endedAt?: number;
  /** Total time the member has been working: live for a running one, else
   * the timing the registry persisted when it stopped. */
  runtimeMs?: number;
  /** ACP coding-harness runtime facts (agent:*:acp:* members only). Absent
   * when the harness session ended and its runtime metadata was cleared. A
   * dead queue owner still carries this block -- prompts revive the session,
   * so presence (not state) is the liveness signal. */
  /** One of a coding harness's own subagents, run by the harness chat `parentSessionKey` names: it takes no message. */
  harnessSubagent?: { harness: string; parentSessionKey: string };
  acp?: {
    agent: string;
    mode: "persistent" | "oneshot";
    state: "idle" | "running" | "error";
    /** Session working directory scalar; basename feeds the card subtitle. */
    cwd?: string;
  };
  /** Message/event count from session_index, merged in for the badge. */
  count?: number;
}

export interface SessionGroupData {
  rootKey: string;
  activeKey: string;
  members: SessionGroupMemberRow[];
}

const SESSION_GROUP_STALE_MS = 5_000;

function sessionGroupQueryKey(sessionKey: string) {
  return ["session-group", sessionKey] as const;
}

async function fetchSessionGroup(
  gw: GatewayClient,
  sessionKey: string,
): Promise<SessionGroupData | null> {
  try {
    const res = await gw.request("session_group.get", { key: sessionKey });
    if (!res.ok) return null;

    const payload = res.payload as SessionGroupData;
    const members = Array.isArray(payload?.members) ? payload.members : [];
    let counts: Record<string, number> = {};
    if (members.length > 0) {
      try {
        const cres = await gw.request("session_index.counts", {
          sessionKeys: members.map((member) => member.key),
        });
        if (cres.ok) {
          counts = ((cres.payload as { counts?: Record<string, number> })?.counts ??
            {}) as Record<string, number>;
        }
      } catch {
        // Counts are best-effort; the tree still renders without badges.
      }
    }

    return {
      rootKey: payload.rootKey,
      activeKey: payload.activeKey ?? sessionKey,
      members: members.map((member) => ({
        ...member,
        count: counts[member.key],
      })),
    };
  } catch {
    return null;
  }
}

const sessionGroupRefreshers = new WeakMap<
  GatewayClient,
  { queryClient: QueryClient; refresher: ReturnType<typeof createSessionGroupRefresher> }
>();

/** One throttled group reader per gateway (sessionGroupEvents.ts), shared by
 *  every `useSessionGroup` of the same group in the tab. */
function sessionGroupRefresher(gw: GatewayClient, queryClient: QueryClient) {
  let entry = sessionGroupRefreshers.get(gw);
  if (!entry || entry.queryClient !== queryClient) {
    entry = {
      queryClient,
      refresher: createSessionGroupRefresher((sessionKey) => {
        void queryClient.invalidateQueries(
          {
            queryKey: sessionGroupQueryKey(sessionKey),
            exact: true,
            refetchType: "active",
          },
          { cancelRefetch: false },
        );
      }),
    };
    sessionGroupRefreshers.set(gw, entry);
  }
  return entry.refresher;
}

export function useSessionGroup(
  sessionKey: string | null | undefined,
): SessionGroupData | null {
  const gw = useContext(GatewayContext);
  const queryClient = useQueryClient();
  const queryKey = sessionGroupQueryKey(sessionKey ?? "");
  const { data: group = null } = useQuery({
    queryKey,
    queryFn: () => fetchSessionGroup(gw, sessionKey!),
    enabled: Boolean(sessionKey) && gw.status === "connected",
    staleTime: SESSION_GROUP_STALE_MS,
    gcTime: 60_000,
    retry: false,
  });
  const groupRef = useRef<SessionGroupData | null>(null);
  groupRef.current = group;

  const refetch = useCallback(() => {
    if (!sessionKey || gw.status !== "connected") return;
    void queryClient.invalidateQueries(
      {
        queryKey: sessionGroupQueryKey(sessionKey),
        exact: true,
        refetchType: "active",
      },
      { cancelRefetch: false },
    );
  }, [gw, queryClient, sessionKey]);

  // Read the group again only for an event about THIS group: the open chat,
  // its root or a member (a count tick, a status, a completion), a bulk
  // rewrite, or a chat whose lineage (`leadKey`/`rootKey`, stamped on
  // `message` and `session_start`) points into the group -- a helper just
  // spawned for it, which the group cannot know yet. Every other chat's
  // messages are ignored; before, any helper-shaped key anywhere on the
  // install refetched every open group in every tab (sessionGroupEvents.ts).
  // Reads are throttled per group, so a busy helper costs one read per window.
  //
  // Subscribe ONCE per runtime with a ref-held handler: pinning the effect to [gw]
  // keeps a single stable subscription while the handler body always reads the
  // latest closure via the ref. Going through the shared useOrchestrationEvents
  // hook re-subscribed on every handler-identity change -- and because this
  // component re-renders on every poll, that churn left the handler effectively
  // unsubscribed at poll time, so live updates never fired.
  const onEventRef = useRef<(event: OrchestrationEvent) => void>(() => {});
  onEventRef.current = (event) => {
    if (!sessionKey || gw.status !== "connected") return;
    const verdict = sessionGroupEventVerdict(event, sessionKey, groupRef.current);
    sessionGroupRefresher(gw, queryClient).offer(sessionKey, verdict);
  };
  useEffect(() => {
    if (!gw) return;
    const stream = getOrchestrationEventStream(gw);
    const unsub = stream.subscribe((event) => onEventRef.current(event));
    return unsub;
  }, [gw]);

  const previousGatewayStatusRef = useRef(gw.status);
  useEffect(() => {
    const previousStatus = previousGatewayStatusRef.current;
    previousGatewayStatusRef.current = gw.status;
    if (gw.status === "connected" && previousStatus !== "connected") {
      refetch();
    }
  }, [gw.status, refetch]);

  return group;
}

// ---------------------------------------------------------------------------
// Agent sessions (on-demand fetch via runtime)
// ---------------------------------------------------------------------------

export interface SessionRow {
  key: string;
  kind: string;
  label?: string;
  displayName?: string;
  derivedTitle?: string;
  lastMessagePreview?: string;
  updatedAt: number | null;
  /** Timestamp of the last actual message (not metadata bumps). */
  lastTextAt?: number | null;
  model?: string;
  totalTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  /** Size of the most recent outgoing prompt (input + cacheRead + cacheWrite). Used by the model picker fit check; falls back to inputTokens when missing. */
  lastTurnPromptTokens?: number;
  isPinned?: boolean;
  unread?: boolean;
  unreadAgentCount?: number;
  pinLabel?: string | null;
}

export type TaggedSessionRow = SessionRow & {
  agentId?: string;
  projectId?: string;
  /** `team` for a chat two or more other instances are in (the runtime's derived marker). */
  room?: "shared" | "team" | null;
  /** The coding harness the chat runs on, from its own record; absent for a chat on Arc and where the record names none. */
  harness?: string;
  /** The start of the last reply of the chat's own agent, in plain words; null when there is none. Only the web's chat list reads it. */
  lastReply?: string | null;
  /** The picture chosen for the chat: `initials` for none, or the name of the icon or image in `avatarValue`. */
  avatarKind?: "initials" | "icon" | "image";
  avatarValue?: string | null;
  /** The different agents at work in the chat and its direct helpers; null below two. */
  agentCount?: number | null;
};

// ---------------------------------------------------------------------------
// Session index helpers
// ---------------------------------------------------------------------------

interface SessionIndexRow {
  sessionKey: string;
  sessionId: string;
  agentId: string;
  title: string | null;
  isPinned: boolean;
  unread?: boolean;
  unreadAgentCount?: number;
  pinLabel: string | null;
  kind: string | null;
  model: string | null;
  messageCount: number;
  lastText: string | null;
  firstText: string | null;
  lastTextAt: string | null;
  firstTextAt: string | null;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  lastTurnPromptTokens?: number;
  updatedAt: string;
  createdAt: string;
}

interface SessionIndexListResult {
  sessions: SessionIndexRow[];
  total: number;
}

/** Convert a session index row to the SessionRow shape consumed by all UI components. */
function indexRowToTagged(row: SessionIndexRow): TaggedSessionRow {
  const unreadAgentCount = Math.max(0, Number(row.unreadAgentCount ?? 0));
  return {
    key: row.sessionKey,
    kind: row.kind ?? "direct",
    label: row.title ?? undefined,
    lastMessagePreview: row.lastText ?? undefined,
    updatedAt: row.updatedAt ? new Date(row.updatedAt).getTime() : null,
    lastTextAt: row.lastTextAt ? new Date(row.lastTextAt).getTime() : null,
    model: row.model ?? undefined,
    inputTokens: row.inputTokens || undefined,
    outputTokens: row.outputTokens || undefined,
    totalTokens: row.totalTokens || undefined,
    lastTurnPromptTokens: row.lastTurnPromptTokens || undefined,
    agentId: row.agentId ?? undefined,
    isPinned: !!row.isPinned,
    unread: unreadAgentCount > 0 || !!row.unread,
    unreadAgentCount,
    pinLabel: row.pinLabel ?? null,
  };
}

// ---------------------------------------------------------------------------
// Agent sessions (paginated, single agent)
// ---------------------------------------------------------------------------

const SESSIONS_PAGE_SIZE = 20;

export function useAgentSessions(agentId: string | undefined): {
  sessions: SessionRow[];
  totalCount: number;
  loading: boolean;
  error: string | null;
  page: number;
  pageCount: number;
  setPage: (p: number) => void;
  refetch: () => void;
} {
  const gw = useContext(GatewayContext);
  const [sessions, setSessions] = useState<SessionRow[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState(0);
  const fetchRef = useRef(0);

  // Reset page when agent changes
  useEffect(() => { setPage(0); }, [agentId]);

  const doFetch = useCallback(() => {
    if (!agentId || gw.status !== "connected") {
      setSessions([]);
      setTotalCount(0);
      setLoading(false);
      return;
    }

    const id = ++fetchRef.current;
    setLoading(true);
    setError(null);

    gw.request("session_index.list", {
      agentId,
      limit: SESSIONS_PAGE_SIZE,
      offset: page * SESSIONS_PAGE_SIZE,
      orderBy: "lastTextAt",
      order: "desc",
    }).then(
      (res) => {
        if (id !== fetchRef.current) return;
        if (!res.ok || !res.payload) {
          setError(res.error?.message ?? "session_index.list failed");
          setLoading(false);
          return;
        }
        const payload = res.payload as SessionIndexListResult;
        setTotalCount(payload.total ?? 0);
        setSessions((payload.sessions ?? []).map(indexRowToTagged));
        setLoading(false);
      },
      (err) => {
        if (id !== fetchRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      },
    );
  }, [gw, agentId, page]);

  useEffect(() => {
    doFetch();
    const unsub = gw.onStatus((status) => {
      if (status === "connected") doFetch();
    });
    return unsub;
  }, [gw, agentId, doFetch]);

  // Refetch on push: session_index.updated fires for session_start,
  // before_message_write, llm_output, after_compaction, etc. Without this the
  // composer's context gauge, the sidebar row, and the model picker stay
  // frozen on the page-load snapshot until the operator reloads. Mirrors the
  // pattern usePinnedSessions uses for the same broadcast.
  useOrchestrationEvents(useCallback((event) => {
    if (event.type !== "session_index.updated") return;
    // Filter by agentId when the broadcast carries one -- avoids a refetch
    // storm when a busy sibling agent is the source of the update.
    const evtAgentId = event.payload?.agentId;
    if (typeof evtAgentId === "string" && agentId && evtAgentId !== agentId) return;
    doFetch();
  }, [agentId, doFetch]));

  const pageCount = Math.max(1, Math.ceil(totalCount / SESSIONS_PAGE_SIZE));

  return { sessions, totalCount, loading, error, page, pageCount, setPage, refetch: doFetch };
}

// ---------------------------------------------------------------------------
// All sessions across agents (for global chat list)
// ---------------------------------------------------------------------------

export function useAllSessions(agents: { id: string }[]): {
  sessions: TaggedSessionRow[];
  loading: boolean;
  refetch: () => void;
} {
  const gw = useContext(GatewayContext);
  const [sessions, setSessions] = useState<TaggedSessionRow[]>([]);
  const [loading, setLoading] = useState(true);
  const fetchRef = useRef(0);

  const agentIds = agents.map((a) => a.id).join(",");

  const doFetch = useCallback(() => {
    if (!agentIds || gw.status !== "connected") {
      setSessions([]);
      setLoading(false);
      return;
    }

    const id = ++fetchRef.current;
    setLoading(true);

    gw.request("session_index.list", {
      limit: 200,
      orderBy: "lastTextAt",
      order: "desc",
    }).then(
      (res) => {
        if (id !== fetchRef.current) return;
        if (!res.ok || !res.payload) { setSessions([]); setLoading(false); return; }
        const payload = res.payload as SessionIndexListResult;
        setSessions((payload.sessions ?? []).map(indexRowToTagged));
        setLoading(false);
      },
      () => {
        if (id !== fetchRef.current) return;
        setSessions([]);
        setLoading(false);
      },
    );
  }, [gw, agentIds]);

  useEffect(() => {
    doFetch();
    const unsub = gw.onStatus((status) => {
      if (status === "connected") doFetch();
    });
    return unsub;
  }, [gw, doFetch]);

  return { sessions, loading, refetch: doFetch };
}

// ---------------------------------------------------------------------------
// Recent sessions -- lightweight, limited fetch for dashboard chat list
// ---------------------------------------------------------------------------

const RECENT_SESSIONS_LIMIT = 50;

/**
 * Fetches recent sessions from the session index, optionally filtered by agent.
 */
export function useRecentSessions(
  agents: { id: string }[],
  agentId: string,
  allAgents: boolean,
  projectId?: string,
): {
  sessions: TaggedSessionRow[];
  loading: boolean;
  refetch: () => void;
} {
  const gw = useContext(GatewayContext);
  const [sessions, setSessions] = useState<TaggedSessionRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadedProjectId, setLoadedProjectId] = useState<string | undefined>(undefined);
  const fetchRef = useRef(0);

  const targetAgent = allAgents ? undefined : agentId;

  const doFetch = useCallback(() => {
    if (gw.status !== "connected" || (agents.length === 0 && !targetAgent)) {
      setSessions([]);
      setLoading(false);
      return;
    }

    const id = ++fetchRef.current;
    setLoading(true);

    gw.request("session_index.list", {
      ...(targetAgent ? { agentId: targetAgent } : {}),
      ...(projectId ? { projectId } : {}),
      limit: RECENT_SESSIONS_LIMIT,
      orderBy: "lastTextAt",
      order: "desc",
      // Recent-chats grid renders only title + age, so request the slim column
      // set and skip the COUNT -- the full rows were ~100 KB on the wire.
      slim: true,
      includeTotal: false,
    }).then(
      (res) => {
        if (id !== fetchRef.current) return;
        if (!res.ok || !res.payload) { setSessions([]); setLoading(false); return; }
        const payload = res.payload as SessionIndexListResult;
        setSessions((payload.sessions ?? []).map(indexRowToTagged));
        setLoadedProjectId(projectId);
        setLoading(false);
      },
      () => {
        if (id !== fetchRef.current) return;
        setSessions([]);
        setLoadedProjectId(projectId);
        setLoading(false);
      },
    );
  }, [gw, agents.length, targetAgent, projectId]);

  useEffect(() => {
    doFetch();
    const unsub = gw.onStatus((status) => {
      if (status === "connected") doFetch();
    });
    return unsub;
  }, [gw, doFetch]);

  const scopeReady = loadedProjectId === projectId;
  return {
    sessions: scopeReady ? sessions : [],
    loading: loading || !scopeReady,
    refetch: doFetch,
  };
}

/** One message in a session's tail preview (mirrors the runtime type). */
export type SessionPreviewItem = {
  role: "user" | "assistant" | "tool" | "system" | "other";
  text: string;
};

/**
 * Fetches the last few messages of each given session via `sessions.preview`.
 * The runtime reads only the TAIL of each transcript (not the whole file) and
 * batches every key into one round-trip, so the homepage can show a per-chat
 * preview without pulling full histories. Returns a key -> items map.
 */
export function useSessionPreviews(
  keys: string[],
  opts?: { limit?: number; maxChars?: number },
): { previews: Record<string, SessionPreviewItem[]>; loading: boolean } {
  const gw = useContext(GatewayContext);
  const [previews, setPreviews] = useState<Record<string, SessionPreviewItem[]>>({});
  const [loading, setLoading] = useState(false);
  const fetchRef = useRef(0);
  // Stable string dep so the effect only refires when the key SET changes.
  const keyStr = keys.join("|");
  const limit = opts?.limit ?? 2;
  const maxChars = opts?.maxChars ?? 280;

  useEffect(() => {
    const keyList = keyStr ? keyStr.split("|") : [];
    if (gw.status !== "connected" || keyList.length === 0) {
      setPreviews({});
      setLoading(false);
      return;
    }
    const id = ++fetchRef.current;
    setLoading(true);
    gw.request("sessions.preview", { keys: keyList, limit, maxChars }).then(
      (res) => {
        if (id !== fetchRef.current) return;
        const payload = res.ok ? (res.payload as { previews?: { key: string; items?: SessionPreviewItem[] }[] }) : null;
        const map: Record<string, SessionPreviewItem[]> = {};
        for (const p of payload?.previews ?? []) map[p.key] = p.items ?? [];
        setPreviews(map);
        setLoading(false);
      },
      () => {
        if (id !== fetchRef.current) return;
        setLoading(false);
      },
    );
  }, [gw, keyStr, limit, maxChars]);

  return { previews, loading };
}

// ---------------------------------------------------------------------------
// Infinite sessions -- cursor-paginated for virtualized chat history
// ---------------------------------------------------------------------------

const INFINITE_PAGE_SIZE = 40;

export interface InfiniteSessionsOpts {
  agentId?: string;
  isPinned?: boolean;
  unread?: boolean;
  /** Absent lists every Project, which is what an All-projects scope wants. */
  projectId?: string;
}

export function useInfiniteSessions(opts: InfiniteSessionsOpts = {}): {
  sessions: TaggedSessionRow[];
  totalCount: number;
  loading: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  loadMore: () => void;
  refetch: () => void;
} {
  const { agentId, isPinned, unread, projectId } = opts;
  const gw = useContext(GatewayContext);
  const [sessions, setSessions] = useState<TaggedSessionRow[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(true);
  const fetchRef = useRef(0);
  const scopeKey = `${agentId ?? ""}:${isPinned ?? ""}:${unread ?? ""}:${projectId ?? ""}`;
  const [seededScope, setSeededScope] = useState(scopeKey);
  if (seededScope !== scopeKey) {
    setSeededScope(scopeKey);
    fetchRef.current += 1;
    setSessions([]);
    setTotalCount(0);
    setLoading(true);
    setLoadingMore(false);
    setHasMore(true);
  }

  const doFetch = useCallback((offset: number, append: boolean) => {
    if (gw.status !== "connected") {
      setSessions([]);
      setLoading(false);
      return;
    }

    const id = ++fetchRef.current;
    if (append) setLoadingMore(true);
    else setLoading(true);

    gw.request("session_index.list", {
      ...(agentId ? { agentId } : {}),
      ...(projectId ? { projectId } : {}),
      ...(isPinned != null ? { isPinned } : {}),
      ...(unread != null ? { unread } : {}),
      limit: INFINITE_PAGE_SIZE,
      offset,
      orderBy: "lastTextAt",
      order: "desc",
    }).then(
      (res) => {
        if (id !== fetchRef.current) return;
        if (!res.ok || !res.payload) {
          if (!append) setSessions([]);
          setLoading(false);
          setLoadingMore(false);
          return;
        }
        const payload = res.payload as SessionIndexListResult;
        const rows = (payload.sessions ?? []).map(indexRowToTagged);
        setTotalCount(payload.total ?? 0);
        setHasMore(rows.length === INFINITE_PAGE_SIZE);
        if (append) {
          setSessions((prev) => [...prev, ...rows]);
        } else {
          setSessions(rows);
        }
        setLoading(false);
        setLoadingMore(false);
      },
      () => {
        if (id !== fetchRef.current) return;
        setLoading(false);
        setLoadingMore(false);
      },
    );
  }, [gw, agentId, projectId, isPinned, unread]);

  // Initial fetch
  useEffect(() => {
    setSessions([]);
    setHasMore(true);
    doFetch(0, false);
    const unsub = gw.onStatus((status) => {
      if (status === "connected") {
        setSessions([]);
        setHasMore(true);
        doFetch(0, false);
      }
    });
    return unsub;
  }, [gw, doFetch]);

  const loadMore = useCallback(() => {
    if (loadingMore || !hasMore) return;
    doFetch(sessions.length, true);
  }, [doFetch, sessions.length, loadingMore, hasMore]);

  return { sessions, totalCount, loading, loadingMore, hasMore, loadMore, refetch: () => doFetch(0, false) };
}

// ---------------------------------------------------------------------------
// Session rename (via the sessions.db title authority)
// ---------------------------------------------------------------------------

export async function renameSession(
  gw: GatewayClient,
  sessionKey: string,
  label: string,
): Promise<boolean> {
  const res = await gw.request("sessions.title.set", { sessionKey, title: label || null });
  return !!res.ok;
}

// ---------------------------------------------------------------------------
// Pinned sessions (via session index)
// ---------------------------------------------------------------------------

export interface PinnedSession {
  sessionKey: string;
  label: string | null;
  pinnedAt: string;
}

export function usePinnedSessions(): {
  pins: PinnedSession[];
  loading: boolean;
  refetch: () => void;
  pin: (sessionKey: string, label?: string) => Promise<void>;
  unpin: (sessionKey: string) => Promise<void>;
} {
  const gw = useContext(GatewayContext);
  const [pins, setPins] = useState<PinnedSession[]>([]);
  const [loading, setLoading] = useState(true);
  const fetchRef = useRef(0);

  const doFetch = useCallback(() => {
    if (gw.status !== "connected") {
      setPins([]);
      setLoading(false);
      return;
    }
    const id = ++fetchRef.current;
    setLoading(true);
    // Pinned list renders only label + date, so request the slim column set and
    // skip the COUNT -- full rows for up to 200 pins were a large wire payload.
    gw.request("session_index.list", { isPinned: true, limit: 200, slim: true, includeTotal: false }).then(
      (res) => {
        if (id !== fetchRef.current) return;
        if (res.ok && res.payload) {
          const rows = (res.payload as { sessions: SessionIndexRow[] }).sessions ?? [];
          setPins(rows.map((r) => ({
            sessionKey: r.sessionKey,
            label: r.pinLabel ?? r.title ?? null,
            pinnedAt: r.updatedAt,
          })));
        }
        setLoading(false);
      },
      () => {
        if (id !== fetchRef.current) return;
        setLoading(false);
      },
    );
  }, [gw]);

  useEffect(() => {
    doFetch();
    const unsub = gw.onStatus((status) => {
      if (status === "connected") doFetch();
    });
    return unsub;
  }, [gw, doFetch]);

  useOrchestrationEvents(useCallback((event) => {
    if (event.type === "session_index.updated") doFetch();
  }, [doFetch]));

  const pin = useCallback(async (sessionKey: string, label?: string) => {
    await gw.request("session_index.pin", { sessionKey, label });
  }, [gw]);

  const unpin = useCallback(async (sessionKey: string) => {
    await gw.request("session_index.unpin", { sessionKey });
  }, [gw]);

  return { pins, loading, refetch: doFetch, pin, unpin };
}

// ---------------------------------------------------------------------------
// Skills mutations (on-demand, not continuous)
// ---------------------------------------------------------------------------

export async function updateSkill(
  gw: GatewayClient,
  skillKey: string,
  opts: { enabled?: boolean; apiKey?: string; env?: Record<string, string> },
): Promise<void> {
  const res = await gw.request("skills.update", { skillKey, ...opts });
  if (!res.ok) {
    throw new Error(res.error?.message ?? "skills.update failed");
  }
  await skillsMonitor.refresh();
}

export interface InstallResult {
  message: string;
  stillMissing: boolean;
  stderr?: string;
}

export async function installSkillDep(
  gw: GatewayClient,
  skillName: string,
  installId: string,
): Promise<InstallResult> {
  const res = await gw.request("skills.install", {
    name: skillName,
    installId,
    timeoutMs: 120_000,
  });
  if (!res.ok) {
    throw new Error(res.error?.message ?? "skills.install failed");
  }
  const payload = res.payload as {
    message?: string;
    stderr?: string;
  } | undefined;

  await skillsMonitor.refresh();

  // Check whether the skill still has missing deps after refresh
  const updated = skillsMonitor.data?.skills.find((s) => s.name === skillName);
  const stillMissing = updated
    ? updated.missing.bins.length > 0 || updated.missing.env.length > 0
    : false;

  return {
    message: payload?.message ?? "Installed",
    stillMissing,
    stderr: payload?.stderr || undefined,
  };
}

// ---------------------------------------------------------------------------
// Skill files (preview modal: list a skill's dir, read one file)
// ---------------------------------------------------------------------------

export interface SkillFileEntry {
  path: string;
  size: number;
}

export interface SkillFileContent {
  path: string;
  encoding: "utf8" | "base64";
  content: string;
  truncated?: boolean;
}

export type SkillFileScope =
  | { kind: "global" }
  | { kind: "workspace"; workspaceDir?: string; agentId?: string }
  | {
      kind: "project";
      projectId: string;
      library?: "skills" | "skill-data";
    };

function skillFileScopeParams(
  scope: SkillFileScope,
): Record<string, unknown> {
  if (scope.kind === "project") return { scope };
  if (scope.kind === "workspace") {
    return {
      workspaceDir: scope.workspaceDir,
      agentId: scope.agentId,
    };
  }
  return {};
}

/** List files from one explicitly selected skill scope (recursive, capped). */
export async function listSkillFiles(
  gw: GatewayClient,
  name: string,
  scope: SkillFileScope,
): Promise<SkillFileEntry[]> {
  const res = await gw.request("skills.files", {
    name,
    ...skillFileScopeParams(scope),
  });
  if (!res.ok) {
    throw new Error(res.error?.message ?? "skills.files failed");
  }
  return (res.payload as { files?: SkillFileEntry[] })?.files ?? [];
}

/** Read a single file from a skill's directory (sandboxed to the skill dir). */
export async function readSkillFile(
  gw: GatewayClient,
  name: string,
  path: string,
  scope: SkillFileScope,
): Promise<SkillFileContent> {
  const res = await gw.request("skills.files", {
    name,
    path,
    ...skillFileScopeParams(scope),
  });
  if (!res.ok) {
    throw new Error(res.error?.message ?? "skills.files failed");
  }
  return res.payload as SkillFileContent;
}

/** One correction an agent collected while using a skill. */
export interface SkillNoteEntry {
  text: string;
  /** The date the note carries, as `YYYY-MM-DD`, or null when it has none. */
  date: string | null;
}

/** Where a set of notes lives: shared here, one agent's own, or a project's. */
export type SkillNoteSourceKind = "shared" | "agent" | "project";

export interface SkillNoteSource {
  kind: SkillNoteSourceKind;
  entries: SkillNoteEntry[];
}

export interface SkillNotes {
  /** The agent whose own notes were read, when the runtime can name it. */
  agentId?: string;
  /** Newest entry first within each source; empty when nothing was collected. */
  sources: SkillNoteSource[];
}

/** Read one skill's accumulated notes. Read-only: nothing here edits them. */
export async function fetchSkillNotes(
  gw: GatewayClient,
  name: string,
  scope: SkillFileScope,
): Promise<SkillNotes> {
  const res = await gw.request("skills.notes", {
    name,
    ...skillFileScopeParams(scope),
  });
  if (!res.ok) {
    throw new Error(res.error?.message ?? "skills.notes failed");
  }
  const payload = (res.payload ?? {}) as Partial<SkillNotes>;
  return { agentId: payload.agentId, sources: payload.sources ?? [] };
}

// ---------------------------------------------------------------------------
// Agent files (per-agent, on-demand fetch via runtime)
// ---------------------------------------------------------------------------

export interface AgentFileEntry {
  name: string;
  path: string;
  missing: boolean;
  size?: number;
  updatedAtMs?: number;
  content?: string;
}

interface AgentFilesResult {
  files: AgentFileEntry[];
  loading: boolean;
  error: string | null;
  refetch: () => void;
}

interface FilesListPayload {
  agentId: string;
  workspace: string;
  files: AgentFileEntry[];
}

interface FileGetPayload {
  agentId: string;
  workspace: string;
  file: AgentFileEntry;
}

async function fetchAgentFiles(
  gw: GatewayClient,
  agentId: string,
): Promise<AgentFileEntry[]> {
  // 1) List files for the agent
  const listRes = await gw.request("agents.files.list", { agentId });
  if (!listRes.ok || !listRes.payload) {
    throw new Error(listRes.error?.message ?? "agents.files.list failed");
  }
  const { files } = listRes.payload as FilesListPayload;

  // 2) Fetch content for each file that exists
  const existing = files.filter((f) => !f.missing);
  const withContent = await Promise.all(
    existing.map(async (f) => {
      try {
        const res = await gw.request("agents.files.get", { agentId, name: f.name });
        if (res.ok && res.payload) {
          return (res.payload as FileGetPayload).file;
        }
        return f;
      } catch {
        return f;
      }
    }),
  );

  // Build a map of files with content, then return the full list
  // preserving order and including missing files
  const contentMap = new Map(withContent.map((f) => [f.name, f]));
  const result = files.map((f) => contentMap.get(f.name) ?? f);

  return result;
}

/**
 * Fetch all workspace files for a specific agent.
 * Re-fetches when agentId changes or runtime reconnects.
 */
export function useAgentFiles(agentId: string | undefined): AgentFilesResult {
  const gw = useContext(GatewayContext);
  const [files, setFiles] = useState<AgentFileEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const fetchRef = useRef(0);

  const doFetch = useCallback(() => {
    if (!agentId || gw.status !== "connected") {
      setFiles([]);
      setLoading(false);
      return;
    }

    const id = ++fetchRef.current;
    setLoading(true);
    setError(null);

    fetchAgentFiles(gw, agentId).then(
      (result) => {
        if (id !== fetchRef.current) return; // stale
        setFiles(result);
        setLoading(false);
      },
      (err) => {
        if (id !== fetchRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      },
    );
  }, [gw, agentId]);

  useEffect(() => {
    doFetch();

    // Re-fetch when runtime reconnects
    const unsub = gw.onStatus((status) => {
      if (status === "connected") doFetch();
    });
    return unsub;
  }, [gw, agentId, doFetch]);

  return { files, loading, error, refetch: doFetch };
}

/**
 * Save a single agent workspace file.
 * Returns the updated file entry on success, or throws on failure.
 */
export async function saveAgentFile(
  gw: GatewayClient,
  agentId: string,
  name: string,
  content: string,
): Promise<AgentFileEntry> {
  const res = await gw.request("agents.files.set", { agentId, name, content });
  if (!res.ok || !res.payload) {
    throw new Error(res.error?.message ?? "agents.files.set failed");
  }
  return (res.payload as FileGetPayload).file;
}

export async function deleteAgent(
  gw: GatewayClient,
  agentId: string,
  moveFilesToDefault: boolean,
): Promise<{ deleted: boolean; agentId: string }> {
  const res = await gw.request("agent.delete", { agentId, moveFilesToDefault });
  if (!res.ok) {
    throw new Error(res.error?.message ?? "agent.delete failed");
  }
  await agentsMonitor.refresh();
  return res.payload as { deleted: boolean; agentId: string };
}

// ---------------------------------------------------------------------------
// Agent tags
// ---------------------------------------------------------------------------

export interface TagInfo {
  tag: string;
  position: number;
  agentCount: number;
}

export function useAllTags(): {
  tags: TagInfo[];
  loading: boolean;
  refetch: () => void;
} {
  const gw = useContext(GatewayContext);
  const [tags, setTags] = useState<TagInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const fetchRef = useRef(0);

  const doFetch = useCallback(() => {
    if (gw.status !== "connected") {
      setTags([]);
      setLoading(false);
      return;
    }
    const id = ++fetchRef.current;
    setLoading(true);
    gw.request("agent-tags.list", {}).then(
      (res) => {
        if (id !== fetchRef.current) return;
        if (res.ok && res.payload) {
          setTags((res.payload as { tags: TagInfo[] }).tags ?? []);
        }
        setLoading(false);
      },
      () => {
        if (id !== fetchRef.current) return;
        setLoading(false);
      },
    );
  }, [gw]);

  useEffect(() => {
    doFetch();
    const unsub = gw.onStatus((status) => {
      if (status === "connected") doFetch();
    });
    return unsub;
  }, [gw, doFetch]);

  return { tags, loading, refetch: doFetch };
}

export function useAgentTags(agentId: string | undefined): {
  tags: string[];
  loading: boolean;
  refetch: () => void;
} {
  const gw = useContext(GatewayContext);
  const [tags, setTags] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const fetchRef = useRef(0);

  const doFetch = useCallback(() => {
    if (!agentId || gw.status !== "connected") {
      setTags([]);
      setLoading(false);
      return;
    }
    const id = ++fetchRef.current;
    setLoading(true);
    gw.request("agent-tags.get", { agentId }).then(
      (res) => {
        if (id !== fetchRef.current) return;
        if (res.ok && res.payload) {
          setTags((res.payload as { tags: string[] }).tags ?? []);
        }
        setLoading(false);
      },
      () => {
        if (id !== fetchRef.current) return;
        setLoading(false);
      },
    );
  }, [gw, agentId]);

  useEffect(() => {
    doFetch();
    const unsub = gw.onStatus((status) => {
      if (status === "connected") doFetch();
    });
    return unsub;
  }, [gw, agentId, doFetch]);

  return { tags, loading, refetch: doFetch };
}

export async function setAgentTagsRpc(
  gw: GatewayClient,
  agentId: string,
  tags: string[],
): Promise<void> {
  const res = await gw.request("agent-tags.set", { agentId, tags });
  if (!res.ok) {
    throw new Error(res.error?.message ?? "agent-tags.set failed");
  }
}

export async function reorderTagsRpc(
  gw: GatewayClient,
  tags: string[],
): Promise<void> {
  const res = await gw.request("agent-tags.reorder", { tags });
  if (!res.ok) {
    throw new Error(res.error?.message ?? "agent-tags.reorder failed");
  }
}

// ---------------------------------------------------------------------------
// Prompt config hooks
// ---------------------------------------------------------------------------

export type SkillsConfig = {
  forceLoaded: string[];
  hinted: string[];
};

export type PromptConfig = {
  version: 1 | 2;
  basePrompt: {
    mode: "none" | "custom";
    customText?: string;
  };
  bootstrap: {
    standard: Record<string, boolean>;
    custom: Array<{ path: string; enabled: boolean }>;
  };
  plugin: {
    jobContext: boolean;
    skillPreload: boolean;
    prependText?: string;
    appendText?: string;
  };
  skills?: SkillsConfig;
};

export type PromptPreviewSection = {
  name: string;
  chars: number;
  enabled: boolean;
};

export function usePromptConfig(agentId: string | undefined): {
  config: PromptConfig | null;
  isDefault: boolean;
  availableFiles: string[];
  loading: boolean;
  error: string | null;
  refetch: () => void;
} {
  const gw = useContext(GatewayContext);
  const [config, setConfig] = useState<PromptConfig | null>(null);
  const [isDefault, setIsDefault] = useState(true);
  const [availableFiles, setAvailableFiles] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const fetchRef = useRef(0);

  const doFetch = useCallback(() => {
    if (!agentId || gw.status !== "connected") {
      setConfig(null);
      setLoading(false);
      return;
    }
    const id = ++fetchRef.current;
    setLoading(true);
    setError(null);
    gw.request("prompt-config.get", { agentId }).then(
      (res) => {
        if (id !== fetchRef.current) return;
        if (res.ok && res.payload) {
          const p = res.payload as { config: PromptConfig; isDefault: boolean; availableFiles?: string[] };
          setConfig(p.config);
          setIsDefault(p.isDefault);
          setAvailableFiles(p.availableFiles ?? []);
        } else {
          setError(res.error?.message ?? "Failed to load prompt config");
        }
        setLoading(false);
      },
      (err) => {
        if (id !== fetchRef.current) return;
        setError(err?.message ?? "Request failed");
        setLoading(false);
      },
    );
  }, [gw, agentId]);

  useEffect(() => {
    doFetch();
  }, [doFetch]);

  return { config, isDefault, availableFiles, loading, error, refetch: doFetch };
}

export async function savePromptConfig(
  gw: GatewayClient,
  agentId: string,
  config: PromptConfig,
): Promise<void> {
  const res = await gw.request("prompt-config.set", { agentId, config });
  if (!res.ok) {
    throw new Error(res.error?.message ?? "prompt-config.set failed");
  }
}

export function usePromptPreview(agentId: string | undefined): {
  sections: PromptPreviewSection[];
  config: PromptConfig | null;
  loading: boolean;
  error: string | null;
  refetch: () => void;
} {
  const gw = useContext(GatewayContext);
  const [sections, setSections] = useState<PromptPreviewSection[]>([]);
  const [config, setConfig] = useState<PromptConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const fetchRef = useRef(0);

  const doFetch = useCallback(() => {
    if (!agentId || gw.status !== "connected") {
      setSections([]);
      setLoading(false);
      return;
    }
    const id = ++fetchRef.current;
    setLoading(true);
    setError(null);
    gw.request("prompt-config.preview", { agentId }).then(
      (res) => {
        if (id !== fetchRef.current) return;
        if (res.ok && res.payload) {
          const p = res.payload as { sections: PromptPreviewSection[]; config: PromptConfig };
          setSections(p.sections);
          setConfig(p.config);
        } else {
          setError(res.error?.message ?? "Failed to load preview");
        }
        setLoading(false);
      },
      (err) => {
        if (id !== fetchRef.current) return;
        setError(err?.message ?? "Request failed");
        setLoading(false);
      },
    );
  }, [gw, agentId]);

  useEffect(() => {
    doFetch();
  }, [doFetch]);

  return { sections, config, loading, error, refetch: doFetch };
}

export async function copyPromptConfig(
  gw: GatewayClient,
  fromAgentId: string,
  toAgentId: string,
): Promise<void> {
  const res = await gw.request("prompt-config.copy", { fromAgentId, toAgentId });
  if (!res.ok) {
    throw new Error(res.error?.message ?? "prompt-config.copy failed");
  }
}

export async function getPromptConfigDefaults(
  gw: GatewayClient,
): Promise<Record<string, PromptConfig>> {
  const res = await gw.request("prompt-config.defaults", {});
  if (!res.ok || !res.payload) {
    throw new Error(res.error?.message ?? "prompt-config.defaults failed");
  }
  return (res.payload as { defaults: Record<string, PromptConfig> }).defaults;
}

export async function getSkillDefaults(
  gw: GatewayClient,
  agentId: string,
): Promise<SkillsConfig> {
  // Despite the name, this returns the agent's **actual** force-loaded /
  // hinted skills (from prompt-config.json), falling back to role defaults
  // only when the agent has no stored config yet. The old implementation
  // called `prompt-config.skill-defaults` directly, which returned role-level
  // defaults (NANO_BASELINE + SECURITY for any non-built-in id) -- so
  // runtime-forged agents like `merit` appeared to have none of the skills
  // their pack actually installed. We now read the real config; if it's the
  // defaults sentinel (`isDefault: true`), the skills array is empty -- at
  // which point we fall through to the role-defaults endpoint.
  const configRes = await gw.request("prompt-config.get", { agentId });
  if (configRes.ok && configRes.payload) {
    const payload = configRes.payload as {
      config?: { skills?: { forceLoaded?: string[]; hinted?: string[] } };
      isDefault?: boolean;
    };
    const skills = payload.config?.skills;
    const hasAny =
      (skills?.forceLoaded && skills.forceLoaded.length > 0) ||
      (skills?.hinted && skills.hinted.length > 0);
    if (!payload.isDefault && hasAny) {
      return {
        forceLoaded: skills?.forceLoaded ?? [],
        hinted: skills?.hinted ?? [],
      };
    }
  }
  // Fallback: agent has no stored config yet, or stored skills are empty.
  // Return the role-level defaults so the UI has something to show.
  const res = await gw.request("prompt-config.skill-defaults", { agentId });
  if (!res.ok || !res.payload) {
    return { forceLoaded: [], hinted: [] };
  }
  const payload = res.payload as { forceLoaded: string[]; hinted: string[] };
  return { forceLoaded: payload.forceLoaded, hinted: payload.hinted };
}

export async function saveSkillsConfig(
  gw: GatewayClient,
  agentId: string,
  skills: SkillsConfig,
): Promise<boolean> {
  const res = await gw.request("prompt-config.update-skills", { agentId, skills });
  return res.ok === true;
}
