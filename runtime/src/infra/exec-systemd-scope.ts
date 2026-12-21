import { execFile, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PlayerOneConfig } from "../config/config.js";

/**
 * Shared sub-slice directly under `app.slice`, making all local agent exec
 * scopes a single sibling of `player-one-gateway.service`. Using an underscore
 * avoids systemd's hyphen slice-hierarchy splitting (`systemd.slice(5)`).
 */
export const EXEC_SYSTEMD_SLICE = "app-playerone_exec.slice";
export const EXEC_SCOPE_UNIT_PREFIX = "player-one-exec-";
export const EXEC_SCOPE_DESCRIPTION = "Player One exec";
export const DEFAULT_EXEC_SCOPE_MEMORY_HIGH = "1G";
export const DEFAULT_EXEC_SCOPE_MEMORY_MAX = "2G";
export const DEFAULT_EXEC_SCOPE_SLICE_MEMORY_HIGH = "2G";
export const DEFAULT_EXEC_SCOPE_SLICE_MEMORY_MAX = "3G";
export const DEFAULT_EXEC_SCOPE_CPU_WEIGHT = 20;
export const DEFAULT_EXEC_SCOPE_TIMEOUT_STOP_SEC = "3s";

export const DEFAULT_EXEC_SCOPE_MEMORY_HIGH_HOST_FRACTION = 0.2;
export const DEFAULT_EXEC_SCOPE_MEMORY_MAX_HOST_FRACTION = 0.3;
export const DEFAULT_EXEC_SCOPE_SLICE_MEMORY_HIGH_HOST_FRACTION = 0.25;
export const DEFAULT_EXEC_SCOPE_SLICE_MEMORY_MAX_HOST_FRACTION = 0.35;

export const EXEC_SCOPE_MEMORY_BUDGET_HIGH_HEADROOM_BYTES = 256 * 1024 ** 2;
export const EXEC_SCOPE_MEMORY_BUDGET_MAX_HEADROOM_BYTES = 512 * 1024 ** 2;
export const EXEC_SCOPE_FALLBACK_COOLDOWN_MS = 30_000;

/**
 * Matches an absolute systemd memory size (`K`, `M`, `G`, `T` IEC binary units).
 * Explicitly excludes percentages (`%`) so exec scopes stay bounded by an
 * absolute cap rather than scaling with total host RAM.
 */
export const SYSTEMD_ABSOLUTE_MEMORY_SIZE_RE = /^[1-9]\d*[KMGT]$/;

const EXEC_SCOPE_UNIT_RE = /^player-one-exec-[a-z0-9-]+\.scope$/;
const SYSTEMD_SYSTEM_MARKER = "/run/systemd/system";
const SYSTEMD_PROBE_TIMEOUT_MS = 2_000;
const SYSTEMD_STOP_TIMEOUT_MS = 5_000;

const DEFAULT_CMD_HIGH_BYTES = 1 * 1024 ** 3;
const DEFAULT_CMD_MAX_BYTES = 2 * 1024 ** 3;
const DEFAULT_SLICE_HIGH_BYTES = 2 * 1024 ** 3;
const DEFAULT_SLICE_MAX_BYTES = 3 * 1024 ** 3;

const MEMORY_UNIT_BYTES: Record<string, number> = {
  K: 1024,
  M: 1024 ** 2,
  G: 1024 ** 3,
  T: 1024 ** 4,
};

export type ExecScopePolicy = {
  enabled: boolean;
  memoryHigh: string;
  memoryMax: string;
  sliceMemoryHigh: string;
  sliceMemoryMax: string;
  cpuWeight: number;
  memoryHighExplicit: boolean;
  memoryMaxExplicit: boolean;
  sliceMemoryHighExplicit: boolean;
  sliceMemoryMaxExplicit: boolean;
};

export type ExecScopeProbeResult =
  | {
      available: true;
      sliceConfigured: boolean;
      cpuWeightSupported: boolean;
      degradedReason?: string;
    }
  | {
      available: false;
      reason: string;
      warnOnSkip: boolean;
    };

