import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { readAgentHarness, type AgentHarness } from "@/lib/harness-agents";
import {
  DEFAULT_POOL_ID,
  DEFAULT_POOL_NAME,
  listAccountPools,
  type AccountPool,
} from "./accountPools";
import { chatPoolWrites, subscribeChatPoolChanges, useChatPoolWrites } from "./chatPoolChanges";
import type { GatewayClient } from "./client";
import { harnessesWithoutReason, withSettingsFaults } from "./coderSettingsFaults";
import {
  HARNESS_POOL_METHOD,
  HARNESS_POOL_POLL_MS,
  harnessSettingsFault,
  type HarnessPoolSession,
  type HarnessPoolView,
  type HarnessSettingsFault,
  type HarnessTransportMode,
} from "./harnessPool";
import { useGateway, useGatewayStatus } from "./hooks";
import { subscribeModelCatalogRevision } from "./modelCatalogRevision";
import { useVisiblePolling } from "./useVisiblePolling";

/**
 * Typed data layer for the T-1214 Admin > Harnesses manager page.
 *
 * All runtime-backed reads/writes for items 1–5 live behind one interface
 * (`HarnessManagerDataSource`) so the real page uses the gateway, tests and
 * galleries can inject a fake cleanly, and any RPC shape update lands in one file.
 *
 * When a runtime RPC has not landed yet (`unknown method` / `not implemented`),
 * reads resolve `{ supported: false }` so the UI renders a quiet "Not available yet"
 * and never shows fake values.
 */

export type SupportedResult<T> = { supported: true; data: T } | { supported: false };

// ── Item 1: machines.list / machines.get ────────────────────────────────────

export type MachineSetupItem = {
  name: string;
  kind: "harness" | "tool";
  installed: boolean;
  signedIn?: boolean;
  version?: string;
  checkedAt: number;
};

export type MachineRoom = {
  memoryMb?: number;
  diskFreeMb?: number;
  cores?: number;
  measuredAt: number;
};

export type MachineConnectionState = "online" | "offline" | "unprobed" | "damaged";

export type MachineSeatSummary = {
  claimId?: string;
  sessionKey?: string;
  sessionLabel?: string;
  agentId?: string;
  division?: string;
  task?: string;
  reason?: string;
  kind?: "exclusive" | "shared";
  expiresAt?: number;
  since?: number;
};

export type UnlistedPairedComputer = {
  nodeId: string;
  displayName?: string;
  connected?: boolean;
  online?: boolean;
  platform?: string;
  hardware?: string;
  memoryGb?: number;
  cpu?: string;
  access?: string;
  runsCommands?: boolean;
};

export type MachineListItem = {
  name: string;
  kind: "local" | "ssh" | "sidekick" | "damaged";
  nodeId?: string;
  displayName?: string;
  online: boolean;
  connectionState?: MachineConnectionState;
  platform?: string;
  osLabel?: string;
  hardware?: string;
  memoryGb?: number;
  cpu?: string;
  runsCommands?: boolean;
  address?: { host: string; port: number; user: string; keyRef: string };
  damage?: string;
  setup: MachineSetupItem[];
  room?: MachineRoom;
  notes: string;
  runningCount: number;
  queuedCount?: number;
  seats?: MachineSeatSummary[];
  /** Optional ceiling per machine (`null` = None by default). */
  seatLimit: number | null;
};

export type MachinesListResponse = {
  now: number;
  machines: MachineListItem[];
  unlistedComputers?: UnlistedPairedComputer[];
};

// ── Item 2: harnesses.overview.get ──────────────────────────────────────────

export type CoderProjectRef = {
  id: string;
  name: string;
  defaultPoolId: string | null;
  defaultPoolName?: string | null;
  /** The project's saved list, from the overview; from already-loaded projects when the overview has none. */
  allowedPools?: string[];
};

export type EffectivePoolSource = "session" | "project" | "agent" | "harness" | "legacy";

export type CoderEffectivePool = {
  poolId: string | null;
  poolName: string | null;
  source: EffectivePoolSource;
  unreadable: boolean;
  sourceProjectId?: string;
  sourceProjectName?: string;
  /** What is wrong with the harness's saved settings when they are why it is unreadable. The page adds it. */
  settingsFault?: HarnessSettingsFault;
};

export type EffectiveHarnessPoolResponse = {
  sessionKey: string;
  harness: string;
  projectId: string | null;
  source: EffectivePoolSource;
  poolId: string | null;
  poolName: string | null;
  unreadable: boolean;
};

export type CoderRunningSessionRef = {
  sessionKey: string;
  label?: string;
  projectId?: string;
  /** Which project the chat is in could not be read, so neither can the pool that pays for it. */
  projectUnreadable?: boolean;
  /** With `projectUnreadable`: the chat's own pool, where it pays whatever the project allows. */
  heldPoolId?: string;
  lastActivityAt: number;
};

