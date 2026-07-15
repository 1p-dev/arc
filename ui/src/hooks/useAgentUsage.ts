import { useCallback, useContext, useEffect, useSyncExternalStore } from "react";
import { GatewayContext } from "@/gateway/store";

/**
 * Per-agent usage signal, mirrored from the gateway (plugin-state.json) and
 * cached in localStorage for an instant first paint. Drives the ordering of
 * the agent selector, the agents page, and the new-chat quick-switch row.
 *
 * Recorded when the operator actually starts a chat with an agent (the first
 * message of a chat, fired centrally from AgentRuntimeProvider regardless of
 * which page hosts the thread) -- NOT when the orchestrator spins up a
 * subagent. `main` is always pinned first by the ranking helpers regardless of
 * usage, so it never drops out of the lists.
 *
 * State lives in a single module-level store so that recording from anywhere
 * (e.g. the chat provider) updates every consumer -- the homepage row, the
 * selector, and the agents page -- in the same tick.
 */
export interface AgentUsageEntry {
  count: number;
  lastUsedAt: number;
}
export type AgentUsageMap = Record<string, AgentUsageEntry>;

const LOCAL_KEY = "aa:agentUsage";

// Each whole unit of ln(1 + count) is worth this much "recency" -- so a
// frequently-used agent floats up, but a more recently-used one still wins
// across any meaningful time gap. Recency dominates; frequency only breaks
// near-ties. ~45 min per ln-unit (≈ count 2 -> +31min, count 7 -> +94min).
const FREQUENCY_WEIGHT_MS = 45 * 60 * 1000;

// ---------------------------------------------------------------------------
// Shared store
// ---------------------------------------------------------------------------

interface GatewayLike {
  request?: (method: string, params: unknown) => Promise<{ ok?: boolean; payload?: unknown }>;
  status?: string;
}

function readLocal(): AgentUsageMap {
  try {
    const raw = localStorage.getItem(LOCAL_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") return parsed as AgentUsageMap;
    }
  } catch { /* ignore malformed storage */ }
  return {};
}

let store: AgentUsageMap = readLocal();
let hydrationState: "idle" | "loading" | "ready" = "idle";
let storeSnapshot = { usage: store, ready: false };
const listeners = new Set<() => void>();

function emit(): void {
  for (const l of listeners) l();
}

function setStore(next: AgentUsageMap): void {
  store = next;
  try { localStorage.setItem(LOCAL_KEY, JSON.stringify(next)); } catch { /* ignore */ }
  storeSnapshot = { usage: store, ready: storeSnapshot.ready };
  emit();
}

function settleHydration(next?: AgentUsageMap): void {
  hydrationState = "ready";
  if (next) {
    store = next;
    try { localStorage.setItem(LOCAL_KEY, JSON.stringify(next)); } catch { /* ignore */ }
  }
  storeSnapshot = { usage: store, ready: true };
  emit();
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/**
 * Record one chat-start for an agent: optimistic local bump (instant ranking
 * change everywhere) + server persist (canonical map wins on reply). Safe to
 * call from anywhere, with or without a connected gateway.
 */
export function recordAgentUsage(gw: GatewayLike | null | undefined, agentId: string): void {
  if (!agentId) return;
  const cur = store[agentId] ?? { count: 0, lastUsedAt: 0 };
  setStore({ ...store, [agentId]: { count: cur.count + 1, lastUsedAt: Date.now() } });
  try {
    gw?.request?.("agent-usage.record", { agentId })
      .then((res) => {
        const map = res?.ok ? (res.payload as { usage?: AgentUsageMap } | undefined)?.usage : undefined;
        if (map && typeof map === "object") setStore(map);
      })
      .catch(() => { /* keep optimistic value */ });
  } catch { /* gateway not request-capable */ }
}

// ---------------------------------------------------------------------------
// Ranking
// ---------------------------------------------------------------------------

/**
 * A single comparable score per agent. Higher = should rank earlier. Combines
 * last-used recency (dominant) with a logarithmic frequency bonus.
 */
export function agentUsageScore(entry?: AgentUsageEntry): number {
  if (!entry || !entry.lastUsedAt) return 0;
  return entry.lastUsedAt + FREQUENCY_WEIGHT_MS * Math.log1p(Math.max(0, entry.count));
}

/**
 * Rank agents "most useful first": `main` is always pinned to the front, then
 * the rest by usage score (recency + frequency). Agents with equal score (e.g.
 * all unused on a fresh instance) fall back to `preferredOrder` first, then
 * name, so the tail is stable and can lead with a chosen default set. Returns a
 * new array; never mutates the input.
 */
export function rankAgentsByUsage<T extends { id: string; name?: string; isDefault?: boolean }>(
  agents: T[],
  usage: AgentUsageMap,
  preferredOrder: string[] = [],
): T[] {
  const prefRank = (id: string): number => {
    const i = preferredOrder.indexOf(id);
    return i === -1 ? Number.MAX_SAFE_INTEGER : i;
  };
  return [...agents].sort((a, b) => {
    const aMain = a.id === "main";
    const bMain = b.id === "main";
    if (aMain !== bMain) return aMain ? -1 : 1;
    const sa = agentUsageScore(usage[a.id]);
    const sb = agentUsageScore(usage[b.id]);
    if (sa !== sb) return sb - sa;
    const pa = prefRank(a.id);
    const pb = prefRank(b.id);
    if (pa !== pb) return pa - pb;
    return (a.name || a.id).localeCompare(b.name || b.id);
  });
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

export interface UseAgentUsage {
  usage: AgentUsageMap;
  /** The gateway-backed usage order has settled (successfully or fail-open). */
  ready: boolean;
  /** Record one chat-start for an agent (optimistic + server). */
  record: (agentId: string) => void;
}

export function useAgentUsage(): UseAgentUsage {
  const gw = useContext(GatewayContext);
  const snapshot = useSyncExternalStore(subscribe, () => storeSnapshot);

  // Hydrate from the gateway once per session -- server is the source of truth
  // across devices. Falls back silently to the local cache if the RPC isn't
  // available yet (e.g. plugin not redeployed).
  useEffect(() => {
    const hydrate = () => {
      if (hydrationState !== "idle" || gw.status !== "connected") return;
      hydrationState = "loading";
      try {
        void gw.request("agent-usage.get", {}).then((res) => {
          const map = res?.ok && res.payload ? (res.payload as { usage?: AgentUsageMap }).usage : undefined;
          settleHydration(map && typeof map === "object" ? map : undefined);
        }).catch(() => settleHydration());
      } catch {
        settleHydration();
      }
    };

    hydrate();
    return gw.onStatus((status) => {
      if (status === "connected") hydrate();
    });
  }, [gw]);

  const record = useCallback((agentId: string) => recordAgentUsage(gw, agentId), [gw]);

  return { usage: snapshot.usage, ready: snapshot.ready, record };
}