export type ExecScopeProbeDeps = {
  pathExists?: (filePath: string) => boolean;
  runScopeProbe?: (
    env: NodeJS.ProcessEnv,
    policy: ExecScopePolicy,
    opts?: { includeCpuWeight?: boolean },
  ) => { ok: true } | { ok: false; detail: string };
  applySliceProperties?: (
    env: NodeJS.ProcessEnv,
    policy: ExecScopePolicy,
    opts?: { includeCpuWeight?: boolean },
  ) => { ok: true } | { ok: false; detail: string };
  now?: () => number;
};

export type ExecSystemdScopeLaunch = {
  scopeUnit: string;
  sliceUnit: string;
  argv: string[];
  env: Record<string, string>;
  memoryHigh: string;
  memoryMax: string;
};

export function parseSystemdAbsoluteMemoryBytes(raw: string | undefined): number | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (!SYSTEMD_ABSOLUTE_MEMORY_SIZE_RE.test(trimmed)) {
    return null;
  }
  const unit = trimmed.slice(-1);
  const multiplier = MEMORY_UNIT_BYTES[unit];
  const value = Number.parseInt(trimmed.slice(0, -1), 10);
  if (!multiplier || !Number.isSafeInteger(value) || value <= 0) {
    return null;
  }
  const bytes = value * multiplier;
  return Number.isSafeInteger(bytes) ? bytes : null;
}

export function formatSystemdMemorySize(bytes: number): string {
  const mib = Math.max(1, Math.floor(bytes / (1024 * 1024)));
  if (mib % 1024 === 0) {
    return `${mib / 1024}G`;
  }
  return `${mib}M`;
}

/**
 * Computes default per-command and shared-slice exec scope caps clamped to the
 * host's physical RAM so small Linux hosts stay bounded alongside the gateway's
 * 80% memory limit. Explicitly configured operator sizes are never clamped.
 */
export function resolveDefaultExecScopePolicy(totalMemoryBytes = os.totalmem()): ExecScopePolicy {
  if (!Number.isFinite(totalMemoryBytes) || totalMemoryBytes <= 0) {
    return {
      enabled: true,
      memoryHigh: DEFAULT_EXEC_SCOPE_MEMORY_HIGH,
      memoryMax: DEFAULT_EXEC_SCOPE_MEMORY_MAX,
      sliceMemoryHigh: DEFAULT_EXEC_SCOPE_SLICE_MEMORY_HIGH,
      sliceMemoryMax: DEFAULT_EXEC_SCOPE_SLICE_MEMORY_MAX,
      cpuWeight: DEFAULT_EXEC_SCOPE_CPU_WEIGHT,
      memoryHighExplicit: false,
      memoryMaxExplicit: false,
      sliceMemoryHighExplicit: false,
      sliceMemoryMaxExplicit: false,
    };
  }
  const sliceMaxBytes = Math.min(
    DEFAULT_SLICE_MAX_BYTES,
    Math.floor(totalMemoryBytes * DEFAULT_EXEC_SCOPE_SLICE_MEMORY_MAX_HOST_FRACTION),
  );
  const sliceHighBytes = Math.min(
    sliceMaxBytes,
    DEFAULT_SLICE_HIGH_BYTES,
    Math.floor(totalMemoryBytes * DEFAULT_EXEC_SCOPE_SLICE_MEMORY_HIGH_HOST_FRACTION),
  );
  const cmdMaxBytes = Math.min(
    sliceMaxBytes,
    DEFAULT_CMD_MAX_BYTES,
    Math.floor(totalMemoryBytes * DEFAULT_EXEC_SCOPE_MEMORY_MAX_HOST_FRACTION),
  );
  const cmdHighBytes = Math.min(
    cmdMaxBytes,
    sliceHighBytes,
    DEFAULT_CMD_HIGH_BYTES,
    Math.floor(totalMemoryBytes * DEFAULT_EXEC_SCOPE_MEMORY_HIGH_HOST_FRACTION),
  );
  return {
    enabled: true,
    memoryHigh: formatSystemdMemorySize(cmdHighBytes),
    memoryMax: formatSystemdMemorySize(cmdMaxBytes),
    sliceMemoryHigh: formatSystemdMemorySize(sliceHighBytes),
    sliceMemoryMax: formatSystemdMemorySize(sliceMaxBytes),
    cpuWeight: DEFAULT_EXEC_SCOPE_CPU_WEIGHT,
    memoryHighExplicit: false,
    memoryMaxExplicit: false,
    sliceMemoryHighExplicit: false,
    sliceMemoryMaxExplicit: false,
  };
}