export type SignInStoreId = "default" | "file";

export type CoderMachineSignInSummary = {
  storeId: SignInStoreId | string;
  email: string | null;
  plan?: string;
  /** Coders always run on an isolated store ("Isolated store"); Arc never reads a desktop app sign-in (D-1215). */
  isolated: boolean;
};

export type HarnessCoderOverviewRow = {
  agentId: string;
  name: string;
  harnessId: string;
  harnessName: string;
  transportMode: HarnessTransportMode;
  /** Machine name, or `null` for `local` (Arc's own computer). */
  machine: string | null;
  machineKind: "local" | "sidekick" | "ssh";
  machineOnline: boolean;
  mayChange: AgentHarness["mayChange"];
  projects: CoderProjectRef[];
  agentPoolId: string | null;
  effectivePool?: CoderEffectivePool;
  effectivePoolByProject?: Record<string, CoderEffectivePool>;
  machineSignIn?: CoderMachineSignInSummary | null;
  seat?: { running: number; limit: number | null; queued?: number; resource?: string } | null;
  runningCount: number;
  runningSessions: CoderRunningSessionRef[];
};

export type AvailableMachineOption = {
  name: string;
  kind: "local" | "sidekick";
  online: boolean;
  displayName?: string;
  nodeId?: string;
};

export type HarnessesOverviewResponse = {
  now: number;
  coders: HarnessCoderOverviewRow[];
  projects: CoderProjectRef[];
  /** The projects, or which coders they hold, could not be read: a coder's empty `projects` does not mean it has none. */
  projectsUnreadable?: boolean;
  availableMachines: AvailableMachineOption[];
};

// ── Item 4: harnesses.signIns.list / harnesses.signIns.reauth ───────────────

export type MachineSignInStoreKind =
  | "default"
  | "file"
  | "isolated-file"
  | "default-posix"
  | "desktop-shared";

export type MachineSignInRecord = {
  id: string;
  storeId: SignInStoreId | string;
  harness: string;
  machine: string;
  nodeId: string;
  home?: string;
  storeKind: MachineSignInStoreKind;
  isolated: boolean;
  reauthAllowed?: boolean;
  label?: string;
  profileId?: string;
  customName?: string;
  signedIn: boolean;
  email: string | null;
  plan?: string;
  checkedAt?: number;
  probeStatus: "ok" | "offline" | "not_installed" | "error" | "not_checked";
  probeError?: string;
  reauthInProgress?: boolean;
  agentIds: string[];
  limitHitsToday: number;
  lastLimitHitAt?: number;
};

export type HarnessesSignInsListResponse = {
  now: number;
  harness: string;
  signIns: MachineSignInRecord[];
};

export type SignInReauthResponse = {
  ok: true;
  status: "started" | "already_running";
  machine: string;
  nodeId: string;
  storeId: SignInStoreId | string;
  message?: string;
};

export type ConfirmSignInIdentityRefused = { ok: false; code?: string; message: string };

export type ConfirmSignInIdentityResponse = { ok: true } | ConfirmSignInIdentityRefused;

/** Narrows a confirm response to its refusal (the UI builds without strictNullChecks, so `!res.ok` alone doesn't). */
export function isConfirmSignInIdentityRefused(
  res: ConfirmSignInIdentityResponse,
): res is ConfirmSignInIdentityRefused {
  return res.ok === false;
}

// ── Item 5: harnesses.quota.get / harnesses.quota.refresh (plan.md) ─────────

export type MachineQuotaBucket = {
  id: string;
  name: string;
  window: string;
  remainingPercent: number;
  usedPercent: number;
  remainingFraction: number;
  resetAt?: number;
};

export type MachineQuotaGroup = {
  id: string;
  name: string;
  description?: string;
  buckets: MachineQuotaBucket[];
  minRemainingPercent: number;
  holdingStarts: boolean;
  holdReason?: string;
};

export type MachineQuotaSnapshot = {
  status: "ok" | "not_reported";
  reason?: "unsupported_version" | "not_installed" | "offline" | "command_failed" | "not_read_yet";
  observedAt?: number;
  readAt?: number;
  stale?: boolean;
  nextRefreshAt?: number;
  groups: MachineQuotaGroup[];
  startHold?: {
    thresholdPercent: number;
    overrideActive: boolean;
    heldGroups: string[];
  };
};

export type HarnessesQuotaResponse = {
  harness: string;
  now: number;
  hold: { thresholdPercent: number };
  machines: Array<{
    nodeId: string;
    storeId?: string;
    displayName: string;
    online: boolean;
    quota: MachineQuotaSnapshot;
  }>;
  refreshedNodeIds?: string[];
  throttledNodeIds?: string[];
};

// ── Unified data-source interface ───────────────────────────────────────────

