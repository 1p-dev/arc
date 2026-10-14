import type { PlayerOneConfig } from "../config/config.js";
import type { ContextEngineInfo } from "../context-engine/types.js";

export const DEFAULT_PI_COMPACTION_RESERVE_TOKENS_FLOOR = 20_000;
export const DEFAULT_PLAYER_ONE_MANAGED_KEEP_RECENT_TOKENS = 5_000;

type PiSettingsManagerLike = {
  getCompactionReserveTokens: () => number;
  getCompactionKeepRecentTokens: () => number;
  applyOverrides: (overrides: {
    compaction: {
      reserveTokens?: number;
      keepRecentTokens?: number;
    };
  }) => void;
  setCompactionEnabled?: (enabled: boolean) => void;
};

export function ensurePiCompactionReserveTokens(params: {
  settingsManager: PiSettingsManagerLike;
  minReserveTokens?: number;
}): { didOverride: boolean; reserveTokens: number } {
  const minReserveTokens = params.minReserveTokens ?? DEFAULT_PI_COMPACTION_RESERVE_TOKENS_FLOOR;
  const current = params.settingsManager.getCompactionReserveTokens();

  if (current >= minReserveTokens) {
    return { didOverride: false, reserveTokens: current };
  }

  params.settingsManager.applyOverrides({
    compaction: { reserveTokens: minReserveTokens },
  });

  return { didOverride: true, reserveTokens: minReserveTokens };
}

export function resolveCompactionReserveTokensFloor(cfg?: PlayerOneConfig): number {
  const raw = cfg?.agents?.defaults?.compaction?.reserveTokensFloor;
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
    return Math.floor(raw);
  }
  return DEFAULT_PI_COMPACTION_RESERVE_TOKENS_FLOOR;
}

function toNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.floor(value);
}

function toPositiveInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.floor(value);
}

export function applyPiCompactionSettingsFromConfig(params: {
  settingsManager: PiSettingsManagerLike;
  cfg?: PlayerOneConfig;
}): {
  didOverride: boolean;
  compaction: { reserveTokens: number; keepRecentTokens: number };
} {
  const currentReserveTokens = params.settingsManager.getCompactionReserveTokens();
  const currentKeepRecentTokens = params.settingsManager.getCompactionKeepRecentTokens();
  const compactionCfg = params.cfg?.agents?.defaults?.compaction;

  const configuredReserveTokens = toNonNegativeInt(compactionCfg?.reserveTokens);
  const configuredKeepRecentTokens = toPositiveInt(compactionCfg?.keepRecentTokens);
  const reserveTokensFloor = resolveCompactionReserveTokensFloor(params.cfg);

  const targetReserveTokens = Math.max(configuredReserveTokens ?? currentReserveTokens, reserveTokensFloor);
  const targetKeepRecentTokens =
    configuredKeepRecentTokens ??
    (isPlayerOneManagedCompactionMode(compactionCfg?.mode)
      ? DEFAULT_PLAYER_ONE_MANAGED_KEEP_RECENT_TOKENS
      : currentKeepRecentTokens);

  const overrides: { reserveTokens?: number; keepRecentTokens?: number } = {};
  if (targetReserveTokens !== currentReserveTokens) {
    overrides.reserveTokens = targetReserveTokens;
  }
  if (targetKeepRecentTokens !== currentKeepRecentTokens) {
    overrides.keepRecentTokens = targetKeepRecentTokens;
  }

  const didOverride = Object.keys(overrides).length > 0;
  if (didOverride) {
    params.settingsManager.applyOverrides({ compaction: overrides });
  }

  return {
    didOverride,
    compaction: {
      reserveTokens: targetReserveTokens,
      keepRecentTokens: targetKeepRecentTokens,
    },
  };
}

/**
 * Platform default for pi's in-place auto-retry budget (pi's own default is 3).
 *
 * Pi's AgentSession retries retryable provider errors INSIDE a single embedded
 * attempt (blanket regex: quota-429s, 5xx, network blips all match) with
 * exponential backoff (baseDelayMs 2s -> 2s/4s/8s sleeps), starving the
 * runner's own rotation/model-failover for ~30s on a provider that cannot
 * recover (e.g. a subscription window exhausted). Two retries keep a real
 * safety net for transient errors on paths the model-fallback chain does NOT
 * guard (single-model chains, pinned sessions with no fallbacks) while roughly
 * halving the worst-case stall (2s+4s ≈ 6s of sleep + 3 round trips).
 * Suppressing retry only for GENUINE quota rate-limits is a planned follow-up
 * (the classifier exists: isTransientProviderLimitMessage).
 */
export const DEFAULT_EMBEDDED_PI_MAX_RETRIES = 2;

type PiRetrySettingsSnapshot = { retry?: { maxRetries?: unknown } };

type PiRetrySettingsManagerLike = {
  getGlobalSettings: () => PiRetrySettingsSnapshot;
  getProjectSettings: () => PiRetrySettingsSnapshot;
  applyOverrides: (overrides: { retry: { maxRetries: number } }) => void;
};

function readExplicitMaxRetries(snapshot: PiRetrySettingsSnapshot): number | undefined {
  return toNonNegativeInt(snapshot.retry?.maxRetries);
}

/**
 * Apply the platform retry budget UNLESS the operator explicitly set one in a
 * pi settings file (global agent-dir, project .pi/, or an enabled plugin
 * bundle -- all of which land in the manager's raw snapshots). An explicit
 * value is operator intent and wins, whatever it is.
 */
export function applyPiRetryDefaults(params: { settingsManager: PiRetrySettingsManagerLike }): {
  didOverride: boolean;
  maxRetries: number;
} {
  const explicit =
    readExplicitMaxRetries(params.settingsManager.getProjectSettings()) ??
    readExplicitMaxRetries(params.settingsManager.getGlobalSettings());
  if (explicit !== undefined) {
    return { didOverride: false, maxRetries: explicit };
  }
  params.settingsManager.applyOverrides({
    retry: { maxRetries: DEFAULT_EMBEDDED_PI_MAX_RETRIES },
  });
  return { didOverride: true, maxRetries: DEFAULT_EMBEDDED_PI_MAX_RETRIES };
}

/** Safeguard mode is the Player One-owned compaction path; default mode stays Pi-native. */
export function isPlayerOneManagedCompactionMode(mode: "default" | "safeguard" | undefined): boolean {
  return mode === "safeguard";
}

/** Decide whether Pi's internal auto-compaction should be disabled for this run. */
export function shouldDisablePiAutoCompaction(params: {
  managedSession: boolean;
  contextEngineInfo?: ContextEngineInfo;
}): boolean {
  return params.managedSession || params.contextEngineInfo?.ownsCompaction === true;
}

/** Disable Pi's threshold only; explicit session.compact() routes remain available. */
export function applyPiAutoCompactionGuard(params: {
  settingsManager: PiSettingsManagerLike;
  managedSession: boolean;
  contextEngineInfo?: ContextEngineInfo;
}): { supported: boolean; disabled: boolean } {
  const disable = shouldDisablePiAutoCompaction({
    managedSession: params.managedSession,
    contextEngineInfo: params.contextEngineInfo,
  });
  const hasMethod = typeof params.settingsManager.setCompactionEnabled === "function";
  if (!disable || !hasMethod) {
    return { supported: hasMethod, disabled: false };
  }
  params.settingsManager.setCompactionEnabled!(false);
  return { supported: true, disabled: true };
}