function normalizeExplicitSize(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  return parseSystemdAbsoluteMemoryBytes(trimmed) !== null ? trimmed : null;
}

export function resolveExecScopePolicy(cfg?: PlayerOneConfig, totalMemoryBytes = os.totalmem()): ExecScopePolicy {
  const defaults = resolveDefaultExecScopePolicy(totalMemoryBytes);
  const resources = (cfg as { resources?: Record<string, unknown> } | undefined)?.resources ?? {};
  const execCfg = (resources.exec ?? {}) as Record<string, unknown>;
  const raw = (execCfg.scope ?? {}) as Record<string, unknown>;

  const enabled = raw.enabled !== false;
  const explicitHigh = normalizeExplicitSize(raw.memoryHigh);
  const explicitMax = normalizeExplicitSize(raw.memoryMax);
  const explicitSliceHigh = normalizeExplicitSize(raw.sliceMemoryHigh);
  const explicitSliceMax = normalizeExplicitSize(raw.sliceMemoryMax);
  const rawCpuWeight = raw.cpuWeight;
  const cpuWeight =
    typeof rawCpuWeight === "number" && Number.isInteger(rawCpuWeight) && rawCpuWeight >= 1 && rawCpuWeight <= 10_000
      ? rawCpuWeight
      : defaults.cpuWeight;

  // Keep high <= max when only one side of a pair is explicitly configured.
  let memoryHigh = explicitHigh ?? defaults.memoryHigh;
  let memoryMax = explicitMax ?? defaults.memoryMax;
  const highBytes = parseSystemdAbsoluteMemoryBytes(memoryHigh);
  const maxBytes = parseSystemdAbsoluteMemoryBytes(memoryMax);
  if (highBytes !== null && maxBytes !== null && highBytes > maxBytes) {
    if (explicitHigh && !explicitMax) {
      memoryMax = memoryHigh;
    } else if (!explicitHigh && explicitMax) {
      memoryHigh = memoryMax;
    }
  }

  let sliceMemoryHigh = explicitSliceHigh ?? defaults.sliceMemoryHigh;
  let sliceMemoryMax = explicitSliceMax ?? defaults.sliceMemoryMax;
  const sliceHighBytes = parseSystemdAbsoluteMemoryBytes(sliceMemoryHigh);
  const sliceMaxBytes = parseSystemdAbsoluteMemoryBytes(sliceMemoryMax);
  if (sliceHighBytes !== null && sliceMaxBytes !== null && sliceHighBytes > sliceMaxBytes) {
    if (explicitSliceHigh && !explicitSliceMax) {
      sliceMemoryMax = sliceMemoryHigh;
    } else if (!explicitSliceHigh && explicitSliceMax) {
      sliceMemoryHigh = sliceMemoryMax;
    }
  }

  return {
    enabled,
    memoryHigh,
    memoryMax,
    sliceMemoryHigh,
    sliceMemoryMax,
    cpuWeight,
    memoryHighExplicit: explicitHigh !== null,
    memoryMaxExplicit: explicitMax !== null,
    sliceMemoryHighExplicit: explicitSliceHigh !== null,
    sliceMemoryMaxExplicit: explicitSliceMax !== null,
  };
}

/**
 * Resolves the effective per-command MemoryHigh / MemoryMax so an admitted
 * `memoryBudget` is never starved or silently OOM-killed below Arc's own PSS
 * limit. Unconfigured defaults lift above `memoryBudgetBytes` with page-cache
 * headroom (+256 MiB high / +512 MiB max); explicit operator caps are kept.
 */