export interface HarnessManagerDataSource {
  getMachines(filters?: {
    harness?: string;
    division?: string;
    agent?: string;
    task?: string;
  }): Promise<SupportedResult<MachinesListResponse>>;
  getMachine(name: string): Promise<SupportedResult<{ now: number; machine: MachineListItem }>>;
  getOverview(agentId?: string): Promise<SupportedResult<HarnessesOverviewResponse>>;
  getEffectivePool(params: {
    sessionKey: string;
    harness: string;
  }): Promise<SupportedResult<EffectiveHarnessPoolResponse>>;
  setMachineSeatLimit(name: string, limit: number | null): Promise<{ name: string; seatLimit: number | null }>;
  listSignIns(params?: {
    harness?: string;
    machine?: string;
    nodeId?: string;
  }): Promise<SupportedResult<HarnessesSignInsListResponse>>;
  refreshSignIns(params?: {
    harness?: string;
    machine?: string;
    nodeId?: string;
    storeId?: string;
  }): Promise<SupportedResult<HarnessesSignInsListResponse>>;
  reauthSignIn(params: {
    harness: string;
    machine: string;
    nodeId?: string;
    storeId: string;
  }): Promise<SignInReauthResponse>;
  confirmIdentity?(params: {
    harness: string;
    machine: string;
    storeId: string;
  }): Promise<ConfirmSignInIdentityResponse>;
  getQuota(
    harness: string,
    opts?: { nodeId?: string; storeId?: string },
  ): Promise<SupportedResult<HarnessesQuotaResponse>>;
  refreshQuota(
    harness: string,
    opts?: { nodeId?: string; storeId?: string },
  ): Promise<SupportedResult<HarnessesQuotaResponse>>;
}

export function isUnsupportedRpcMessage(message: string | undefined): boolean {
  if (!message) return false;
  return /unknown method|not found|not implemented|unhandled method/i.test(message);
}

type RequestGateway = Pick<GatewayClient, "request">;

async function requestOptional<T>(
  gw: RequestGateway,
  method: string,
  params: Record<string, unknown>,
): Promise<SupportedResult<T>> {
  const res = await gw.request(method, params);
  if (!res?.ok) {
    const msg = (res?.error as { message?: string } | undefined)?.message;
    if (!res || isUnsupportedRpcMessage(msg)) {
      return { supported: false };
    }
    throw new Error(msg ?? `${method} failed`);
  }
  return { supported: true, data: res.payload as T };
}

export function createGatewayHarnessManagerSource(gw: RequestGateway): HarnessManagerDataSource {
  return {
    getMachines: (filters) =>
      requestOptional<MachinesListResponse>(gw, "machines.list", filters ? { ...filters } : {}),
    getMachine: (name) => requestOptional<{ now: number; machine: MachineListItem }>(gw, "machines.get", { name }),
    getOverview: (agentId) =>
      requestOptional<HarnessesOverviewResponse>(
        gw,
        "harnesses.overview.get",
        agentId ? { agentId } : {},
      ),
    getEffectivePool: ({ sessionKey, harness }) =>
      requestOptional<EffectiveHarnessPoolResponse>(gw, "harnesses.pool.effective", { sessionKey, harness }),
    async setMachineSeatLimit(name, limit) {
      const res = await gw.request("machines.seatLimit.set", { name, limit });
      if (!res?.ok) {
        const msg = (res?.error as { message?: string } | undefined)?.message;
        throw new Error(msg ?? "machines.seatLimit.set failed");
      }
      const payload = (res.payload ?? {}) as { name?: string; seatLimit?: number | null };
      return {
        name: typeof payload.name === "string" ? payload.name : name,
        seatLimit: typeof payload.seatLimit === "number" ? payload.seatLimit : null,
      };
    },
    listSignIns: (params) =>
      requestOptional<HarnessesSignInsListResponse>(gw, "harnesses.signIns.list", {
        ...(params?.harness ? { harness: params.harness } : {}),
        ...(params?.machine ? { machine: params.machine } : {}),
        ...(params?.nodeId ? { nodeId: params.nodeId } : {}),
      }),
    refreshSignIns: (params) =>
      requestOptional<HarnessesSignInsListResponse>(gw, "harnesses.signIns.refresh", {
        ...(params?.harness ? { harness: params.harness } : {}),
        ...(params?.machine ? { machine: params.machine } : {}),
        ...(params?.nodeId ? { nodeId: params.nodeId } : {}),
        ...(params?.storeId ? { storeId: params.storeId } : {}),
      }),
    async reauthSignIn(params) {
      const res = await gw.request("harnesses.signIns.reauth", params);
      if (!res?.ok) {
        const msg = (res?.error as { message?: string } | undefined)?.message;
        throw new Error(msg ?? "harnesses.signIns.reauth failed");
      }
      return (res.payload ?? {
        ok: true,
        status: "started",
        machine: params.machine,
        nodeId: "",
        storeId: params.storeId,
      }) as SignInReauthResponse;
    },
    async confirmIdentity(params) {
      const res = await gw.request("harnesses.signIns.confirmIdentity", params);
      if (!res?.ok) {
        const code = (res?.payload as { code?: string } | undefined)?.code;
        const msg = (res?.error as { message?: string } | undefined)?.message;
        return {
          ok: false as const,
          ...(typeof code === "string" && code ? { code } : {}),
          message: msg ?? "Could not confirm this account.",
        };
      }
      return { ok: true as const };
    },
    getQuota: (harness, opts) =>
      requestOptional<HarnessesQuotaResponse>(gw, "harnesses.quota.get", {
        harness,
        ...(opts?.nodeId ? { nodeId: opts.nodeId } : {}),
        ...(opts?.storeId ? { storeId: opts.storeId } : {}),
      }),
    refreshQuota: (harness, opts) =>
      requestOptional<HarnessesQuotaResponse>(gw, "harnesses.quota.refresh", {
        harness,
        ...(opts?.nodeId ? { nodeId: opts.nodeId } : {}),
        ...(opts?.storeId ? { storeId: opts.storeId } : {}),
      }),
  };
}

