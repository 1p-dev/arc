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
import { sanitizeTileAccountLabel, stripInternalViaIds } from "@/lib/accountPoolDisplay";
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
  poolExists?: boolean;
  poolStoreUnavailableFenced?: boolean;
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
  const poolExists =
    typeof rawRoute.poolExists === "boolean"
      ? rawRoute.poolExists
      : typeof payload.poolExists === "boolean"
        ? payload.poolExists
        : undefined;
  const poolStoreUnavailableFenced =
    rawRoute.poolStoreUnavailableFenced === true || payload.poolStoreUnavailableFenced === true
      ? true
      : undefined;
  const reason = readText(rawRoute.reason);
  if (
    !primary &&
    !source &&
    !chosenBy &&
    !poolId &&
    !poolSource &&
    poolExists !== false &&
    !poolStoreUnavailableFenced &&
    !reason
  ) {
    return null;
  }
  return {
    ...(primary ? { primary } : {}),
    ...(source ? { source } : {}),
    ...(matchedRuleId ? { matchedRuleId } : {}),
    chosenBy,
    ...(poolId ? { poolId } : {}),
    ...(poolName ? { poolName } : {}),
    ...(poolSource ? { poolSource } : {}),
    ...(poolExists !== undefined ? { poolExists } : {}),
    ...(poolStoreUnavailableFenced ? { poolStoreUnavailableFenced } : {}),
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
      let effectiveError: string | null = null;
      const effectivePromise =
        transportMode === "endpoint-routed"
          ? source.getEffectivePool({ sessionKey, harness: harnessId }).catch((err) => {
              const msg = err instanceof Error ? err.message : String(err);
              if (!isUnsupportedRpcMessage(msg)) {
                effectiveError = msg;
              }
              return { supported: false as const };
            })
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
      const combinedError =
        routingError && effectiveError
          ? `${routingError}; ${effectiveError}`
          : (routingError ?? effectiveError);

      setState({
        forKey: requestKey,
        fetched: true,
        data: { poolContext, route, routingSupported, harnessEffective },
        loading: false,
        error: combinedError,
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
): string | null {
  const fromMap = providerAccounts?.byProfile[profileId];
  const fromProfiles = providerAccounts?.profiles?.[profileId];
  const colon = profileId.indexOf(":");
  const rawProvider = fromProfiles?.provider ?? fromMap?.provider ?? (colon > 0 ? profileId.slice(0, colon) : "");
  const providerId = rawProvider && rawProvider.toLowerCase() !== "via" ? rawProvider : "";
  const rawSuffix = colon > 0 ? profileId.slice(colon + 1) : "";
  const providerName = providerId ? providerDisplayName(providerId) : undefined;
  const email = sanitizeTileAccountLabel(fromMap?.email);
  const accountName = sanitizeTileAccountLabel(
    fromProfiles?.customName ?? fromMap?.customName ?? fromMap?.name,
  );
  if (accountName || email) {
    const display = stripInternalViaIds(
      accountDisplayName({ accountName, email, providerName }),
    );
    if (display) return display;
  }
  const cleanSuffix = sanitizeTileAccountLabel(rawSuffix);
  if (providerName && cleanSuffix && cleanSuffix.toLowerCase() !== "default") {
    return `${providerName} · ${cleanSuffix}`;
  }
  if (providerName) return providerName;
  return sanitizeTileAccountLabel(profileId) ?? stripInternalViaIds(profileId) ?? null;
}

/**
 * Clean a runtime `payerSummary` (e.g. `describePoolPayer`'s `"Claude Code Pool (claude-code-pool)"`
 * or `"Default Pool (instance default accounts)"`) so it never repeats the pool name or prints a raw
 * pool id beside its name.
 */
export function formatWhyPayerNote(
  payerSummary: string | null | undefined,
  poolName: string,
  poolId: string | null,
): string | null {
  let text = stripInternalViaIds(payerSummary ?? undefined);
  if (!text) return null;

  const trimmedPoolName = poolName.trim();
  const trimmedPoolId = poolId?.trim() ?? "";

  if (trimmedPoolId) {
    const idParen = `(${trimmedPoolId})`;
    if (text.toLowerCase().endsWith(idParen.toLowerCase())) {
      text = text.slice(0, text.length - idParen.length).trim();
    }
  }

  if (!text || text.toLowerCase() === trimmedPoolName.toLowerCase()) {
    return null;
  }

  if (
    trimmedPoolName &&
    text.toLowerCase().startsWith(`${trimmedPoolName.toLowerCase()} (`) &&
    text.endsWith(")")
  ) {
    const inner = text.slice(trimmedPoolName.length + 2, -1).trim();
    if (
      !inner ||
      inner.toLowerCase() === trimmedPoolName.toLowerCase() ||
      (trimmedPoolId && inner.toLowerCase() === trimmedPoolId.toLowerCase())
    ) {
      return null;
    }
    return stripInternalViaIds(inner) ?? null;
  }

  if (trimmedPoolId && text.toLowerCase() === trimmedPoolId.toLowerCase()) {
    return null;
  }

  return text;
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
      return "Unknown source";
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

  const isDeletedPool = (id: string) => poolsSupported && pools.length > 0 && !poolById.has(id);

  // Endpoint-routed: prefer explicit stored session poolId, then per-project effective pool, then coder's effective pool.
  if (meta?.poolId) {
    const matchedPool = poolById.get(meta.poolId);
    const deleted = isDeletedPool(meta.poolId);
    if (deleted) {
      return {
        label: `Pool unavailable (${meta.poolId})`,
        poolId: null,
        poolName: null,
        unreadable: true,
        accountLabel,
      };
    }
    const name = matchedPool?.name ?? (meta.poolId === DEFAULT_POOL_ID ? DEFAULT_POOL_NAME : meta.poolId);
    return {
      label: accountLabel ? `${name} · ${accountLabel}` : name,
      poolId: meta.poolId,
      poolName: name,
      unreadable: false,
      accountLabel,
    };
  }

  const effective: CoderEffectivePool | undefined =
    (sessionProjectId ? coder.effectivePoolByProject?.[sessionProjectId] : undefined) ??
    coder.effectivePool;

  if (effective?.source === "legacy") {
    return {
      label: accountLabel ? `Legacy account list · ${accountLabel}` : "Legacy account list",
      poolId: null,
      poolName: null,
      unreadable: false,
      accountLabel,
    };
  }

  if (!effective || effective.unreadable || !effective.poolId) {
    return {
      label: "Pool unavailable",
      poolId: null,
      poolName: null,
      unreadable: true,
      accountLabel,
    };
  }

  if (isDeletedPool(effective.poolId)) {
    const missingName = effective.poolName?.trim() || effective.poolId;
    return {
      label: `Pool unavailable (${missingName})`,
      poolId: null,
      poolName: null,
      unreadable: true,
      accountLabel,
    };
  }

  const poolId = effective.poolId;
  const poolName =
    effective.poolName ?? poolById.get(poolId)?.name ?? (poolId === DEFAULT_POOL_ID ? DEFAULT_POOL_NAME : poolId);

  return {
    label: accountLabel ? `${poolName} · ${accountLabel}` : poolName,
    poolId,
    poolName,
    unreadable: false,
    accountLabel,
  };
}

const FENCED_STORE_UNAVAILABLE_LINE =
  "Account pool settings could not be read on this fenced install, so nothing runs until the pool store is readable again.";

function harnessAndRoutingTierAgree(
  harnessSource: EffectivePoolSource,
  routingSource: ActivePoolSource,
): boolean {
  if (harnessSource === "session") {
    return routingSource === "session_explicit" || routingSource === "session_inherited";
  }
  if (harnessSource === "project") return routingSource === "project";
  if (harnessSource === "agent") return routingSource === "agent";
  return false;
}

function formatHarnessEffectiveReason(params: {
  source: EffectivePoolSource;
  poolName: string;
  coder: HarnessCoderOverviewRow;
  sessionProject?: CoderProjectRef;
}): string {
  const { source, poolName, coder, sessionProject } = params;
  switch (source) {
    case "session":
      return `${poolName} is in force: set on this session.`;
    case "project":
      return sessionProject?.name
        ? `${poolName} is in force: ${sessionProject.name}'s default pool.`
        : `${poolName} is in force: this project's default pool.`;
    case "agent":
      return `${poolName} is in force: ${coder.name}'s own pool.`;
    case "harness":
      return `${poolName} is in force: ${coder.harnessName}'s harness default.`;
    case "legacy":
      return `Legacy account list is in force for ${coder.harnessName}.`;
  }
}

export function resolveWhyActivePool(params: {
  why: CoderSessionWhyData | null;
  coder: HarnessCoderOverviewRow;
  sessionProject?: CoderProjectRef;
  meta?: CoderSessionRowMeta;
  pools: readonly AccountPool[];
  poolsSupported: boolean;
}): {
  poolId: string | null;
  poolName: string;
  unreadable: boolean;
  reasonLine: string;
  payerSummary: string | null;
} {
  const { why, coder, sessionProject, meta, pools, poolsSupported } = params;
  const poolById = new Map(pools.map((p) => [p.id, p]));
  const isDeletedPool = (id: string) => poolsSupported && pools.length > 0 && !poolById.has(id);
  const poolNameOf = (id: string, fallback?: string | null) => {
    if (fallback?.trim()) return fallback.trim();
    return poolById.get(id)?.name ?? (id === DEFAULT_POOL_ID ? DEFAULT_POOL_NAME : id);
  };
  const payerSummaryForPool = (id: string, poolName: string) =>
    formatWhyPayerNote(poolById.get(id)?.payerSummary ?? null, poolName, id);

  const harnessEff = why?.harnessEffective;
  const routingActive: ActivePoolInfo | null = why?.poolContext.activePool ?? null;

  // 1. Authoritative harness pool read (`harnesses.pool.effective`) wins for endpoint-routed harnesses when present.
  if (harnessEff) {
    if (harnessEff.unreadable) {
      return {
        poolId: null,
        poolName: "Pool unavailable",
        unreadable: true,
        reasonLine: "The pool set for this session could not be read, so this session is blocked until its pool is fixed.",
        payerSummary: null,
      };
    }
    if (harnessEff.source === "legacy") {
      return {
        poolId: null,
        poolName: "Legacy account list",
        unreadable: false,
        reasonLine: `Legacy account list is in force for ${coder.harnessName}.`,
        payerSummary: null,
      };
    }
    if (!harnessEff.poolId) {
      return {
        poolId: null,
        poolName: "Pool unavailable",
        unreadable: true,
        reasonLine: "No readable account pool was returned for this session, so nothing runs until its pool is fixed.",
        payerSummary: null,
      };
    }
    if (isDeletedPool(harnessEff.poolId)) {
      const missingName = harnessEff.poolName?.trim() || harnessEff.poolId;
      return {
        poolId: null,
        poolName: `Pool unavailable (${missingName})`,
        unreadable: true,
        reasonLine: `The account pool set here (${harnessEff.poolId}) was deleted, so nothing runs on it.`,
        payerSummary: null,
      };
    }
    const poolId = harnessEff.poolId;
    const poolName = poolNameOf(poolId, harnessEff.poolName);
    const routingAgrees =
      routingActive !== null &&
      routingActive.exists &&
      !routingActive.storeUnavailableFenced &&
      routingActive.id === poolId &&
      harnessAndRoutingTierAgree(harnessEff.source, routingActive.source);

    return {
      poolId,
      poolName,
      unreadable: false,
      reasonLine: routingAgrees
        ? inForceSentence(routingActive)
        : formatHarnessEffectiveReason({ source: harnessEff.source, poolName, coder, sessionProject }),
      payerSummary: routingAgrees
        ? formatWhyPayerNote(routingActive.payerSummary ?? poolById.get(poolId)?.payerSummary, poolName, poolId)
        : payerSummaryForPool(poolId, poolName),
    };
  }

  // 2. `routing.test` activePool (fail-closed on storeUnavailableFenced, exists === false, or deleted pool).
  if (routingActive) {
    if (routingActive.storeUnavailableFenced) {
      return {
        poolId: null,
        poolName: "Pool unavailable",
        unreadable: true,
        reasonLine: FENCED_STORE_UNAVAILABLE_LINE,
        payerSummary: null,
      };
    }
    if (!routingActive.exists || isDeletedPool(routingActive.id)) {
      return {
        poolId: null,
        poolName: `Pool unavailable (${routingActive.name})`,
        unreadable: true,
        reasonLine: inForceSentence({ ...routingActive, exists: false }),
        payerSummary: null,
      };
    }
    const resolvedName = poolNameOf(routingActive.id, routingActive.name);
    return {
      poolId: routingActive.id,
      poolName: resolvedName,
      unreadable: false,
      reasonLine: inForceSentence(routingActive),
      payerSummary: formatWhyPayerNote(
        routingActive.payerSummary ?? poolById.get(routingActive.id)?.payerSummary,
        resolvedName,
        routingActive.id,
      ),
    };
  }

  // 3. `routing.test` route-level pool fields (older runtimes without top-level `activePool`).
  const route = why?.route;
  if (
    route &&
    (route.poolId || route.poolSource || route.poolExists === false || route.poolStoreUnavailableFenced)
  ) {
    if (route.poolStoreUnavailableFenced) {
      return {
        poolId: null,
        poolName: "Pool unavailable",
        unreadable: true,
        reasonLine: FENCED_STORE_UNAVAILABLE_LINE,
        payerSummary: null,
      };
    }
    if (route.poolExists === false) {
      const missingName = route.poolName?.trim() || route.poolId || "unknown";
      return {
        poolId: null,
        poolName: `Pool unavailable (${missingName})`,
        unreadable: true,
        reasonLine: `The account pool set here (${route.poolId ?? missingName}) was deleted, so nothing runs on it.`,
        payerSummary: null,
      };
    }
    if (route.poolSource === "legacy") {
      return {
        poolId: null,
        poolName: "Legacy account list",
        unreadable: false,
        reasonLine: "Legacy account list is in force.",
        payerSummary: null,
      };
    }
    const resolvedPoolId = route.poolId ?? (route.poolSource === "default" ? DEFAULT_POOL_ID : null);
    if (!resolvedPoolId) {
      return {
        poolId: null,
        poolName: "Pool unavailable",
        unreadable: true,
        reasonLine: "No readable account pool was returned for this session.",
        payerSummary: null,
      };
    }
    if (isDeletedPool(resolvedPoolId)) {
      const missingName = route.poolName?.trim() || resolvedPoolId;
      return {
        poolId: null,
        poolName: `Pool unavailable (${missingName})`,
        unreadable: true,
        reasonLine: `The account pool set here (${resolvedPoolId}) was deleted, so nothing runs on it.`,
        payerSummary: null,
      };
    }
    const poolName = poolNameOf(resolvedPoolId, route.poolName);
    return {
      poolId: resolvedPoolId,
      poolName,
      unreadable: false,
      reasonLine: `${poolName} is in force (${formatEffectivePoolSource(route.poolSource, sessionProject?.name)}).`,
      payerSummary: payerSummaryForPool(resolvedPoolId, poolName),
    };
  }

  // 4. Stored session poolId from `sessions.list`, checked against live pools when supported.
  if (meta?.poolId) {
    if (isDeletedPool(meta.poolId)) {
      return {
        poolId: null,
        poolName: `Pool unavailable (${meta.poolId})`,
        unreadable: true,
        reasonLine: `The account pool stored on this session (${meta.poolId}) was deleted, so nothing runs on it.`,
        payerSummary: null,
      };
    }
    const poolName = poolNameOf(meta.poolId);
    const assigned = formatPoolAssignedBy(meta.poolAssignedBy);
    return {
      poolId: meta.poolId,
      poolName,
      unreadable: false,
      reasonLine: assigned
        ? `${poolName} is stored on this session (${assigned}).`
        : `${poolName} is stored on this session.`,
      payerSummary: payerSummaryForPool(meta.poolId, poolName),
    };
  }

  // 5. Fallback to coder/project effective pool from overview (fail-closed when missing, unreadable, or deleted).
  const effective =
    (sessionProject?.id ? coder.effectivePoolByProject?.[sessionProject.id] : undefined) ??
    coder.effectivePool;
  if (effective?.source === "legacy") {
    return {
      poolId: null,
      poolName: "Legacy account list",
      unreadable: false,
      reasonLine: "Legacy account list is in force.",
      payerSummary: null,
    };
  }
  if (!effective || effective.unreadable || !effective.poolId) {
    return {
      poolId: null,
      poolName: "Pool unavailable",
      unreadable: true,
      reasonLine: "The pool for this coder could not be read.",
      payerSummary: null,
    };
  }
  if (isDeletedPool(effective.poolId)) {
    const missingName = effective.poolName?.trim() || effective.poolId;
    return {
      poolId: null,
      poolName: `Pool unavailable (${missingName})`,
      unreadable: true,
      reasonLine: `The account pool set for this coder (${effective.poolId}) was deleted, so nothing runs on it.`,
      payerSummary: null,
    };
  }
  const fallbackName = poolNameOf(effective.poolId, effective.poolName);
  return {
    poolId: effective.poolId,
    poolName: fallbackName,
    unreadable: false,
    reasonLine: `${fallbackName} (${formatEffectivePoolSource(effective.source, effective.sourceProjectName ?? sessionProject?.name)}).`,
    payerSummary: payerSummaryForPool(effective.poolId, fallbackName),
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