export function resolveEffectiveExecCommandScopeCaps(params: {
  policy: ExecScopePolicy;
  memoryBudgetBytes?: number | null;
}): { memoryHigh: string; memoryMax: string } {
  const baseHigh = parseSystemdAbsoluteMemoryBytes(params.policy.memoryHigh) ?? DEFAULT_CMD_HIGH_BYTES;
  const baseMax = parseSystemdAbsoluteMemoryBytes(params.policy.memoryMax) ?? DEFAULT_CMD_MAX_BYTES;
  const budget = params.memoryBudgetBytes;
  if (typeof budget !== "number" || !Number.isFinite(budget) || budget <= 0) {
    return { memoryHigh: params.policy.memoryHigh, memoryMax: params.policy.memoryMax };
  }
  const liftedHigh = params.policy.memoryHighExplicit
    ? baseHigh
    : Math.max(baseHigh, budget + EXEC_SCOPE_MEMORY_BUDGET_HIGH_HEADROOM_BYTES);
  const liftedMax = params.policy.memoryMaxExplicit
    ? baseMax
    : Math.max(baseMax, budget + EXEC_SCOPE_MEMORY_BUDGET_MAX_HEADROOM_BYTES);
  const effectiveMax = Math.max(liftedHigh, liftedMax);
  const effectiveHigh = Math.min(liftedHigh, effectiveMax);
  return {
    memoryHigh:
      effectiveHigh === baseHigh && params.policy.memoryHighExplicit
        ? params.policy.memoryHigh
        : formatSystemdMemorySize(effectiveHigh),
    memoryMax:
      effectiveMax === baseMax && params.policy.memoryMaxExplicit
        ? params.policy.memoryMax
        : formatSystemdMemorySize(effectiveMax),
  };
}

export function sanitizeExecScopeSegment(raw: string): string {
  const normalized = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/g, "");
  return normalized || "run";
}

export function isValidExecScopeUnitName(unit: string | undefined): unit is string {
  return typeof unit === "string" && EXEC_SCOPE_UNIT_RE.test(unit);
}

const probeCache = new Map<string, ExecScopeProbeResult>();
let fallbackCooldownUntilMs = 0;

export function resetExecScopeProbeCacheForTests(): void {
  probeCache.clear();
  fallbackCooldownUntilMs = 0;
}

export function markExecScopeFallbackCooldown(nowMs = Date.now()): void {
  fallbackCooldownUntilMs = Math.max(fallbackCooldownUntilMs, nowMs + EXEC_SCOPE_FALLBACK_COOLDOWN_MS);
  probeCache.clear();
}

function defaultPathExists(filePath: string): boolean {
  try {
    return fs.existsSync(filePath);
  } catch {
    return false;
  }
}

function extractUnixBusSocketPath(address: string): string | null {
  for (const part of address.split(";")) {
    const trimmed = part.trim();
    if (!trimmed.startsWith("unix:")) {
      continue;
    }
    for (const kv of trimmed.slice("unix:".length).split(",")) {
      if (kv.startsWith("path=")) {
        const socketPath = kv.slice("path=".length).trim();
        return socketPath || null;
      }
    }
  }
  return null;
}

export function hasReachableSystemdUserBus(
  env: NodeJS.ProcessEnv,
  pathExists: (filePath: string) => boolean = defaultPathExists,
): boolean {
  const xdgRuntimeDir = env.XDG_RUNTIME_DIR?.trim();
  if (xdgRuntimeDir && pathExists(path.posix.join(xdgRuntimeDir, "bus"))) {
    return true;
  }
  const dbusAddress = env.DBUS_SESSION_BUS_ADDRESS?.trim();
  if (!dbusAddress) {
    return false;
  }
  const socketPath = extractUnixBusSocketPath(dbusAddress);
  if (socketPath) {
    return pathExists(socketPath);
  }
  return true;
}

