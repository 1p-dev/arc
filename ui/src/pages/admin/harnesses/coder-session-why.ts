import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DEFAULT_POOL_ID, DEFAULT_POOL_NAME, type AccountPool } from "@/gateway/accountPools";
import {
  isUnsupportedRpcMessage,
  useHarnessManagerSource,
  type CoderEffectivePool,
  type CoderProjectRef,
  type CoderRunningSessionRef,
  type EffectiveHarnessPoolResponse,
  type EffectivePoolSource,
  type HarnessCoderOverviewRow,
} from "@/gateway/harnessManager";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import {
  NO_POOL_CONTEXT,
  parsePoolContext,
  type ActivePoolInfo,
  type ActivePoolSource,
  type PoolContext,
} from "@/gateway/poolContext";
import type { ProviderAccountsMap } from "@/gateway/providerAccounts";
import { inForceSentence } from "@/components/pools/pool-chooser-model";
import { accountDisplayName } from "@/lib/accountName";
import { readModelChosenBy, type ModelChosenBy } from "@/lib/modelChosenBy";
import { chosenByChipWords } from "@/lib/modelChosenByWords";
import { availabilityToneClasses } from "@/lib/modelAvailability";
import { providerDisplayName } from "@/lib/provider-display";
import { HARNESS_STATUS_WORKING_CLASS } from "./HarnessVisualParts";
import { STANDING_CLASSES } from "./model";

/** Cap bounded `sessions.list({ keys })` enrichment to stay well within server paging limits. */
export const MAX_SESSION_META_KEYS = 100;

export type SessionProviderAccountSource =
  | "override-user"
  | "override-auto"
  | "harness-pin"
  | "last-turn";

export type SessionProviderAccount = {
  profileId: string;
  source: SessionProviderAccountSource;
  override?: { profileId: string; source: "override-user" | "override-auto" };
};

export type SessionPoolAssignedBy = "operator" | "agent" | "inherited";

/** Stored fields read from a bounded `sessions.list({ keys })` call. */
export type CoderSessionRowMeta = {
  key: string;
  label?: string;
  displayName?: string;
  status?: string;
  pauseReason?: string;
  projectId?: string;
  projectName?: string;
  model?: string;
  modelProvider?: string;
  poolId?: string;
  poolAssignedBy?: SessionPoolAssignedBy;
  poolCoversChildren?: boolean;
  providerAccount?: SessionProviderAccount;
};

export type SessionWhyRouteSummary = {
  primary?: { provider: string; model: string };
  source?: string;
  matchedRuleId?: string;
  chosenBy: ModelChosenBy | null;
  poolId?: string;
  poolName?: string;
  poolSource?: ActivePoolSource | EffectivePoolSource;
  reason?: string;
};

