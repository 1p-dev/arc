import { execFile, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_BROWSER_SCOPE_MEMORY_HIGH = "3G";
export const DEFAULT_BROWSER_SCOPE_MEMORY_MAX = "4G";
export const DEFAULT_BROWSER_SCOPE_MEMORY_HIGH_HOST_FRACTION = 0.25;
export const DEFAULT_BROWSER_SCOPE_MEMORY_MAX_HOST_FRACTION = 0.3;

/**
 * Matches an absolute systemd memory size (`K`, `M`, `G`, `T` IEC binary units).
 * Explicitly excludes percentages (`%`) so browser scopes stay bounded by an
 * absolute cap rather than scaling with total host RAM.
 */
export const SYSTEMD_ABSOLUTE_MEMORY_SIZE_RE = /^[1-9]\d*[KMGT]$/;

export type BrowserScopePolicy = {
  enabled: boolean;
  memoryHigh: string;
  memoryMax: string;
};

export const DEFAULT_BROWSER_SCOPE_POLICY: BrowserScopePolicy = {
  enabled: true,
  memoryHigh: DEFAULT_BROWSER_SCOPE_MEMORY_HIGH,
  memoryMax: DEFAULT_BROWSER_SCOPE_MEMORY_MAX,
};

const BROWSER_SCOPE_UNIT_PREFIX = "player-one-browser-";
const BROWSER_SCOPE_UNIT_RE = /^player-one-browser-[a-z0-9-]+\.scope$/;
const BROWSER_SCOPE_CGROUP_RE = /(?:^|\/)(player-one-browser-[a-z0-9-]+\.scope)(?:\/|$)/;
const SYSTEMD_SYSTEM_MARKER = "/run/systemd/system";
const SYSTEMD_PROBE_TIMEOUT_MS = 2_000;
const SYSTEMD_STOP_TIMEOUT_MS = 5_000;

const MEMORY_UNIT_BYTES: Record<string, number> = {
  K: 1024,
  M: 1024 ** 2,
  G: 1024 ** 3,
  T: 1024 ** 4,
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

export function formatSystemdMemoryMiB(bytes: number): string {
  const mib = Math.max(1, Math.floor(bytes / (1024 * 1024)));
  return `${mib}M`;
}

export function formatSystemdMemorySize(bytes: number): string {
  const mib = Math.max(1, Math.floor(bytes / (1024 * 1024)));
  if (mib % 1024 === 0) {
    return `${mib / 1024}G`;
  }
  return `${mib}M`;
}

const DEFAULT_BROWSER_SCOPE_MEMORY_HIGH_BYTES = 3 * 1024 ** 3;
const DEFAULT_BROWSER_SCOPE_MEMORY_MAX_BYTES = 4 * 1024 ** 3;

/**
 * Computes the default browser scope caps clamped to the host's physical RAM:
 * `MemoryHigh = min(3G, 25% of total RAM)` and `MemoryMax = min(4G, 30% of total RAM)`.
 * Explicitly configured sizes are never clamped.
 */
export function resolveDefaultBrowserScopePolicy(totalMemoryBytes = os.totalmem()): BrowserScopePolicy {
  if (!Number.isFinite(totalMemoryBytes) || totalMemoryBytes <= 0) {
    return { ...DEFAULT_BROWSER_SCOPE_POLICY };
  }
  const highBytes = Math.min(
    DEFAULT_BROWSER_SCOPE_MEMORY_HIGH_BYTES,
    Math.floor(totalMemoryBytes * DEFAULT_BROWSER_SCOPE_MEMORY_HIGH_HOST_FRACTION),
  );
  const maxBytes = Math.min(
    DEFAULT_BROWSER_SCOPE_MEMORY_MAX_BYTES,
    Math.floor(totalMemoryBytes * DEFAULT_BROWSER_SCOPE_MEMORY_MAX_HOST_FRACTION),
  );
  return {
    enabled: true,
    memoryHigh: formatSystemdMemorySize(Math.min(highBytes, maxBytes)),
    memoryMax: formatSystemdMemorySize(maxBytes),
  };
}

export function sanitizeBrowserScopeProfileName(profileName: string): string {
  const normalized = profileName
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return normalized || "default";
}

export function isValidBrowserScopeUnitName(unit: string): boolean {
  return BROWSER_SCOPE_UNIT_RE.test(unit);
}

export type BrowserSystemdScopeLaunch = {
  scopeUnit: string;
  command: "systemd-run";
  args: string[];
};

/**
 * Builds the `systemd-run --user --scope` argv that runs managed Chromium in
 * its own transient cgroup scope with absolute memory caps and strips
 * `DBUS_SESSION_BUS_ADDRESS` inside the child so Chromium does not call
 * `StartTransientUnit` to migrate its root process into `app-org.chromium.*`.
 */
export function buildBrowserSystemdScopeLaunch(params: {
  profileName: string;
  executablePath: string;
  chromeArgs: readonly string[];
  policy?: BrowserScopePolicy;
  shortId?: string;
}): BrowserSystemdScopeLaunch {
  const policy = params.policy ?? DEFAULT_BROWSER_SCOPE_POLICY;
  const safeProfile = sanitizeBrowserScopeProfileName(params.profileName);
  const rawShortId = params.shortId ?? crypto.randomBytes(4).toString("hex");
  const safeShortId = sanitizeBrowserScopeProfileName(rawShortId);
  const scopeUnit = `${BROWSER_SCOPE_UNIT_PREFIX}${safeProfile}-${safeShortId}.scope`;
  return {
    scopeUnit,
    command: "systemd-run",
    args: [
      "--user",
      "--scope",
      "--quiet",
      "--collect",
      `--unit=${scopeUnit}`,
      "-p",
      `MemoryHigh=${policy.memoryHigh}`,
      "-p",
      `MemoryMax=${policy.memoryMax}`,
      "-p",
      "OOMPolicy=kill",
      "--",
      "env",
      "-u",
      "DBUS_SESSION_BUS_ADDRESS",
      params.executablePath,
      ...params.chromeArgs,
    ],
  };
}

export type BrowserScopeProbeResult = { available: true } | { available: false; reason: string; warnOnSkip: boolean };

export type BrowserScopeProbeDeps = {
  pathExists?: (filePath: string) => boolean;
  runProbe?: (env: NodeJS.ProcessEnv, policy: BrowserScopePolicy) => { ok: true } | { ok: false; detail: string };
};

const probeCache = new Map<string, BrowserScopeProbeResult>();

export function resetBrowserScopeProbeCacheForTests(): void {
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

function hasReachableSystemdUserBus(env: NodeJS.ProcessEnv, pathExists: (filePath: string) => boolean): boolean {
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

function defaultRunSystemdScopeProbe(
  env: NodeJS.ProcessEnv,
  policy: BrowserScopePolicy,
): { ok: true } | { ok: false; detail: string } {
  const result = spawnSync(
    "systemd-run",
    [
      "--user",
      "--scope",
      "--quiet",
      "--collect",
      "-p",
      `MemoryHigh=${policy.memoryHigh}`,
      "-p",
      `MemoryMax=${policy.memoryMax}`,
      "-p",
      "OOMPolicy=kill",
      "--",
      "true",
    ],
    {
      env,
      timeout: SYSTEMD_PROBE_TIMEOUT_MS,
      stdio: ["ignore", "ignore", "pipe"],
      encoding: "utf8",
    },
  );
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

/**
 * Checks whether managed Chromium can be wrapped in a `systemd-run --user --scope`
 * on this host. Skips cleanly without warnings on Windows, macOS, Docker, and
 * non-systemd Linux environments; probes `systemd-run --user` once per bus
 * environment and policy, and caches the result (emitting `warnOnSkip: true`
 * only on the first failed probe).
 */
export function probeBrowserSystemdScopeAvailability(params?: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  policy?: BrowserScopePolicy;
  deps?: BrowserScopeProbeDeps;
}): BrowserScopeProbeResult {
  const platform = params?.platform ?? process.platform;
  if (platform !== "linux") {
    return { available: false, reason: "non-linux", warnOnSkip: false };
  }
  const policy = params?.policy ?? DEFAULT_BROWSER_SCOPE_POLICY;
  if (!policy.enabled) {
    return { available: false, reason: "disabled", warnOnSkip: false };
  }
  const env = params?.env ?? process.env;
  const cacheKey = `${platform}|${env.XDG_RUNTIME_DIR?.trim() ?? ""}|${env.DBUS_SESSION_BUS_ADDRESS?.trim() ?? ""}|${policy.memoryHigh}|${policy.memoryMax}`;
  const cached = probeCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const pathExists = params?.deps?.pathExists ?? defaultPathExists;
  if (!pathExists(SYSTEMD_SYSTEM_MARKER)) {
    const result: BrowserScopeProbeResult = { available: false, reason: "no-systemd", warnOnSkip: false };
    probeCache.set(cacheKey, result);
    return result;
  }
  if (!hasReachableSystemdUserBus(env, pathExists)) {
    const result: BrowserScopeProbeResult = { available: false, reason: "no-user-bus", warnOnSkip: false };
    probeCache.set(cacheKey, result);
    return result;
  }

  const runProbe = params?.deps?.runProbe ?? defaultRunSystemdScopeProbe;
  const probed = runProbe(env, policy);
  if (probed.ok) {
    const result: BrowserScopeProbeResult = { available: true };
    probeCache.set(cacheKey, result);
    return result;
  }
  // Cache with warnOnSkip: false so repeated launches do not repeat the same
  // probe failure warning while the first caller still logs it once.
  probeCache.set(cacheKey, { available: false, reason: probed.detail, warnOnSkip: false });
  return { available: false, reason: probed.detail, warnOnSkip: true };
}

const SYSTEMD_RUN_FAILURE_RE =
  /\b(?:systemd-run|transient|scope unit|StartTransientUnit|connect to bus|D-Bus|OOMPolicy|MemoryHigh|MemoryMax)\b|\benv:|Failed to (?:start|connect|create|set|allocate|parse|find)/i;

/**
 * Distinguishes a `systemd-run` / `env` wrapper failure from a genuine
 * Chromium startup crash so a real browser crash is not misattributed to scope
 * fallback and relaunched uncapped inside the gateway unit.
 */
export function isBrowserScopeLaunchFailure(params: {
  spawnError: Error | null;
  exitCode: number | null;
  stderrTail: string;
}): boolean {
  if (params.spawnError) {
    return true;
  }
  if (params.exitCode === null || params.exitCode === 0) {
    return false;
  }
  const trimmed = params.stderrTail.trim();
  if (!trimmed) {
    return true;
  }
  return SYSTEMD_RUN_FAILURE_RE.test(trimmed);
}

export type BrowserScopeVerificationResult =
  | { verified: true; observedScope: string }
  | { verified: false; reason: "unreadable" }
  | { verified: false; reason: "escaped"; observedCgroup: string };

/**
 * Verifies after launch that the Chromium root PID actually sits inside its
 * expected `player-one-browser-*.scope` by reading `/proc/<pid>/cgroup` once.
 * Returns `reason: "unreadable"` when `/proc/<pid>/cgroup` is unavailable
 * (non-Linux or restricted procfs) and `reason: "escaped"` when the process is
 * observed in another cgroup (for example `app-org.chromium.*`).
 */
export function verifyProcessInBrowserScope(
  pid: number,
  expectedScopeUnit: string,
  opts?: {
    platform?: NodeJS.Platform;
    readCgroupFile?: (pid: number) => string | null;
  },
): BrowserScopeVerificationResult {
  const platform = opts?.platform ?? process.platform;
  if (
    platform !== "linux" ||
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    !isValidBrowserScopeUnitName(expectedScopeUnit)
  ) {
    return { verified: false, reason: "unreadable" };
  }
  let content: string | null;
  try {
    content = opts?.readCgroupFile ? opts.readCgroupFile(pid) : fs.readFileSync(`/proc/${pid}/cgroup`, "utf8");
  } catch {
    return { verified: false, reason: "unreadable" };
  }
  if (!content || !content.trim()) {
    return { verified: false, reason: "unreadable" };
  }
  for (const line of content.split(/\r?\n/)) {
    const match = BROWSER_SCOPE_CGROUP_RE.exec(line.trim());
    if (match?.[1] === expectedScopeUnit) {
      return { verified: true, observedScope: expectedScopeUnit };
    }
  }
  const observedCgroup = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join(";");
  return { verified: false, reason: "escaped", observedCgroup };
}

/**
 * Reads `/proc/<pid>/cgroup` on Linux and returns the managed browser's
 * transient scope name when the process lives inside a `player-one-browser-*.scope`.
 */
export function readProcessBrowserScopeUnit(
  pid: number,
  opts?: {
    platform?: NodeJS.Platform;
    readCgroupFile?: (pid: number) => string | null;
  },
): string | undefined {
  const platform = opts?.platform ?? process.platform;
  if (platform !== "linux" || !Number.isSafeInteger(pid) || pid <= 0) {
    return undefined;
  }
  let content: string | null;
  try {
    content = opts?.readCgroupFile ? opts.readCgroupFile(pid) : fs.readFileSync(`/proc/${pid}/cgroup`, "utf8");
  } catch {
    return undefined;
  }
  if (!content) {
    return undefined;
  }
  for (const line of content.split(/\r?\n/)) {
    const match = BROWSER_SCOPE_CGROUP_RE.exec(line.trim());
    if (match?.[1] && isValidBrowserScopeUnitName(match[1])) {
      return match[1];
    }
  }
  return undefined;
}

/**
 * Escalation teardown for a managed browser scope via `systemctl --user stop`.
 * Only accepts validated `player-one-browser-*.scope` unit names and never
 * throws.
 */
export async function stopBrowserSystemdScope(
  scopeUnit: string,
  opts?: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    execStop?: (unit: string) => Promise<boolean>;
  },
): Promise<boolean> {
  const platform = opts?.platform ?? process.platform;
  if (platform !== "linux" || !isValidBrowserScopeUnitName(scopeUnit)) {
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
        (err) => {
          resolve(!err);
        },
      );
    } catch {
      resolve(false);
    }
  });
}