function defaultRunScopeProbe(
  env: NodeJS.ProcessEnv,
  policy: ExecScopePolicy,
  opts?: { includeCpuWeight?: boolean },
): { ok: true } | { ok: false; detail: string } {
  const args = [
    "--user",
    "--scope",
    "--quiet",
    "--collect",
    `--description=${EXEC_SCOPE_DESCRIPTION} probe`,
    `--slice=${EXEC_SYSTEMD_SLICE}`,
    "-p",
    `MemoryHigh=${policy.memoryHigh}`,
    "-p",
    `MemoryMax=${policy.memoryMax}`,
    "-p",
    "OOMPolicy=kill",
    "-p",
    `TimeoutStopSec=${DEFAULT_EXEC_SCOPE_TIMEOUT_STOP_SEC}`,
    ...(opts?.includeCpuWeight ? ["-p", `CPUWeight=${policy.cpuWeight}`] : []),
    "--",
    "true",
  ];
  const result = spawnSync("systemd-run", args, {
    env,
    timeout: SYSTEMD_PROBE_TIMEOUT_MS,
    stdio: ["ignore", "ignore", "pipe"],
    encoding: "utf8",
  });
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    return {
      ok: false,
      detail: code ? `${code} systemd-run` : result.error.message || "systemd-run probe error",
    };
  }
  if (result.status === 0) {
    return { ok: true };
  }
  const stderr = typeof result.stderr === "string" ? result.stderr.replace(/\s+/g, " ").trim() : "";
  return {
    ok: false,
    detail: stderr || `systemd-run exited with code ${result.status ?? "unknown"}`,
  };
}

function defaultApplySliceProperties(
  env: NodeJS.ProcessEnv,
  policy: ExecScopePolicy,
  opts?: { includeCpuWeight?: boolean },
): { ok: true } | { ok: false; detail: string } {
  const props = [
    `MemoryHigh=${policy.sliceMemoryHigh}`,
    `MemoryMax=${policy.sliceMemoryMax}`,
    ...(opts?.includeCpuWeight !== false ? [`CPUWeight=${policy.cpuWeight}`] : []),
  ];
  const result = spawnSync("systemctl", ["--user", "set-property", "--runtime", EXEC_SYSTEMD_SLICE, ...props], {
    env,
    timeout: SYSTEMD_PROBE_TIMEOUT_MS,
    stdio: ["ignore", "ignore", "pipe"],
    encoding: "utf8",
  });
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    return {
      ok: false,
      detail: code ? `${code} systemctl` : result.error.message || "systemctl set-property error",
    };
  }
  if (result.status === 0) {
    return { ok: true };
  }
  const stderr = typeof result.stderr === "string" ? result.stderr.replace(/\s+/g, " ").trim() : "";
  return {
    ok: false,
    detail: stderr || `systemctl set-property exited with code ${result.status ?? "unknown"}`,
  };
}

/**
 * Checks once per (bus environment, policy) whether local exec commands can be
 * isolated in `app-playerone_exec.slice` via `systemd-run --user --scope`.
 * Skips silently on non-Linux, disabled policy, containers, and hosts without a
 * reachable systemd user bus. Tolerates hosts without `cpu` delegation by
 * degrading to memory-only slice properties instead of failing open.
 */