export type CoderSessionWhyData = {
  poolContext: PoolContext;
  route: SessionWhyRouteSummary | null;
  routingSupported: boolean;
  harnessEffective: EffectiveHarnessPoolResponse | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

const ACCOUNT_SOURCES = new Set<SessionProviderAccountSource>([
  "override-user",
  "override-auto",
  "harness-pin",
  "last-turn",
]);

function parseProviderAccount(raw: unknown): SessionProviderAccount | undefined {
  if (!isRecord(raw)) return undefined;
  const profileId = readText(raw.profileId);
  const source = readText(raw.source) as SessionProviderAccountSource | undefined;
  if (!profileId || !source || !ACCOUNT_SOURCES.has(source)) return undefined;
  let override: SessionProviderAccount["override"];
  if (isRecord(raw.override)) {
    const ovProfileId = readText(raw.override.profileId);
    const ovSource = raw.override.source;
    if (ovProfileId && (ovSource === "override-user" || ovSource === "override-auto")) {
      override = { profileId: ovProfileId, source: ovSource };
    }
  }
  return { profileId, source, ...(override ? { override } : {}) };
}

export function parseSessionRowMeta(raw: unknown): CoderSessionRowMeta | null {
  if (!isRecord(raw)) return null;
  const key = readText(raw.key);
  if (!key) return null;
  const assignedBy =
    raw.poolAssignedBy === "operator" ||
    raw.poolAssignedBy === "agent" ||
    raw.poolAssignedBy === "inherited"
      ? raw.poolAssignedBy
      : undefined;
  const poolId = readText(raw.poolId);
  const providerAccount = parseProviderAccount(raw.providerAccount);
  return {
    key,
    ...(readText(raw.label) ? { label: readText(raw.label) } : {}),
    ...(readText(raw.displayName) ? { displayName: readText(raw.displayName) } : {}),
    ...(readText(raw.status) ? { status: readText(raw.status) } : {}),
    ...(readText(raw.pauseReason) ? { pauseReason: readText(raw.pauseReason) } : {}),
    ...(readText(raw.projectId) ? { projectId: readText(raw.projectId) } : {}),
    ...(readText(raw.projectName) ? { projectName: readText(raw.projectName) } : {}),
    ...(readText(raw.model) ? { model: readText(raw.model) } : {}),
    ...(readText(raw.modelProvider) ? { modelProvider: readText(raw.modelProvider) } : {}),
    ...(poolId ? { poolId } : {}),
    ...(poolId && assignedBy ? { poolAssignedBy: assignedBy } : {}),
    ...(poolId && typeof raw.poolCoversChildren === "boolean"
      ? { poolCoversChildren: raw.poolCoversChildren }
      : {}),
    ...(providerAccount ? { providerAccount } : {}),
  };
}

function parseWhyRoute(payload: unknown): SessionWhyRouteSummary | null {
  if (!isRecord(payload)) return null;
  const rawRoute = isRecord(payload.route) ? payload.route : payload;
  const rawPrimary = isRecord(rawRoute.primary) ? rawRoute.primary : null;
  const primaryProvider = rawPrimary ? readText(rawPrimary.provider) : undefined;
  const primaryModel = rawPrimary ? readText(rawPrimary.model) : undefined;
  const primary =
    primaryProvider && primaryModel ? { provider: primaryProvider, model: primaryModel } : undefined;
  const source = readText(rawRoute.source);
  const matchedRuleId = readText(rawRoute.matchedRuleId);
  const chosenBy = readModelChosenBy(rawRoute.chosenBy ?? payload.chosenBy);
  const poolId = readText(rawRoute.poolId) ?? readText(payload.poolId);
  const poolName = readText(rawRoute.poolName) ?? readText(payload.poolName);
  const poolSource = (readText(rawRoute.poolSource) ?? readText(payload.poolSource)) as
    | ActivePoolSource
    | EffectivePoolSource
    | undefined;
  const reason = readText(rawRoute.reason);
  if (!primary && !source && !chosenBy && !poolId && !poolSource && !reason) return null;
  return {
    ...(primary ? { primary } : {}),
    ...(source ? { source } : {}),
    ...(matchedRuleId ? { matchedRuleId } : {}),
    chosenBy,
    ...(poolId ? { poolId } : {}),
    ...(poolName ? { poolName } : {}),
    ...(poolSource ? { poolSource } : {}),
    ...(reason ? { reason } : {}),
  };
}

/**
 * Bounded enrichment for visible running sessions: one `sessions.list({ keys })` call per
 * distinct visible key set, never unbounded and never per row.
 */
export function useCoderSessionsMeta(sessionKeys: readonly string[]): {
  rowsByKey: Record<string, CoderSessionRowMeta>;
  error: string | null;
} {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const connected = status === "connected";

  const boundedKeys = useMemo(() => {
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const raw of sessionKeys) {
      const key = raw.trim();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      unique.push(key);
      if (unique.length >= MAX_SESSION_META_KEYS) break;
    }
    unique.sort();
    return unique;
  }, [sessionKeys]);

  const keysSignature = boundedKeys.join("\0");
  const keysRef = useRef<string[]>(boundedKeys);
  keysRef.current = boundedKeys;
  const [rowsByKey, setRowsByKey] = useState<Record<string, CoderSessionRowMeta>>({});
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  useEffect(() => {
    const keys = keysRef.current;
    if (!connected || keys.length === 0) {
      setError(null);
      return;
    }
    const id = ++seq.current;
    void gw
      .request("sessions.list", { keys, limit: keys.length })
      .then((res) => {
        if (id !== seq.current) return;
        if (!res?.ok) {
          const msg = (res?.error as { message?: string } | undefined)?.message;
          if (!res || isUnsupportedRpcMessage(msg)) {
            setError(null);
            return;
          }
          setError(msg ?? "Could not read session details.");
          return;
        }
        const rawSessions = (res.payload as { sessions?: unknown } | undefined)?.sessions;
        const next: Record<string, CoderSessionRowMeta> = {};
        if (Array.isArray(rawSessions)) {
          for (const item of rawSessions) {
            const parsed = parseSessionRowMeta(item);
            if (parsed) next[parsed.key] = parsed;
          }
        }
        setRowsByKey(next);
        setError(null);
      })
      .catch((err) => {
        if (id !== seq.current) return;
        const msg = err instanceof Error ? err.message : String(err);
        setError(isUnsupportedRpcMessage(msg) ? null : msg);
      });
  }, [connected, gw, keysSignature]);

  return { rowsByKey, error };
}