const HarnessManagerSourceContext = createContext<HarnessManagerDataSource | null>(null);

export const HarnessManagerSourceProvider = HarnessManagerSourceContext.Provider;

export function useHarnessManagerSource(): HarnessManagerDataSource {
  const injected = useContext(HarnessManagerSourceContext);
  const gw = useGateway();
  return useMemo(() => injected ?? createGatewayHarnessManagerSource(gw), [injected, gw]);
}

// ── Coders view assembly (live RPCs + graceful fallback until overview lands) ─

export type CodersViewData = {
  now: number;
  /** True when `harnesses.overview.get` answered; false when assembled from existing RPCs. */
  overviewSupported: boolean;
  coders: HarnessCoderOverviewRow[];
  projects: CoderProjectRef[];
  /** As in `HarnessesOverviewResponse`. */
  projectsUnreadable?: boolean;
  pools: AccountPool[];
  poolsSupported: boolean;
  availableMachines: AvailableMachineOption[];
};

type RawAgentListRow = {
  id?: unknown;
  name?: unknown;
  executionKind?: unknown;
  harness?: unknown;
};

function isRunningSession(session: HarnessPoolSession): boolean {
  return session.liveTurn || (session.state === "running" && !session.halted);
}

function sessionBelongsToAgent(sessionKey: string, agentId: string): boolean {
  const lower = sessionKey.toLowerCase();
  const prefix = `agent:${agentId.toLowerCase()}:`;
  return lower.startsWith(prefix);
}

export function buildFallbackCodersData(params: {
  now: number;
  agentRows: readonly RawAgentListRow[];
  pools: AccountPool[];
  agentPools: Record<string, string>;
  poolsSupported: boolean;
  harnessViews: Readonly<Record<string, HarnessPoolView>>;
  choiceMachines: readonly string[];
}): CodersViewData {
  const { now, agentRows, pools, agentPools, poolsSupported, harnessViews, choiceMachines } = params;
  const poolNameById = new Map(pools.map((p) => [p.id, p.name]));

  const coders: HarnessCoderOverviewRow[] = [];
  const machineNames = new Set<string>(choiceMachines);

  for (const raw of agentRows) {
    const agentId = typeof raw.id === "string" ? raw.id.trim() : "";
    if (!agentId) continue;
    const harness = readAgentHarness(raw.harness);
    if (!harness) continue;

    if (harness.machine) machineNames.add(harness.machine);

    const view = harnessViews[harness.id];
    const transportMode: HarnessTransportMode =
      harness.ownSignIn || view?.transportMode === "machine-signed-in"
        ? "machine-signed-in"
        : "endpoint-routed";

    const matchingSessions = (view?.sessions ?? [])
      .filter((s) => sessionBelongsToAgent(s.sessionKey, agentId) && isRunningSession(s))
      .map((s) => ({
        sessionKey: s.sessionKey,
        label: s.label,
        lastActivityAt: s.lastActivityAt,
      }));
    matchingSessions.sort((a, b) => b.lastActivityAt - a.lastActivityAt);

    const agentPoolId = agentPools[agentId] ?? null;
    const settingsFault = harnessSettingsFault(view);
    let effectivePool: CoderEffectivePool | undefined;
    if (transportMode === "endpoint-routed") {
      if (agentPoolId) {
        effectivePool = {
          poolId: agentPoolId,
          poolName: poolNameById.get(agentPoolId) ?? agentPoolId,
          source: "agent",
          unreadable: false,
        };
      } else if (settingsFault) {
        effectivePool = { poolId: null, poolName: null, source: "harness", unreadable: true, settingsFault };
      } else if (view && !view.poolUnreadable) {
        const harnessPoolId = view.poolId?.trim() || DEFAULT_POOL_ID;
        const harnessPoolName =
          poolNameById.get(harnessPoolId) ??
          view.poolName ??
          (harnessPoolId === DEFAULT_POOL_ID ? DEFAULT_POOL_NAME : harnessPoolId);
        effectivePool = {
          poolId: harnessPoolId,
          poolName: harnessPoolName,
          source: "harness",
          unreadable: false,
        };
      } else {
        effectivePool = { poolId: null, poolName: null, source: "harness", unreadable: true };
      }
    }

    coders.push({
      agentId,
      name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : agentId,
      harnessId: harness.id,
      harnessName: harness.displayName,
      transportMode,
      machine: harness.machine,
      machineKind: harness.machine ? "sidekick" : "local",
      machineOnline: true,
      mayChange: harness.mayChange,
      projects: [],
      agentPoolId,
      ...(effectivePool ? { effectivePool } : {}),
      machineSignIn: null,
      seat: null,
      runningCount: matchingSessions.length,
      runningSessions: matchingSessions,
    });
  }

  coders.sort((a, b) => a.name.localeCompare(b.name));

  const sortedSidekickMachines = [...machineNames].sort((a, b) => a.localeCompare(b));
  const availableMachines: AvailableMachineOption[] = [
    { name: "local", kind: "local", online: true },
    ...sortedSidekickMachines.map((name) => ({ name, kind: "sidekick" as const, online: true })),
  ];

  return {
    now,
    overviewSupported: false,
    coders,
    projects: [],
    pools,
    poolsSupported,
    availableMachines,
  };
}

