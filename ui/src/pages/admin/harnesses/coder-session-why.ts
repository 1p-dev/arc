import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DEFAULT_POOL_ID, DEFAULT_POOL_NAME, type AccountPool } from "@/gateway/accountPools";
import {
  isUnsupportedRpcMessage,
  useHarnessManagerSource,
  type AvailableMachineOption,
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
import { inForceReason, inForceSentence } from "@/components/pools/pool-chooser-model";
import { acpHarnessDisplayName, acpHarnessSessionTag } from "@/lib/acp-harness";
import { accountDisplayName } from "@/lib/accountName";
import { sanitizeTileAccountLabel, stripInternalViaIds } from "@/lib/accountPoolDisplay";
import { readHarnessChosenBy, type HarnessChosenBy } from "@/lib/harnessChosenBy";
import { readModelChosenBy, type ModelChosenBy } from "@/lib/modelChosenBy";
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

/**
 * Display-safe projection of a session's stored execution target, read strictly
 * from `sessions.list` rows (never from other gateway answers).
 */
export type SessionTargetView =
  | { kind: "native"; harness: "arc" }
  | { kind: "harness"; harness: string; place: "gateway" }
  | {
      kind: "harness";
      harness: string;
      place: "sidekick";
      computer: { name: string; nodeId: string };
      signInHome?: string;
    }
  | { kind: "unreadable" };

/** Stored fields read from a bounded `sessions.list({ keys })` call. */
export type CoderSessionRowMeta = {
  key: string;
  title?: string;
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
  sessionTarget?: SessionTargetView;
  /** What chose that target; absent when the runtime doesn't say. */
  harnessChosenBy?: HarnessChosenBy;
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

/**
 * Parse `sessionTarget` strictly from a `sessions.list` row.
 * Only `undefined` (key omitted) stays `undefined`; explicit `null` or any malformed value fails
 * closed to `{ kind: "unreadable" }` (never native Arc and never the agent's current setting).
 */
export function parseSessionTarget(raw: unknown): SessionTargetView | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) return { kind: "unreadable" };
  if (raw.kind === "unreadable") return { kind: "unreadable" };
  if (raw.kind === "native") {
    return raw.harness === "arc" ? { kind: "native", harness: "arc" } : { kind: "unreadable" };
  }
  if (raw.kind === "harness") {
    const harness = readText(raw.harness);
    if (!harness || harness.toLowerCase() === "arc") return { kind: "unreadable" };
    if (raw.place === "gateway") {
      if (raw.computer !== undefined || raw.signInHome !== undefined) {
        return { kind: "unreadable" };
      }
      return { kind: "harness", harness, place: "gateway" };
    }
    if (raw.place === "sidekick") {
      if (!isRecord(raw.computer)) return { kind: "unreadable" };
      const name = readText(raw.computer.name);
      const nodeId = readText(raw.computer.nodeId);
      if (!name || !nodeId) return { kind: "unreadable" };
      if (raw.signInHome !== undefined) {
        const signInHome = readText(raw.signInHome);
        if (!signInHome) return { kind: "unreadable" };
        return {
          kind: "harness",
          harness,
          place: "sidekick",
          computer: { name, nodeId },
          signInHome,
        };
      }
      return {
        kind: "harness",
        harness,
        place: "sidekick",
        computer: { name, nodeId },
      };
    }
  }
  return { kind: "unreadable" };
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
  const sessionTarget = parseSessionTarget(raw.sessionTarget);
  const harnessChosenBy = readHarnessChosenBy(raw.harnessChosenBy);
  return {
    key,
    ...(readText(raw.title) ? { title: readText(raw.title) } : {}),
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
    ...(sessionTarget ? { sessionTarget } : {}),
    ...(harnessChosenBy ? { harnessChosenBy } : {}),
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
  /** These rows have been read, or the read has failed. */
  settled: boolean;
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
  const [settledFor, setSettledFor] = useState<string | null>(null);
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
      })
      .finally(() => {
        if (id === seq.current) setSettledFor(keysSignature);
      });
  }, [connected, gw, keysSignature]);

  return { rowsByKey, error, settled: settledFor === keysSignature };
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