/**
 * Lazy on-demand explanation for one session when expanded. Never fires on load:
 * `routing.test` and `harnesses.pool.effective` only run once `open` is true.
 */
export function useCoderSessionWhy(params: {
  open: boolean;
  sessionKey: string;
  agentId: string;
  harnessId: string;
  transportMode: HarnessCoderOverviewRow["transportMode"];
  projectId?: string;
}): {
  data: CoderSessionWhyData | null;
  loading: boolean;
  error: string | null;
  retry: () => void;
} {
  const { open, sessionKey, agentId, harnessId, transportMode, projectId } = params;
  const gw = useGateway();
  const source = useHarnessManagerSource();
  const { status } = useGatewayStatus();
  const connected = status === "connected";

  const requestKey = `${sessionKey}\0${agentId}\0${harnessId}\0${transportMode}\0${projectId ?? ""}`;
  const [state, setState] = useState<{
    forKey: string;
    fetched: boolean;
    data: CoderSessionWhyData | null;
    loading: boolean;
    error: string | null;
  }>({
    forKey: requestKey,
    fetched: false,
    data: null,
    loading: false,
    error: null,
  });
  const [attempt, setAttempt] = useState(0);
  const seq = useRef(0);
  const startedRef = useRef<{ key: string; attempt: number } | null>(null);

  if (state.forKey !== requestKey) {
    setState({
      forKey: requestKey,
      fetched: false,
      data: null,
      loading: false,
      error: null,
    });
  }

  const runFetch = useCallback(async () => {
    if (!connected || !sessionKey.trim()) return;
    const id = ++seq.current;
    setState((prev) => ({ ...prev, forKey: requestKey, loading: true, error: null }));
    try {
      const routingPromise = gw.request("routing.test", {
        context: {
          chatSessionKey: sessionKey,
          agentId,
          ...(projectId ? { projectId } : {}),
        },
      });
      const effectivePromise =
        transportMode === "endpoint-routed"
          ? source.getEffectivePool({ sessionKey, harness: harnessId }).catch(() => ({ supported: false as const }))
          : Promise.resolve({ supported: false as const });

      const [routingRes, effectiveRes] = await Promise.all([routingPromise, effectivePromise]);
      if (id !== seq.current) return;

      let poolContext = NO_POOL_CONTEXT;
      let route: SessionWhyRouteSummary | null = null;
      let routingSupported = true;
      let routingError: string | null = null;

      if (routingRes?.ok) {
        poolContext = parsePoolContext(routingRes.payload);
        route = parseWhyRoute(routingRes.payload);
      } else {
        const msg = (routingRes?.error as { message?: string } | undefined)?.message;
        if (!routingRes || isUnsupportedRpcMessage(msg)) {
          routingSupported = false;
        } else {
          routingError = msg ?? "Could not inspect this session's route.";
        }
      }

      const harnessEffective = effectiveRes.supported ? effectiveRes.data : null;

      setState({
        forKey: requestKey,
        fetched: true,
        data: { poolContext, route, routingSupported, harnessEffective },
        loading: false,
        error: routingError,
      });
    } catch (err) {
      if (id !== seq.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (isUnsupportedRpcMessage(msg)) {
        setState({
          forKey: requestKey,
          fetched: true,
          data: { poolContext: NO_POOL_CONTEXT, route: null, routingSupported: false, harnessEffective: null },
          loading: false,
          error: null,
        });
      } else {
        setState((prev) => ({
          ...prev,
          forKey: requestKey,
          fetched: true,
          loading: false,
          error: msg,
        }));
      }
    }
  }, [agentId, connected, gw, harnessId, projectId, requestKey, sessionKey, source, transportMode]);

  useEffect(() => {
    if (!open || !connected) return;
    if (startedRef.current?.key === requestKey && startedRef.current.attempt === attempt) return;
    startedRef.current = { key: requestKey, attempt };
    void runFetch();
  }, [attempt, connected, open, requestKey, runFetch]);

  const retry = useCallback(() => {
    setAttempt((n) => n + 1);
  }, []);

  const current = state.forKey === requestKey;
  return {
    data: current ? state.data : null,
    loading: current ? state.loading : false,
    error: current ? state.error : null,
    retry,
  };
}

// ── Pure formatting helpers ─────────────────────────────────────────────────

export function formatStorePlace(storeId: string | undefined): string {
  if (!storeId || storeId === "default" || storeId === "file") return "Isolated store";
  if (storeId.startsWith("home:")) return `~/${storeId.slice("home:".length)}`;
  return storeId;
}

export function formatProfileLabel(
  profileId: string,
  providerAccounts?: ProviderAccountsMap | null,
): string {
  const fromMap = providerAccounts?.byProfile[profileId];
  const fromProfiles = providerAccounts?.profiles[profileId];
  const colon = profileId.indexOf(":");
  const providerId =
    fromProfiles?.provider ?? (colon > 0 ? profileId.slice(0, colon) : "");
  const suffix = colon > 0 ? profileId.slice(colon + 1) : "";
  const providerName = providerId ? providerDisplayName(providerId) : undefined;
  const email = fromMap?.email ?? fromProfiles?.email;
  const accountName = fromProfiles?.customName ?? fromMap?.accountName;
  if (accountName || email) {
    return accountDisplayName({ accountName, email, providerName });
  }
  if (providerName && suffix && suffix !== "default") {
    return `${providerName} · ${suffix}`;
  }
  return providerName ?? profileId;
}

export function formatPoolAssignedBy(assignedBy: SessionPoolAssignedBy | undefined): string | null {
  if (assignedBy === "operator") return "set by you";
  if (assignedBy === "agent") return "set by agent";
  if (assignedBy === "inherited") return "inherited from parent chat";
  return null;
}

export function formatProviderAccountSource(source: SessionProviderAccountSource): string {
  switch (source) {
    case "override-user":
      return "pinned by you";
    case "override-auto":
      return "placed automatically";
    case "harness-pin":
      return "pinned by harness";
    case "last-turn":
      return "served last turn";
  }
}

export function formatEffectivePoolSource(
  source: EffectivePoolSource | ActivePoolSource | undefined,
  sourceProjectName?: string,
): string {
  switch (source) {
    case "session_explicit":
      return "This chat's pool";
    case "session_inherited":
      return "Inherited from parent chat";
    case "session":
      return "Session override";
    case "project":
      return sourceProjectName ? `Project pool (${sourceProjectName})` : "Project pool";
    case "agent":
      return "Coder's own pool";
    case "harness":
      return "Harness default";
    case "legacy":
      return "Legacy account list";
    case "default":
      return "Default Pool";
    default:
      return "Default Pool";
  }
}

export type SessionStateBadge = {
  label: string;
  toneClass: string;
  title: string;
};

export function sessionStateBadge(meta?: CoderSessionRowMeta): SessionStateBadge {
  if (meta?.status === "paused") {
    return {
      label: "Paused",
      toneClass: availabilityToneClasses("automatic"),
      title: meta.pauseReason ? `Paused: ${meta.pauseReason}` : "This session is paused.",
    };
  }
  if (meta?.status === "error" || meta?.status === "failed") {
    return {
      label: "Needs attention",
      toneClass: STANDING_CLASSES.error,
      title: "The last turn ended with an error. Open the chat to see it.",
    };
  }
  return {
    label: "Running",
    toneClass: HARNESS_STATUS_WORKING_CLASS,
    title: "A turn is running now.",
  };
}

export type SessionPayerSummary = {
  /** Primary short text shown on the collapsed session row. */
  label: string;
  /** Pool id to link to `/admin/accounts?pool=...`, or null when unavailable/deleted. */
  poolId: string | null;
  /** Pool name for link copy (e.g. "Open Default Pool"). */
  poolName: string | null;
  /** True when the pool in force is unreadable or deleted (fail-closed warning). */
  unreadable: boolean;
  /** Account display label when known from `sessions.list` `providerAccount`. */
  accountLabel: string | null;
};

export function resolveSessionPayerSummary(params: {
  coder: HarnessCoderOverviewRow;
  session: CoderRunningSessionRef;
  meta?: CoderSessionRowMeta;
  pools: readonly AccountPool[];
  poolsSupported: boolean;
  projectById: ReadonlyMap<string, CoderProjectRef>;
  providerAccounts?: ProviderAccountsMap | null;
}): SessionPayerSummary {
  const { coder, session, meta, pools, poolsSupported, projectById, providerAccounts } = params;
  const poolById = new Map(pools.map((p) => [p.id, p]));
  const sessionProjectId = meta?.projectId ?? session.projectId;
  const sessionProject = sessionProjectId ? projectById.get(sessionProjectId) : undefined;
  const accountLabel = meta?.providerAccount
    ? formatProfileLabel(meta.providerAccount.profileId, providerAccounts)
    : null;

  if (coder.transportMode === "machine-signed-in") {
    const projectPoolId = sessionProject?.defaultPoolId ?? null;
    const projectPoolName =
      sessionProject?.defaultPoolName ??
      (projectPoolId ? (poolById.get(projectPoolId)?.name ?? projectPoolId) : null);
    const signInLabel = coder.machineSignIn
      ? coder.machineSignIn.email || "Not signed in"
      : (accountLabel ?? "Machine sign-in");
    return {
      label: signInLabel,
      poolId: projectPoolId,
      poolName: projectPoolName,
      unreadable: false,
      accountLabel,
    };
  }

  // Endpoint-routed: prefer explicit stored session poolId, then per-project effective pool, then coder's effective pool.
  if (meta?.poolId) {
    const matchedPool = poolById.get(meta.poolId);
    const deleted = poolsSupported && pools.length > 0 && !matchedPool;
    const name = matchedPool?.name ?? meta.poolId;
    return {
      label: accountLabel ? `${name} · ${accountLabel}` : name,
      poolId: deleted ? null : meta.poolId,
      poolName: name,
      unreadable: deleted,
      accountLabel,
    };
  }

  const effective: CoderEffectivePool | undefined =
    (sessionProjectId ? coder.effectivePoolByProject?.[sessionProjectId] : undefined) ??
    coder.effectivePool;

  if (effective?.unreadable) {
    return {
      label: "Pool unavailable",
      poolId: null,
      poolName: null,
      unreadable: true,
      accountLabel,
    };
  }

  const poolId = effective?.poolId ?? DEFAULT_POOL_ID;
  const poolName =
    effective?.poolName ?? poolById.get(poolId)?.name ?? (poolId === DEFAULT_POOL_ID ? DEFAULT_POOL_NAME : poolId);

  return {
    label: accountLabel ? `${poolName} · ${accountLabel}` : poolName,
    poolId,
    poolName,
    unreadable: false,
    accountLabel,
  };
}

export function resolveWhyActivePool(params: {
  why: CoderSessionWhyData | null;
  coder: HarnessCoderOverviewRow;
  sessionProject?: CoderProjectRef;
  meta?: CoderSessionRowMeta;
  pools: readonly AccountPool[];
}): {
  poolId: string | null;
  poolName: string;
  unreadable: boolean;
  reasonLine: string;
  payerSummary: string | null;
} {
  const { why, coder, sessionProject, meta, pools } = params;
  const poolNameOf = (id: string | null | undefined, fallback?: string | null) => {
    if (fallback?.trim()) return fallback.trim();
    if (!id) return DEFAULT_POOL_NAME;
    return pools.find((p) => p.id === id)?.name ?? (id === DEFAULT_POOL_ID ? DEFAULT_POOL_NAME : id);
  };

  // Authoritative harness pool read (`harnesses.pool.effective`) wins for endpoint-routed harnesses when present.
  const harnessEff = why?.harnessEffective;
  const routingActive: ActivePoolInfo | null = why?.poolContext.activePool ?? null;

  if (harnessEff?.unreadable) {
    return {
      poolId: null,
      poolName: poolNameOf(harnessEff.poolId, "Pool unavailable"),
      unreadable: true,
      reasonLine: "The pool set for this session could not be read, so this session is blocked until its pool is fixed.",
      payerSummary: null,
    };
  }

  if (routingActive && !routingActive.exists) {
    return {
      poolId: null,
      poolName: routingActive.name,
      unreadable: true,
      reasonLine: inForceSentence(routingActive),
      payerSummary: routingActive.payerSummary,
    };
  }

  if (routingActive) {
    const poolId = harnessEff?.poolId ?? routingActive.id;
    const poolName = poolNameOf(poolId, harnessEff?.poolName ?? routingActive.name);
    const reasonLine =
      harnessEff && harnessEff.source === "harness" && routingActive.source === "default"
        ? `${poolName} is in force from ${coder.harnessName}'s harness default.`
        : inForceSentence(routingActive);
    return {
      poolId,
      poolName,
      unreadable: false,
      reasonLine,
      payerSummary: routingActive.payerSummary,
    };
  }

  if (why?.route?.poolId || why?.route?.poolSource) {
    const poolId = why.route.poolId ?? DEFAULT_POOL_ID;
    const poolName = poolNameOf(poolId, why.route.poolName);
    return {
      poolId,
      poolName,
      unreadable: false,
      reasonLine: `${poolName} is in force (${formatEffectivePoolSource(why.route.poolSource, sessionProject?.name)}).`,
      payerSummary: null,
    };
  }

  if (harnessEff && harnessEff.source !== "legacy") {
    const poolId = harnessEff.poolId ?? DEFAULT_POOL_ID;
    const poolName = poolNameOf(poolId, harnessEff.poolName);
    return {
      poolId,
      poolName,
      unreadable: false,
      reasonLine: `${poolName} is in force (${formatEffectivePoolSource(harnessEff.source, sessionProject?.name)}).`,
      payerSummary: null,
    };
  }

  if (meta?.poolId) {
    const poolName = poolNameOf(meta.poolId);
    const assigned = formatPoolAssignedBy(meta.poolAssignedBy);
    return {
      poolId: meta.poolId,
      poolName,
      unreadable: false,
      reasonLine: assigned
        ? `${poolName} is stored on this session (${assigned}).`
        : `${poolName} is stored on this session.`,
      payerSummary: null,
    };
  }

  const effective =
    (sessionProject?.id ? coder.effectivePoolByProject?.[sessionProject.id] : undefined) ??
    coder.effectivePool;
  if (effective?.unreadable) {
    return {
      poolId: null,
      poolName: "Pool unavailable",
      unreadable: true,
      reasonLine: "The pool for this coder could not be read.",
      payerSummary: null,
    };
  }

  const fallbackId = effective?.poolId ?? DEFAULT_POOL_ID;
  const fallbackName = poolNameOf(fallbackId, effective?.poolName);
  return {
    poolId: fallbackId,
    poolName: fallbackName,
    unreadable: false,
    reasonLine: `${fallbackName} (${formatEffectivePoolSource(effective?.source, effective?.sourceProjectName ?? sessionProject?.name)}).`,
    payerSummary: null,
  };
}

export function formatWhyRouteLine(
  why: CoderSessionWhyData | null,
  meta?: CoderSessionRowMeta,
): string {
  const route = why?.route;
  const modelLabel = route?.primary
    ? `${route.primary.provider}/${route.primary.model}`
    : meta?.model
      ? meta.modelProvider && !meta.model.includes("/")
        ? `${meta.modelProvider}/${meta.model}`
        : meta.model
      : null;

  if (route?.chosenBy) {
    const words = chosenByChipWords(route.chosenBy);
    return modelLabel ? `${words} · ${modelLabel}` : words;
  }
  if (route?.source === "none" && route.reason) {
    return route.reason;
  }
  if (route?.matchedRuleId) {
    return modelLabel ? `Rule ${route.matchedRuleId} · ${modelLabel}` : `Rule ${route.matchedRuleId}`;
  }
  if (modelLabel) {
    return modelLabel;
  }
  return "Follows Routing & Models";
}