export function probeExecSystemdScopeAvailability(params?: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  policy?: ExecScopePolicy;
  deps?: ExecScopeProbeDeps;
}): ExecScopeProbeResult {
  const platform = params?.platform ?? process.platform;
  if (platform !== "linux") {
    return { available: false, reason: "non-linux", warnOnSkip: false };
  }
  const policy = params?.policy ?? resolveDefaultExecScopePolicy();
  if (!policy.enabled) {
    return { available: false, reason: "disabled", warnOnSkip: false };
  }
  const now = params?.deps?.now ?? Date.now;
  if (now() < fallbackCooldownUntilMs) {
    return { available: false, reason: "fallback-cooldown", warnOnSkip: false };
  }

  const env = params?.env ?? process.env;
  const cacheKey = [
    platform,
    env.XDG_RUNTIME_DIR?.trim() ?? "",
    env.DBUS_SESSION_BUS_ADDRESS?.trim() ?? "",
    policy.memoryHigh,
    policy.memoryMax,
    policy.sliceMemoryHigh,
    policy.sliceMemoryMax,
    String(policy.cpuWeight),
  ].join("|");
  const cached = probeCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const pathExists = params?.deps?.pathExists ?? defaultPathExists;
  if (!pathExists(SYSTEMD_SYSTEM_MARKER)) {
    const result: ExecScopeProbeResult = { available: false, reason: "no-systemd", warnOnSkip: false };
    probeCache.set(cacheKey, result);
    return result;
  }
  if (!hasReachableSystemdUserBus(env, pathExists)) {
    const result: ExecScopeProbeResult = { available: false, reason: "no-user-bus", warnOnSkip: false };
    probeCache.set(cacheKey, result);
    return result;
  }

  const runScopeProbe = params?.deps?.runScopeProbe ?? defaultRunScopeProbe;
  const probed = runScopeProbe(env, policy, { includeCpuWeight: false });
  if (!probed.ok) {
    probeCache.set(cacheKey, { available: false, reason: probed.detail, warnOnSkip: false });
    return { available: false, reason: probed.detail, warnOnSkip: true };
  }

  const applySlice = params?.deps?.applySliceProperties ?? defaultApplySliceProperties;
  const sliceWithCpu = applySlice(env, policy, { includeCpuWeight: true });
  if (sliceWithCpu.ok) {
    const result: ExecScopeProbeResult = {
      available: true,
      sliceConfigured: true,
      cpuWeightSupported: true,
    };
    probeCache.set(cacheKey, result);
    return result;
  }

  // Host may not delegate the `cpu` controller to user units: retry memory-only
  // on the slice so page-cache isolation still works.
  const sliceMemOnly = applySlice(env, policy, { includeCpuWeight: false });
  if (sliceMemOnly.ok) {
    const result: ExecScopeProbeResult = {
      available: true,
      sliceConfigured: true,
      cpuWeightSupported: false,
      degradedReason: sliceWithCpu.detail,
    };
    probeCache.set(cacheKey, result);
    return result;
  }

  // Fallback when `systemctl --user set-property` on the slice is disallowed:
  // still run each command in its own scope, with per-scope CPUWeight if supported.
  const scopeWithCpu = runScopeProbe(env, policy, { includeCpuWeight: true });
  const result: ExecScopeProbeResult = {
    available: true,
    sliceConfigured: false,
    cpuWeightSupported: scopeWithCpu.ok,
    degradedReason: sliceMemOnly.detail,
  };
  probeCache.set(cacheKey, result);
  return result;
}

const BUS_ENV_KEYS = ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"] as const;

/**
 * Builds the `systemd-run --user --scope` argv and spawn environment for a
 * local exec command.
 *
 * - Passes a constant `--description` so command lines are never logged to
 *   `journalctl --user`.
 * - Preserves the gateway's own user-bus variables in the `spawn` environment
 *   so caller overrides of `XDG_RUNTIME_DIR` / `DBUS_SESSION_BUS_ADDRESS`
 *   cannot poison `systemd-run` and force a fail-open bypass; when a caller
 *   genuinely differed on either key, restores the caller's value after `--`
 *   via `env` (zero extra wrapper in the common case).
 */
export function buildExecSystemdScopeLaunch(params: {
  sessionId: string;
  targetArgv: readonly string[];
  childEnv: Record<string, string>;
  hostEnv?: NodeJS.ProcessEnv;
  policy: ExecScopePolicy;
  memoryBudgetBytes?: number | null;
  probeResult: Extract<ExecScopeProbeResult, { available: true }>;
  shortId?: string;
}): ExecSystemdScopeLaunch {
  if (params.targetArgv.length === 0) {
    throw new Error("Exec scope target argv cannot be empty.");
  }
  const safeSession = sanitizeExecScopeSegment(params.sessionId);
  const rawShortId = params.shortId ?? crypto.randomBytes(4).toString("hex");
  const safeShortId = sanitizeExecScopeSegment(rawShortId).slice(0, 12) || "run";
  const scopeUnit = `${EXEC_SCOPE_UNIT_PREFIX}${safeSession}-${safeShortId}.scope`;
  const caps = resolveEffectiveExecCommandScopeCaps({
    policy: params.policy,
    memoryBudgetBytes: params.memoryBudgetBytes,
  });

  const hostEnv = params.hostEnv ?? process.env;
  const spawnEnv: Record<string, string> = { ...params.childEnv };
  const restoreEnvArgs: string[] = [];
  for (const key of BUS_ENV_KEYS) {
    const hostVal = hostEnv[key];
    const childHas = Object.prototype.hasOwnProperty.call(params.childEnv, key);
    const childVal = childHas ? params.childEnv[key] : undefined;
    if (typeof hostVal === "string" && hostVal !== childVal) {
      spawnEnv[key] = hostVal;
      if (childHas && typeof childVal === "string") {
        restoreEnvArgs.push(`${key}=${childVal}`);
      } else {
        restoreEnvArgs.push("-u", key);
      }
    }
  }
  const busRestorePrefix = restoreEnvArgs.length > 0 ? ["env", ...restoreEnvArgs] : [];

  const attachPerScopeCpuWeight = !params.probeResult.sliceConfigured && params.probeResult.cpuWeightSupported;

  const argv = [
    "systemd-run",
    "--user",
    "--scope",
    "--quiet",
    "--collect",
    `--description=${EXEC_SCOPE_DESCRIPTION}`,
    `--slice=${EXEC_SYSTEMD_SLICE}`,
    `--unit=${scopeUnit}`,
    "-p",
    `MemoryHigh=${caps.memoryHigh}`,
    "-p",
    `MemoryMax=${caps.memoryMax}`,
    "-p",
    "OOMPolicy=kill",
    "-p",
    `TimeoutStopSec=${DEFAULT_EXEC_SCOPE_TIMEOUT_STOP_SEC}`,
    ...(attachPerScopeCpuWeight ? ["-p", `CPUWeight=${params.policy.cpuWeight}`] : []),
    "--",
    ...busRestorePrefix,
    ...params.targetArgv,
  ];

  return {
    scopeUnit,
    sliceUnit: EXEC_SYSTEMD_SLICE,
    argv,
    env: spawnEnv,
    memoryHigh: caps.memoryHigh,
    memoryMax: caps.memoryMax,
  };
}