export type SessionTargetDisplay = {
  /** Whether the readout came from the recorded target, fallback agent settings, or an unreadable record. */
  source: "recorded" | "fallback" | "unreadable";
  /** Icon hint for the collapsed row and expanded Why section. */
  icon: "server" | "monitor" | "warning";
  /** Harness name for the collapsed row (`null` when unreadable — never Arc or the agent's current harness). */
  harnessLabel: string | null;
  /** Place text for the collapsed row (`null` when unreadable). */
  placeLabel: string | null;
  /** Full "Where it runs" heading in the expanded Why section. */
  whereHeading: string;
  /** Calm explanation line under the heading in the expanded Why section. */
  subline: string;
  /** True when the stored target cannot be read. */
  unreadable: boolean;
  /** True when the recorded target differs from the agent's current harness, computer, or sign-in home. */
  mismatched: boolean;
  /** Short pill label when unreadable or mismatched. */
  warningBadge: string | null;
  /** Plain-word Arc explanation (never "the gateway") ending with "Open a new chat instead." when action is needed. */
  warningMessage: string | null;
  /** True when the computer this session runs on is currently offline (never treated as a mismatch). */
  offline: boolean;
};

function harnessDisplayForTarget(targetHarness: string, coder: HarnessCoderOverviewRow): string {
  if (targetHarness.trim().toLowerCase() === coder.harnessId.trim().toLowerCase() && coder.harnessName.trim()) {
    return coder.harnessName.trim();
  }
  return acpHarnessDisplayName(targetHarness);
}

/**
 * Current sign-in home for mismatch checks.
 * - Endpoint-routed coders have no computer sign-in home (`home: undefined`).
 * - Machine-signed-in coders: `storeId` of `"default"` (POSIX) or `"file"` (Windows) means the
 *   computer account's own home (`home: undefined`), matching a recorded target with no `signInHome`.
 * - `"home:<x>"` means sign-in home `<x>`.
 * - Missing `machineSignIn` (e.g. older overview fallback) stays `{ known: false }` so no false
 *   mismatch warning is shown.
 */
function currentSignInHomeOf(
  coder: HarnessCoderOverviewRow,
): { known: boolean; home: string | undefined } {
  if (coder.transportMode === "endpoint-routed") {
    return { known: true, home: undefined };
  }
  if (!coder.machineSignIn) {
    return { known: false, home: undefined };
  }
  const storeId = coder.machineSignIn.storeId?.trim();
  if (!storeId) {
    return { known: false, home: undefined };
  }
  if (storeId === "default" || storeId === "file") {
    return { known: true, home: undefined };
  }
  if (storeId.startsWith("home:")) {
    const home = storeId.slice("home:".length).trim();
    return home ? { known: true, home } : { known: false, home: undefined };
  }
  return { known: false, home: undefined };
}

function findAvailableMachine(
  availableMachines: readonly AvailableMachineOption[],
  query: { nodeId?: string; name?: string | null },
): AvailableMachineOption | undefined {
  if (query.nodeId) {
    const byNode = availableMachines.find((m) => m.nodeId === query.nodeId);
    if (byNode) return byNode;
    const normalizedName = query.name?.trim().toLowerCase();
    if (normalizedName) {
      // Only match by name when the machine option has no nodeId of its own (e.g. older fixtures).
      return availableMachines.find(
        (m) => !m.nodeId && m.name.trim().toLowerCase() === normalizedName,
      );
    }
    return undefined;
  }
  const normalizedName = query.name?.trim().toLowerCase();
  if (normalizedName) {
    return availableMachines.find((m) => m.name.trim().toLowerCase() === normalizedName);
  }
  return undefined;
}