async function readSingleHarnessPool(gw: RequestGateway, harness: string): Promise<HarnessPoolView | null> {
  try {
    const res = await gw.request(HARNESS_POOL_METHOD, { harness });
    if (!res?.ok) return null;
    const payload = res.payload as Partial<HarnessPoolView> | undefined;
    return {
      harness,
      scope: `harness:${harness}`,
      rule: null,
      onLimit: "fallover",
      list: [],
      pools: [],
      sessions: [],
      now: Date.now(),
      ...(payload ?? {}),
    };
  } catch {
    return null;
  }
}

export function useCodersOverview(): {
  data: CodersViewData | null;
  loading: boolean;
  error: string | null;
  reload: () => Promise<void>;
} {
  const gw = useGateway();
  const source = useHarnessManagerSource();
  const { status } = useGatewayStatus();
  const connected = status === "connected";
  const [data, setData] = useState<CodersViewData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  // Kept between polls, so a row doesn't lose its reason each time the list is read again.
  const faults = useRef(new Map<string, HarnessSettingsFault>());
  const readingFault = useRef(new Set<string>());

  /** Adds the reasons when they arrive. A slow read outlives a poll, so it isn't tied to the poll that started it. */
  const readFaults = useCallback(
    (harnesses: readonly string[]) => {
      for (const harness of harnesses) {
        if (readingFault.current.has(harness)) continue;
        readingFault.current.add(harness);
        void readSingleHarnessPool(gw, harness).then((view) => {
          readingFault.current.delete(harness);
          if (!view) return;
          const fault = harnessSettingsFault(view);
          if (fault) faults.current.set(harness, fault);
          else faults.current.delete(harness);
          setData((shown) =>
            shown?.overviewSupported ? { ...shown, coders: withSettingsFaults(shown.coders, faults.current) } : shown,
          );
        });
      }
    },
    [gw],
  );

  const reload = useCallback(async () => {
    if (!connected) return;
    const id = ++seq.current;
    try {
      const [overviewRes, poolsRes] = await Promise.all([
        source.getOverview(),
        listAccountPools(gw),
      ]);
      if (id !== seq.current) return;

      if (overviewRes.supported) {
        const ov = overviewRes.data;
        const coders = Array.isArray(ov.coders) ? ov.coders : [];
        const unexplained = harnessesWithoutReason(coders);
        for (const harness of faults.current.keys()) {
          if (!unexplained.includes(harness)) faults.current.delete(harness);
        }
        setData({
          now: ov.now ?? Date.now(),
          overviewSupported: true,
          coders: withSettingsFaults(coders, faults.current),
          projects: Array.isArray(ov.projects) ? ov.projects : [],
          projectsUnreadable: ov.projectsUnreadable === true,
          pools: poolsRes.pools,
          poolsSupported: poolsRes.supported,
          availableMachines: Array.isArray(ov.availableMachines) ? ov.availableMachines : [],
        });
        setError(null);
        setLoading(false);
        readFaults(unexplained);
        return;
      }

      // Fallback using existing real RPCs: agents.list + active harnesses.pool.get + 1 agent.harness.get for machines.
      const agentsRes = await gw.request("agents.list", {});
      if (id !== seq.current) return;
      if (!agentsRes?.ok) {
        const msg = (agentsRes?.error as { message?: string } | undefined)?.message;
        throw new Error(msg ?? "Could not load coding agents.");
      }
      const rawAgents = Array.isArray((agentsRes.payload as { agents?: unknown } | undefined)?.agents)
        ? ((agentsRes.payload as { agents: RawAgentListRow[] }).agents)
        : [];

      const harnessIds = new Set<string>();
      let firstHarnessAgentId: string | null = null;
      for (const row of rawAgents) {
        const h = readAgentHarness(row.harness);
        if (!h) continue;
        harnessIds.add(h.id);
        if (!firstHarnessAgentId && typeof row.id === "string" && row.id.trim()) {
          firstHarnessAgentId = row.id.trim();
        }
      }

      const [poolViewsList, choicesMachines] = await Promise.all([
        Promise.all([...harnessIds].map(async (hid) => [hid, await readSingleHarnessPool(gw, hid)] as const)),
        firstHarnessAgentId
          ? gw
              .request("agent.harness.get", { agentId: firstHarnessAgentId })
              .then((res) => {
                if (!res?.ok) return [] as string[];
                const machines = (res.payload as { choices?: { machines?: unknown } } | undefined)?.choices?.machines;
                return Array.isArray(machines)
                  ? machines.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
                  : [];
              })
              .catch(() => [] as string[])
          : Promise.resolve([] as string[]),
      ]);
      if (id !== seq.current) return;

      const harnessViews: Record<string, HarnessPoolView> = {};
      for (const [hid, view] of poolViewsList) {
        if (view) harnessViews[hid] = view;
      }

      setData(
        buildFallbackCodersData({
          now: Date.now(),
          agentRows: rawAgents,
          pools: poolsRes.pools,
          agentPools: poolsRes.agentPools,
          poolsSupported: poolsRes.supported,
          harnessViews,
          choiceMachines: choicesMachines,
        }),
      );
      setError(null);
    } catch (err) {
      if (id !== seq.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (id === seq.current) setLoading(false);
    }
  }, [connected, gw, readFaults, source]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => gw.on("cooldowns.changed", () => void reload()), [gw, reload]);
  useVisiblePolling(() => void reload(), connected, HARNESS_POOL_POLL_MS);

  return { data, loading, error, reload };
}

// ── Harnesses summary hook (real harnesses.pool.get across all harnesses) ───

export function useHarnessesSummary(harnessIds: readonly string[]): {
  views: Record<string, HarnessPoolView>;
  /** The harnesses whose last read failed while others answered. One in neither list hasn't been read yet. */
  failedIds: readonly string[];
  loading: boolean;
  error: string | null;
  now: number;
  reload: () => Promise<void>;
} {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const connected = status === "connected";
  const idsKey = harnessIds.join(",");
  const [views, setViews] = useState<Record<string, HarnessPoolView>>({});
  const [failedIds, setFailedIds] = useState<readonly string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const seq = useRef(0);

  const reload = useCallback(async () => {
    if (!connected) return;
    const ids = idsKey ? idsKey.split(",") : [];
    const id = ++seq.current;
    try {
      const results = await Promise.all(
        ids.map(async (harness) => [harness, await readSingleHarnessPool(gw, harness)] as const),
      );
      if (id !== seq.current) return;
      const next: Record<string, HarnessPoolView> = {};
      let latestNow = Date.now();
      let okCount = 0;
      for (const [harness, view] of results) {
        if (view) {
          next[harness] = view;
          latestNow = Math.max(latestNow, view.now);
          okCount += 1;
        }
      }
      if (okCount === 0 && ids.length > 0) {
        setError("Harnesses could not be loaded.");
      } else {
        setViews(next);
        setFailedIds(ids.filter((harness) => !next[harness]));
        setNow(latestNow);
        setError(null);
      }
    } catch (err) {
      if (id !== seq.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (id === seq.current) setLoading(false);
    }
  }, [connected, gw, idsKey]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => gw.on("cooldowns.changed", () => void reload()), [gw, reload]);
  useVisiblePolling(() => void reload(), connected, HARNESS_POOL_POLL_MS);

  return { views, failedIds, loading, error, now, reload };
}

// ── Machines tab hook (machines.list + signIns + quota + coder names) ───────

export type MachinesViewData = {
  now: number;
  machinesSupported: boolean;
  signInsSupported: boolean;
  quotaSupported: boolean;
  machines: MachineListItem[];
  /** Paired computers outside the machines list (`machines.list`), which the tab folds away. */
  unlistedComputers: UnlistedPairedComputer[];
  signIns: MachineSignInRecord[];
  /** Lookup keyed by `${nodeId}:${storeId}` (when storeId present) and fallback `nodeId`. */
  quotaByKey: Record<string, MachineQuotaSnapshot>;
  coderNames: Record<string, string>;
  endpointCodersByMachine: Record<string, Array<{ agentId: string; name: string }>>;
  coders?: HarnessCoderOverviewRow[];
  antigravityPoolView: HarnessPoolView | null;
};

export function lookupSignInQuota(
  quotaByKey: Readonly<Record<string, MachineQuotaSnapshot>>,
  signIn: Pick<MachineSignInRecord, "nodeId" | "storeId">,
): MachineQuotaSnapshot | null {
  return quotaByKey[`${signIn.nodeId}:${signIn.storeId}`] ?? quotaByKey[signIn.nodeId] ?? null;
}

export function useMachinesOverview(): {
  data: MachinesViewData | null;
  loading: boolean;
  error: string | null;
  reload: (opts?: { forceProbe?: boolean }) => Promise<void>;
} {
  const gw = useGateway();
  const source = useHarnessManagerSource();
  const { status } = useGatewayStatus();
  const connected = status === "connected";
  const [data, setData] = useState<MachinesViewData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  const reload = useCallback(
    async (opts?: { forceProbe?: boolean }) => {
      if (!connected) return;
      const id = ++seq.current;
      const forceProbe = opts?.forceProbe === true;
      try {
        const [machinesRes, signInsRes, quotaRes, overviewRes, agyView] = await Promise.all([
          source.getMachines(),
          forceProbe
            ? source.refreshSignIns({ harness: "antigravity" })
            : source.listSignIns({ harness: "antigravity" }),
          forceProbe ? source.refreshQuota("antigravity") : source.getQuota("antigravity"),
          source.getOverview(),
          readSingleHarnessPool(gw, "antigravity"),
        ]);
        if (id !== seq.current) return;

        const coderNames: Record<string, string> = {};
        const endpointCodersByMachine: Record<string, Array<{ agentId: string; name: string }>> = {};

        if (overviewRes.supported) {
          for (const coder of overviewRes.data.coders) {
            coderNames[coder.agentId] = coder.name;
            if (coder.transportMode === "endpoint-routed") {
              const machineKey = coder.machine ?? "local";
              const list = endpointCodersByMachine[machineKey] ?? [];
              list.push({ agentId: coder.agentId, name: coder.name });
              endpointCodersByMachine[machineKey] = list;
            }
          }
        } else {
          try {
            const agentsRes = await gw.request("agents.list", {});
            if (id !== seq.current) return;
            const rawAgents = Array.isArray((agentsRes?.payload as { agents?: unknown } | undefined)?.agents)
              ? ((agentsRes.payload as { agents: RawAgentListRow[] }).agents)
              : [];
            for (const raw of rawAgents) {
              const agentId = typeof raw.id === "string" ? raw.id.trim() : "";
              if (!agentId) continue;
              const harness = readAgentHarness(raw.harness);
              if (!harness) continue;
              const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : agentId;
              coderNames[agentId] = name;
              if (!harness.ownSignIn) {
                const machineKey = harness.machine ?? "local";
                const list = endpointCodersByMachine[machineKey] ?? [];
                list.push({ agentId, name });
                endpointCodersByMachine[machineKey] = list;
              }
            }
          } catch {
            /* best effort coder name map */
          }
        }

        const quotaByKey: Record<string, MachineQuotaSnapshot> = {};
        if (quotaRes.supported) {
          for (const entry of quotaRes.data.machines ?? []) {
            if (entry.storeId) {
              quotaByKey[`${entry.nodeId}:${entry.storeId}`] = entry.quota;
            }
            if (!quotaByKey[entry.nodeId]) {
              quotaByKey[entry.nodeId] = entry.quota;
            }
          }
        }

        setData({
          now: machinesRes.supported ? machinesRes.data.now : Date.now(),
          machinesSupported: machinesRes.supported,
          signInsSupported: signInsRes.supported,
          quotaSupported: quotaRes.supported,
          machines: machinesRes.supported ? machinesRes.data.machines : [],
          unlistedComputers: machinesRes.supported ? (machinesRes.data.unlistedComputers ?? []) : [],
          signIns: signInsRes.supported ? signInsRes.data.signIns : [],
          quotaByKey,
          coderNames,
          endpointCodersByMachine,
          coders: overviewRes.supported ? overviewRes.data.coders : [],
          antigravityPoolView: agyView,
        });
        setError(null);
      } catch (err) {
        if (id !== seq.current) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (id === seq.current) setLoading(false);
      }
    },
    [connected, gw, source],
  );

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => gw.on("cooldowns.changed", () => void reload()), [gw, reload]);
  useVisiblePolling(() => void reload(), connected, HARNESS_POOL_POLL_MS);

  return { data, loading, error, reload };
}

// ── Effective harness pool hook (O(1) harnesses.pool.effective for composer) ──

const MAX_EFFECTIVE_POOL_CACHE = 100;
/** An answer, and what the paying harness's settings read as when it was asked for (`harnessPoolStateKey`). */
type HeldEffectivePool = { answer: EffectiveHarnessPoolResponse; settingsKey: string | null };
const effectivePoolCache = new Map<string, HeldEffectivePool>();

/** The writes are part of it, so an answer from before the chat's pool was changed is never shown again. */
function effectivePoolCacheKey(sessionKey: string, harness: string): string {
  return `${sessionKey}\0${harness}\0${chatPoolWrites(sessionKey)}`;
}

function setEffectivePoolCache(key: string, value: HeldEffectivePool): void {
  if (effectivePoolCache.size >= MAX_EFFECTIVE_POOL_CACHE && !effectivePoolCache.has(key)) {
    const oldest = effectivePoolCache.keys().next().value;
    if (oldest !== undefined) effectivePoolCache.delete(oldest);
  }
  effectivePoolCache.set(key, value);
}

/** Clears cached `harnesses.pool.effective` reads (used in tests). */
export function clearEffectiveHarnessPoolCache(): void {
  effectivePoolCache.clear();
}

/**
 * The pool a chat on a harness is charged to. `settingsKey` is the paying harness's `harnessPoolStateKey`: neither a
 * reset nor a pool change sends an event, so a change in it is what asks again. Until that answers, `outdated` marks an
 * answer that rested on the harness's old settings: its tier still holds, its pool may not.
 */
export function useEffectiveHarnessPool(
  harness: string,
  sessionKey?: string | null,
  settingsKey: string | null = null,
): {
  effective: EffectiveHarnessPoolResponse | null;
  supported: boolean;
  loading: boolean;
  outdated: boolean;
} {
  const gw = useGateway();
  const source = useHarnessManagerSource();
  const { status } = useGatewayStatus();
  const connected = status === "connected";
  const trimmedSession = sessionKey?.trim() ?? "";
  useChatPoolWrites(trimmedSession);
  const trimmedHarness = harness.trim().toLowerCase();
  const cacheKey = trimmedSession && trimmedHarness ? effectivePoolCacheKey(trimmedSession, trimmedHarness) : "";
  const cached = cacheKey ? (effectivePoolCache.get(cacheKey) ?? null) : null;

  const [state, setState] = useState<{ key: string; held: HeldEffectivePool | null; loading: boolean }>(() => ({
    key: cacheKey,
    held: cached,
    loading: Boolean(cacheKey && connected && !cached),
  }));
  const seq = useRef(0);

  const reload = useCallback(async () => {
    if (!connected || !trimmedSession || !trimmedHarness) {
      setState({ key: cacheKey, held: null, loading: false });
      return;
    }
    const id = ++seq.current;
    try {
      const res = await source.getEffectivePool({ sessionKey: trimmedSession, harness: trimmedHarness });
      if (id !== seq.current) return;
      const held = res.supported ? { answer: res.data, settingsKey } : null;
      if (held) setEffectivePoolCache(cacheKey, held);
      setState({ key: cacheKey, held, loading: false });
    } catch {
      if (id !== seq.current) return;
      setState({ key: cacheKey, held: effectivePoolCache.get(cacheKey) ?? null, loading: false });
    }
  }, [cacheKey, connected, settingsKey, source, trimmedHarness, trimmedSession]);

  useEffect(() => {
    if (!cacheKey || !connected) {
      setState({ key: cacheKey, held: null, loading: false });
      return;
    }
    const nextCached = effectivePoolCache.get(cacheKey) ?? null;
    setState({ key: cacheKey, held: nextCached, loading: nextCached === null });
    void reload();
  }, [cacheKey, connected, reload]);

  useEffect(() => {
    if (!cacheKey || !connected) return;
    const unsubCooldowns = gw.on("cooldowns.changed", () => void reload());
    // Every pool write bumps this revision: the chat's from this page, its agent's, its project's.
    const unsubRevision = subscribeModelCatalogRevision(() => void reload());
    const unsubChanges = subscribeChatPoolChanges(trimmedSession, () => void reload());
    return () => {
      unsubCooldowns();
      unsubRevision();
      unsubChanges();
    };
  }, [cacheKey, connected, gw, reload, trimmedSession]);

  const current = state.key === cacheKey;
  const held = current ? state.held : cached;
  const onHarnessPool = held?.answer.source === "harness" || held?.answer.source === "legacy";
  return {
    effective: held?.answer ?? null,
    supported: held !== null,
    loading: current ? state.loading : Boolean(cacheKey && connected && !cached),
    outdated:
      onHarnessPool && settingsKey !== null && held.settingsKey !== null && held.settingsKey !== settingsKey,
  };
}