const STRICT_SYSTEMD_RUN_ERROR_RE =
  /^(?:Failed to (?:connect to bus|start transient scope unit|create bus connection|parse|set|allocate)|Unknown (?:property|assignment)|Operation not permitted|Cannot determine user|systemd-run:)/im;

/**
 * Distinguishes a pre-exec `systemd-run` failure from a command's own exit so
 * non-idempotent commands (e.g. `rm foo && false` exiting 1 with empty stderr)
 * are NEVER double-executed on fallback.
 */
export function isExecScopeLaunchFailure(params: {
  spawnError: Error | null;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | number | null;
  stdoutBytes: number;
  stderrTail: string;
}): boolean {
  if (params.spawnError) {
    return true;
  }
  if (params.exitCode !== 1 || params.exitSignal != null) {
    return false;
  }
  if (params.stdoutBytes > 0) {
    return false;
  }
  const trimmed = params.stderrTail.trim();
  if (!trimmed) {
    return false;
  }
  return STRICT_SYSTEMD_RUN_ERROR_RE.test(trimmed);
}

/**
 * Stops a validated `player-one-exec-*.scope` unit by name via
 * `systemctl --user stop`. Stopping by unit (rather than signaling PID/PGID)
 * leaves processes that migrated into a nested scope (such as `ops-scope.sh`
 * creating `ops-*.scope`) completely untouched. Never throws.
 */
export async function stopExecSystemdScope(
  scopeUnit: string,
  opts?: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    execStop?: (unit: string) => Promise<boolean>;
  },
): Promise<boolean> {
  const platform = opts?.platform ?? process.platform;
  if (platform !== "linux" || !isValidExecScopeUnitName(scopeUnit)) {
    return false;
  }
  if (opts?.execStop) {
    try {
      return await opts.execStop(scopeUnit);
    } catch {
      return false;
    }
  }
  return await new Promise<boolean>((resolve) => {
    try {
      execFile(
        "systemctl",
        ["--user", "stop", scopeUnit],
        {
          env: opts?.env ?? process.env,
          timeout: opts?.timeoutMs ?? SYSTEMD_STOP_TIMEOUT_MS,
        },
        (err, _stdout, stderr) => {
          if (!err) {
            resolve(true);
            return;
          }
          // Exit code 5 / "not loaded" means `--collect` already cleaned up the
          // scope (for example when a nested `ops-scope.sh` moved the process out).
          const stderrText = typeof stderr === "string" ? stderr : "";
          if (/not loaded|not found/i.test(stderrText)) {
            resolve(true);
            return;
          }
          resolve(false);
        },
      );
    } catch {
      resolve(false);
    }
  });
}