/**
 * Resolve a session's "where it runs" readout and mismatch state from the `sessions.list` row's
 * `sessionTarget` (falling back to the coder's current harness and computer only when absent).
 */
export function resolveSessionTargetDisplay(params: {
  coder: HarnessCoderOverviewRow;
  target?: SessionTargetView;
  availableMachines?: readonly AvailableMachineOption[];
}): SessionTargetDisplay {
  const { coder, target, availableMachines = [] } = params;

  // Absent: no recorded target on the row -> fall back to today's harness and computer.
  if (!target) {
    const machineLabel = coder.machine ?? "local";
    const offline = !coder.machineOnline;
    return {
      source: "fallback",
      icon: coder.machineKind === "local" ? "server" : "monitor",
      harnessLabel: coder.harnessName,
      placeLabel: machineLabel,
      whereHeading: `${coder.harnessName} on ${machineLabel}`,
      subline: offline
        ? `${machineLabel} is offline. Reconnect it or choose another computer.`
        : "Shown from this coder's current harness and computer.",
      unreadable: false,
      mismatched: false,
      warningBadge: null,
      warningMessage: null,
      offline,
    };
  }

  // Unreadable: fail closed — never show Arc and never fall back to the agent's current settings.
  if (target.kind === "unreadable") {
    return {
      source: "unreadable",
      icon: "warning",
      harnessLabel: null,
      placeLabel: null,
      whereHeading: "Recorded run place can't be read",
      subline: "This chat's recorded run place can't be read; open a new chat.",
      unreadable: true,
      mismatched: false,
      warningBadge: "Place unreadable",
      warningMessage: "This chat's recorded run place can't be read; open a new chat.",
      offline: false,
    };
  }

  // Native Arc target listed under a coding-harness agent: always differs from the agent's current harness.
  if (target.kind === "native") {
    return {
      source: "recorded",
      icon: "server",
      harnessLabel: "Arc",
      placeLabel: "this installation",
      whereHeading: "Arc on this installation",
      subline: `Existing chats stay where they started; ${coder.name} currently uses ${coder.harnessName}.`,
      unreadable: false,
      mismatched: true,
      warningBadge: "New chat needed",
      warningMessage: `This chat stays on Arc and can't run on ${coder.harnessName}. Open a new chat instead.`,
      offline: false,
    };
  }

  const recordedHarness = harnessDisplayForTarget(target.harness, coder);
  const harnessDiffers = target.harness.trim().toLowerCase() !== coder.harnessId.trim().toLowerCase();

  // Recorded on this installation (runtime `place: "gateway"`, never called "the gateway" in UI).
  if (target.place === "gateway") {
    let warningMessage: string | null = null;
    if (harnessDiffers) {
      warningMessage = `This chat stays on ${recordedHarness}, not ${coder.harnessName} (which ${coder.name} currently uses). Open a new chat instead.`;
    } else if (coder.machineKind !== "local") {
      const currentComputer = coder.machine?.trim();
      warningMessage = currentComputer
        ? `This chat stays on this installation and can't run on paired computer ${currentComputer}. Open a new chat instead.`
        : "This chat stays on this installation and can't run on another computer. Open a new chat instead.";
    }
    const mismatched = warningMessage !== null;
    return {
      source: "recorded",
      icon: "server",
      harnessLabel: recordedHarness,
      placeLabel: "this installation",
      whereHeading: `${recordedHarness} on this installation`,
      subline: mismatched
        ? "Existing chats stay where they started; changing the coder's settings only affects new chats."
        : "Recorded when this chat started. Existing chats stay where they started.",
      unreadable: false,
      mismatched,
      warningBadge: mismatched ? "New chat needed" : null,
      warningMessage,
      offline: false,
    };
  }

  // Recorded on a paired Sidekick computer (+ optional signInHome).
  const recordedComputer = target.computer.name;
  const recordedHome = target.signInHome;
  const placeLabel = recordedHome ? `${recordedComputer} (~/${recordedHome})` : recordedComputer;
  const whereHeading = recordedHome
    ? `${recordedHarness} on ${recordedComputer} (~/${recordedHome})`
    : `${recordedHarness} on ${recordedComputer}`;

  const currentMachineOption =
    coder.machineKind !== "local"
      ? findAvailableMachine(availableMachines, { name: coder.machine })
      : undefined;
  const recordedMachineOption = findAvailableMachine(availableMachines, {
    nodeId: target.computer.nodeId,
    name: recordedComputer,
  });

  let warningMessage: string | null = null;
  if (harnessDiffers) {
    warningMessage = `This chat stays on ${recordedHarness}, not ${coder.harnessName} (which ${coder.name} currently uses). Open a new chat instead.`;
  } else if (coder.machineKind === "local") {
    warningMessage = `This chat stays on paired computer ${recordedComputer} and can't run on this installation. Open a new chat instead.`;
  } else {
    const computerDiffers =
      coder.machineKind !== "sidekick"
        ? true
        : currentMachineOption?.nodeId
          ? currentMachineOption.nodeId !== target.computer.nodeId
          : (coder.machine ?? "").trim().toLowerCase() !== recordedComputer.trim().toLowerCase();

    if (computerDiffers) {
      const currentName = coder.machine?.trim();
      warningMessage =
        currentName && currentName.toLowerCase() !== recordedComputer.toLowerCase()
          ? `This chat stays on paired computer ${recordedComputer} and can't run on ${currentName} or this installation. Open a new chat instead.`
          : `This chat stays on paired computer ${recordedComputer} and can't run on another computer or this installation. Open a new chat instead.`;
    } else {
      const currentHomeInfo = currentSignInHomeOf(coder);
      if (currentHomeInfo.known && (currentHomeInfo.home ?? undefined) !== (recordedHome ?? undefined)) {
        if (recordedHome && currentHomeInfo.home) {
          warningMessage = `This chat stays on sign-in home ~/${recordedHome}, while ${coder.name} currently uses ~/${currentHomeInfo.home}. Open a new chat instead.`;
        } else if (recordedHome) {
          warningMessage = `This chat stays on sign-in home ~/${recordedHome}, while ${coder.name} currently uses the computer's default sign-in home. Open a new chat instead.`;
        } else if (currentHomeInfo.home) {
          warningMessage = `This chat stays on the computer's default sign-in home, while ${coder.name} currently uses ~/${currentHomeInfo.home}. Open a new chat instead.`;
        }
      }
    }
  }

  const mismatched = warningMessage !== null;
  // An offline recorded computer is NOT a mismatch; report it as offline just as the page does today.
  const offline = recordedMachineOption
    ? !recordedMachineOption.online
    : !mismatched && coder.machineKind !== "local" && !coder.machineOnline;

  return {
    source: "recorded",
    icon: "monitor",
    harnessLabel: recordedHarness,
    placeLabel,
    whereHeading,
    subline: mismatched
      ? "Existing chats stay where they started; changing the coder's settings only affects new chats."
      : offline
        ? `${recordedComputer} is offline. Reconnect it or choose another computer.`
        : "Recorded when this chat started. Existing chats stay where they started.",
    unreadable: false,
    mismatched,
    warningBadge: mismatched ? "New chat needed" : null,
    warningMessage,
    offline,
  };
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

/**
 * The project a running chat is in, as far as the page knows. The list of running chats is read again every few
 * seconds and `meta` is not, so once that list says the project can't be read, the one `meta` holds no longer counts.
 */
export function projectIdOfSession(
  session: CoderRunningSessionRef,
  meta: CoderSessionRowMeta | undefined,
): string | undefined {
  return session.projectUnreadable ? undefined : (meta?.projectId ?? session.projectId);
}

/** The pool stored on a running chat, as far as it says who pays: without its project, only one no project sets aside. */
function storedPoolIdOf(
  session: CoderRunningSessionRef | undefined,
  meta: CoderSessionRowMeta | undefined,
): string | undefined {
  return session?.projectUnreadable ? session.heldPoolId : meta?.poolId;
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

/** Said in place of a pool's name while the projects, which decide the pool, can't be read. */
export const POOL_DEPENDS_ON_PROJECT = "Depends on its project";

/**
 * Whether the pool stored on a chat pays whatever its project allows (`session-pool-rule.ts`, rule 1). One an agent set,
 * or that was inherited, counts only where the project allows it; the page isn't sent the mark for one that was
 * inherited from the operator.
 */
function storedPoolHolds(meta: CoderSessionRowMeta | undefined): boolean {
  return Boolean(meta?.poolId) && meta?.poolAssignedBy === "operator";
}

export function resolveSessionPayerSummary(params: {
  coder: HarnessCoderOverviewRow;
  session: CoderRunningSessionRef;
  meta?: CoderSessionRowMeta;
  pools: readonly AccountPool[];
  poolsSupported: boolean;
  projectById: ReadonlyMap<string, CoderProjectRef>;
  /** The projects couldn't be read, so `coder.effectivePool` may not be this chat's pool. */
  projectsUnreadable?: boolean;
  providerAccounts?: ProviderAccountsMap | null;
}): SessionPayerSummary {
  const { coder, session, meta, pools, poolsSupported, projectById, projectsUnreadable, providerAccounts } = params;
  const poolById = new Map(pools.map((p) => [p.id, p]));
  const sessionProjectId = projectIdOfSession(session, meta);
  const storedPoolId = storedPoolIdOf(session, meta);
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

  // Any other pool depends on a project that could not be read, and the account the chat was last on says nothing of
  // the pool that pays next.
  if (session.projectUnreadable && !storedPoolId) {
    return { label: "Pool unavailable", poolId: null, poolName: null, unreadable: true, accountLabel: null };
  }

  const isDeletedPool = (id: string) => poolsSupported && pools.length > 0 && !poolById.has(id);

  // No account either: the one the chat was last on says nothing about the pool that pays next.
  if (projectsUnreadable && !storedPoolHolds(meta)) {
    return { label: POOL_DEPENDS_ON_PROJECT, poolId: null, poolName: null, unreadable: false, accountLabel: null };
  }

  // Endpoint-routed: prefer explicit stored session poolId, then per-project effective pool, then coder's effective pool.
  if (storedPoolId) {
    const matchedPool = poolById.get(storedPoolId);
    const deleted = isDeletedPool(storedPoolId);
    if (deleted) {
      return {
        label: `Pool unavailable (${storedPoolId})`,
        poolId: null,
        poolName: null,
        unreadable: true,
        accountLabel,
      };
    }
    const name = matchedPool?.name ?? (storedPoolId === DEFAULT_POOL_ID ? DEFAULT_POOL_NAME : storedPoolId);
    return {
      label: accountLabel ? `${name} · ${accountLabel}` : name,
      poolId: storedPoolId,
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

/**
 * Whether both reads name the same tier. `harnesses.pool.effective` has no source of its own for "nothing is set": an
 * ordinary agent's harness chat then gets the Default Pool with the source `agent`, where `routing.test` says `default`.
 * An agent whose own pool is set to the Default Pool reads `agent` in both.
 */
function harnessAndRoutingTierAgree(
  harnessSource: EffectivePoolSource,
  routingSource: ActivePoolSource,
): boolean {
  if (harnessSource === "session") {
    return routingSource === "session_explicit" || routingSource === "session_inherited";
  }
  if (harnessSource === "project") return routingSource === "project";
  if (harnessSource === "agent") return routingSource === "agent" || routingSource === "default";
  return false;
}

/** What the pool's reason reads of a coder: a chat's model picker has no overview row to pass. */
type WhyPoolCoder = Pick<
  HarnessCoderOverviewRow,
  "name" | "harnessName" | "effectivePool" | "effectivePoolByProject"
>;

/** Why a harness's pool is in force, in the few words that follow its name. */
function harnessEffectiveReason(params: {
  source: Exclude<EffectivePoolSource, "legacy">;
  coder: WhyPoolCoder;
  sessionProject?: CoderProjectRef;
}): string {
  const { source, coder, sessionProject } = params;
  switch (source) {
    case "session":
      return "set on this session";
    case "project":
      return sessionProject?.name ? `${sessionProject.name}'s pool` : "this project's pool";
    case "agent":
      return `${coder.name}'s own pool`;
    case "harness":
      return `${coder.harnessName}'s harness default`;
  }
}

/** What keeps a pool from paying, for a screen that says it in its own words. */
export type WhyPoolFault = "unreadable" | "deleted" | "settings-unreadable";

export function resolveWhyActivePool(params: {
  why: CoderSessionWhyData | null;
  coder: WhyPoolCoder;
  /** The agent may be an ordinary one, which Coders never lists: `agent` can then also mean that no pool is set. */
  maybeOrdinaryAgent?: boolean;
  sessionProject?: CoderProjectRef;
  session?: CoderRunningSessionRef;
  meta?: CoderSessionRowMeta;
  pools: readonly AccountPool[];
  poolsSupported: boolean;
  /** The projects couldn't be read, so without the runtime's answer for this chat its pool may not be known. */
  projectsUnreadable?: boolean;
}): {
  poolId: string | null;
  poolName: string;
  unreadable: boolean;
  /** Which pool pays isn't known; `poolName` says so in place of a name. */
  unknown?: true;
  reasonLine: string;
  /** The reason alone, for a line that already names the pool; absent where only the sentence says it. */
  poolReason?: string;
  /** The kind of problem `reasonLine` says; absent where there is none, or no kind of its own. */
  fault?: WhyPoolFault;
  payerSummary: string | null;
} {
  const { why, coder, maybeOrdinaryAgent, sessionProject, meta, pools, poolsSupported, projectsUnreadable } = params;
  const poolById = new Map(pools.map((p) => [p.id, p]));
  const isDeletedPool = (id: string) => poolsSupported && pools.length > 0 && !poolById.has(id);
  const poolNameOf = (id: string, fallback?: string | null) => {
    if (fallback?.trim()) return fallback.trim();
    return poolById.get(id)?.name ?? (id === DEFAULT_POOL_ID ? DEFAULT_POOL_NAME : id);
  };
  const payerSummaryForPool = (id: string, poolName: string) =>
    formatWhyPayerNote(poolById.get(id)?.payerSummary ?? null, poolName, id);

  const storedPoolId = storedPoolIdOf(params.session, meta);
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
        fault: "unreadable",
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
        fault: "deleted",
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
    // For an ordinary agent the Default Pool from `agent` is its own pool or no pool set: only `routing.test` tells which.
    const reasonUnknown =
      maybeOrdinaryAgent && !routingAgrees && harnessEff.source === "agent" && poolId === DEFAULT_POOL_ID;
    const poolReason = routingAgrees
      ? inForceReason(routingActive.source)
      : reasonUnknown
        ? undefined
        : harnessEffectiveReason({ source: harnessEff.source, coder, sessionProject });

    return {
      poolId,
      poolName,
      unreadable: false,
      reasonLine: routingAgrees
        ? inForceSentence(routingActive)
        : `${poolName} is in force${poolReason ? `: ${poolReason}` : ""}.`,
      ...(poolReason ? { poolReason } : {}),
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
        fault: "settings-unreadable",
        payerSummary: null,
      };
    }
    if (!routingActive.exists || isDeletedPool(routingActive.id)) {
      return {
        poolId: null,
        poolName: `Pool unavailable (${routingActive.name})`,
        unreadable: true,
        reasonLine: inForceSentence({ ...routingActive, exists: false }),
        fault: "deleted",
        payerSummary: null,
      };
    }
    const resolvedName = poolNameOf(routingActive.id, routingActive.name);
    return {
      poolId: routingActive.id,
      poolName: resolvedName,
      unreadable: false,
      reasonLine: inForceSentence(routingActive),
      poolReason: inForceReason(routingActive.source),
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

  // What is left is the pool stored on the chat and the coder's own, and either can depend on the project.
  if (projectsUnreadable && !storedPoolHolds(meta)) {
    return {
      poolId: null,
      poolName: POOL_DEPENDS_ON_PROJECT,
      unreadable: false,
      unknown: true,
      reasonLine: "The projects couldn't be read, so which pool pays for this chat isn't known.",
      payerSummary: null,
    };
  }

  // 4. Stored session poolId from `sessions.list`, checked against live pools when supported.
  if (storedPoolId) {
    if (isDeletedPool(storedPoolId)) {
      return {
        poolId: null,
        poolName: `Pool unavailable (${storedPoolId})`,
        unreadable: true,
        reasonLine: `The account pool stored on this session (${storedPoolId}) was deleted, so nothing runs on it.`,
        payerSummary: null,
      };
    }
    const poolName = poolNameOf(storedPoolId);
    const assigned = formatPoolAssignedBy(meta?.poolAssignedBy);
    return {
      poolId: storedPoolId,
      poolName,
      unreadable: false,
      reasonLine: assigned
        ? `${poolName} is stored on this session (${assigned}).`
        : `${poolName} is stored on this session.`,
      payerSummary: payerSummaryForPool(storedPoolId, poolName),
    };
  }
  if (params.session?.projectUnreadable) {
    return {
      poolId: null,
      poolName: "Pool unavailable",
      unreadable: true,
      reasonLine: "This chat's project couldn't be read, so which pool pays for it isn't known.",
      payerSummary: null,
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

const RAW_AGENT_SESSION_KEY = /^agent:[^:\s]+:.+/;

/**
 * Display name for a session row on Admin > Harnesses > Coders.
 * Order: stored session title (`sessions.list` `title`), then session label
 * (`sessions.list` `label` or overview `label`), then non-key `displayName`,
 * falling back to `Session <key ending>` only when none is set.
 */
export function resolveCoderSessionTitle(params: {
  sessionKey: string;
  overviewLabel?: string;
  meta?: CoderSessionRowMeta;
}): string {
  const { sessionKey, overviewLabel, meta } = params;
  const candidates = [meta?.title, meta?.label, overviewLabel, meta?.displayName];
  for (const candidate of candidates) {
    const trimmed = candidate?.trim();
    if (trimmed && !RAW_AGENT_SESSION_KEY.test(trimmed)) {
      return trimmed;
    }
  }
  return `Session ${acpHarnessSessionTag(sessionKey)}`;
}

export function formatRecordedSessionModel(meta?: CoderSessionRowMeta): string | null {
  const model = meta?.model?.trim();
  if (!model) return null;
  const provider = meta?.modelProvider?.trim();
  return provider && !model.includes("/") ? `${provider}/${model}` : model;
}

/**
 * Format Fact 3 ("Model & rules") in a session's Why panel.
 *
 * Reads the model strictly from the session's own `sessions.list` record (`meta.model` /
 * `meta.modelProvider`) and never presents today's `routing.test` simulation (`route.primary`,
 * `route.chosenBy`, `route.matchedRuleId`) as the model or rule for a running session.
 */
export function formatWhyRouteLine(params: {
  transportMode: HarnessCoderOverviewRow["transportMode"];
  meta?: CoderSessionRowMeta;
}): string {
  const recordedModel = formatRecordedSessionModel(params.meta);
  if (params.transportMode === "machine-signed-in") {
    return recordedModel
      ? `${recordedModel} · Computer sign-in`
      : "No model recorded · Computer sign-in";
  }
  return recordedModel ?? "No model recorded · Follows Routing & Models";
}
