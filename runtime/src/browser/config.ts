import path from "node:path";
import { resolvePlayerOneDefaultBrowserRoot } from "../canon/paths.js";
import type { BrowserConfig, BrowserProfileConfig, PlayerOneConfig } from "../config/config.js";
import { resolveGatewayPort } from "../config/paths.js";
import {
  deriveDefaultBrowserCdpPortRange,
  deriveDefaultBrowserControlPort,
  DEFAULT_BROWSER_CONTROL_PORT,
} from "../config/port-defaults.js";
import { isLoopbackHost } from "../gateway/net.js";
import type { SsrFPolicy } from "../infra/net/ssrf.js";
import { resolveUserPath } from "../utils.js";
import type { BrowserWatchdogPolicy } from "./action-watchdog.js";
import {
  type BrowserScopePolicy,
  DEFAULT_BROWSER_SCOPE_MEMORY_MAX,
  DEFAULT_BROWSER_SCOPE_POLICY,
  formatSystemdMemorySize,
  parseSystemdAbsoluteMemoryBytes,
  resolveDefaultBrowserScopePolicy,
} from "./chrome-scope.js";
import {
  DEFAULT_PLAYER_ONE_BROWSER_COLOR,
  DEFAULT_PLAYER_ONE_BROWSER_ENABLED,
  DEFAULT_BROWSER_EVALUATE_ENABLED,
  DEFAULT_PLAYER_ONE_BROWSER_PROFILE_NAME,
} from "./constants.js";
import { CDP_PORT_RANGE_START } from "./profiles.js";
import { cdpRelayProfiles } from "./relay-profiles.js";

export const DEFAULT_BROWSER_IDLE_FAILSAFE_HOURS = 1;
export const DEFAULT_BROWSER_WATCHDOG_ACTION_BUDGET_MS = 60_000;
export const DEFAULT_BROWSER_WATCHDOG_MEMORY_CAP_MB = 2048;

/** The policy in force when a caller holds a config that predates the watchdog. */
export const DEFAULT_BROWSER_WATCHDOG_POLICY: BrowserWatchdogPolicy = {
  enabled: true,
  actionBudgetMs: DEFAULT_BROWSER_WATCHDOG_ACTION_BUDGET_MS,
  memoryCapBytes: DEFAULT_BROWSER_WATCHDOG_MEMORY_CAP_MB * 1024 * 1024,
};

export type ResolvedBrowserConfig = {
  enabled: boolean;
  evaluateEnabled: boolean;
  controlPort: number;
  cdpPortRangeStart: number;
  cdpPortRangeEnd: number;
  cdpProtocol: "http" | "https";
  cdpHost: string;
  cdpIsLoopback: boolean;
  remoteCdpTimeoutMs: number;
  remoteCdpHandshakeTimeoutMs: number;
  color: string;
  executablePath?: string;
  headless: boolean;
  noSandbox: boolean;
  attachOnly: boolean;
  defaultProfile: string;
  profiles: Record<string, BrowserProfileConfig>;
  ssrfPolicy?: SsrFPolicy;
  idleFailsafe: {
    enabled: boolean;
    idleMs: number;
  };
  /**
   * Optional so the many hand-built ResolvedBrowserConfig literals in the test
   * trees stay valid; readers fall back to DEFAULT_BROWSER_WATCHDOG_POLICY.
   */
  watchdog?: BrowserWatchdogPolicy;
  /**
   * Optional so hand-built ResolvedBrowserConfig literals in tests stay valid;
   * readers fall back to DEFAULT_BROWSER_SCOPE_POLICY.
   */
  scope?: BrowserScopePolicy;
  extraArgs: string[];
};

export type ResolvedBrowserProfile = {
  name: string;
  cdpPort: number;
  cdpUrl: string;
  cdpHost: string;
  cdpIsLoopback: boolean;
  userDataDir?: string;
  color: string;
  driver: "player-one" | "existing-session";
  attachOnly: boolean;
};

function normalizeHexColor(raw: string | undefined) {
  const value = (raw ?? "").trim();
  if (!value) {
    return DEFAULT_PLAYER_ONE_BROWSER_COLOR;
  }
  const normalized = value.startsWith("#") ? value : `#${value}`;
  if (!/^#[0-9a-fA-F]{6}$/.test(normalized)) {
    return DEFAULT_PLAYER_ONE_BROWSER_COLOR;
  }
  return normalized.toUpperCase();
}

function normalizeTimeoutMs(raw: number | undefined, fallback: number) {
  const value = typeof raw === "number" && Number.isFinite(raw) ? Math.floor(raw) : fallback;
  return value < 0 ? fallback : value;
}

function resolveBrowserIdleFailsafe(cfg: BrowserConfig | undefined): {
  enabled: boolean;
  idleMs: number;
} {
  const rawHours = cfg?.idleFailsafe?.idleHours;
  const idleHours =
    typeof rawHours === "number" && Number.isFinite(rawHours) && rawHours > 0
      ? rawHours
      : DEFAULT_BROWSER_IDLE_FAILSAFE_HOURS;
  return {
    enabled: cfg?.idleFailsafe?.enabled !== false,
    idleMs: idleHours * 60 * 60 * 1000,
  };
}

export function resolveBrowserWatchdogPolicy(cfg: BrowserConfig | undefined): BrowserWatchdogPolicy {
  const rawBudget = cfg?.watchdog?.actionBudgetMs;
  const actionBudgetMs =
    typeof rawBudget === "number" && Number.isFinite(rawBudget) && rawBudget > 0
      ? Math.floor(rawBudget)
      : DEFAULT_BROWSER_WATCHDOG_ACTION_BUDGET_MS;
  const rawCapMb = cfg?.watchdog?.memoryCapMb;
  const capMb =
    typeof rawCapMb === "number" && Number.isFinite(rawCapMb) && rawCapMb >= 0
      ? Math.floor(rawCapMb)
      : DEFAULT_BROWSER_WATCHDOG_MEMORY_CAP_MB;
  return {
    enabled: cfg?.watchdog?.enabled !== false,
    actionBudgetMs,
    memoryCapBytes: capMb > 0 ? capMb * 1024 * 1024 : null,
  };
}

export function resolveBrowserScopePolicy(
  cfg: BrowserConfig | undefined,
  opts?: { totalMemoryBytes?: number },
): BrowserScopePolicy {
  const enabled = cfg?.scope?.enabled !== false;
  const defaults = resolveDefaultBrowserScopePolicy(opts?.totalMemoryBytes);
  const rawHigh = cfg?.scope?.memoryHigh?.trim();
  const rawMax = cfg?.scope?.memoryMax?.trim();
  const parsedHigh = parseSystemdAbsoluteMemoryBytes(rawHigh);
  const parsedMax = parseSystemdAbsoluteMemoryBytes(rawMax);

  const defaultMaxBytes = parseSystemdAbsoluteMemoryBytes(defaults.memoryMax)!;
  const unclampedDefaultMaxBytes = parseSystemdAbsoluteMemoryBytes(DEFAULT_BROWSER_SCOPE_MEMORY_MAX)!;

  let memoryMax: string;
  let maxBytes: number;
  if (parsedMax !== null && rawMax) {
    memoryMax = rawMax;
    maxBytes = parsedMax;
  } else if (parsedHigh !== null && rawHigh && parsedHigh > defaultMaxBytes) {
    // Never let a host-clamped default MemoryMax undercut an explicit MemoryHigh.
    if (parsedHigh <= unclampedDefaultMaxBytes) {
      memoryMax = DEFAULT_BROWSER_SCOPE_MEMORY_MAX;
      maxBytes = unclampedDefaultMaxBytes;
    } else {
      memoryMax = rawHigh;
      maxBytes = parsedHigh;
    }
  } else {
    memoryMax = defaults.memoryMax;
    maxBytes = defaultMaxBytes;
  }

  let memoryHigh: string;
  if (parsedHigh !== null && rawHigh) {
    memoryHigh = parsedHigh <= maxBytes ? rawHigh : memoryMax;
  } else {
    const defaultHighBytes = parseSystemdAbsoluteMemoryBytes(defaults.memoryHigh)!;
    memoryHigh =
      defaultHighBytes <= maxBytes ? defaults.memoryHigh : formatSystemdMemorySize(Math.floor(maxBytes * 0.75));
  }

  return {
    enabled,
    memoryHigh,
    memoryMax,
  };
}

export { DEFAULT_BROWSER_SCOPE_POLICY };

function resolveCdpPortRangeStart(rawStart: number | undefined, fallbackStart: number, rangeSpan: number) {
  const start = typeof rawStart === "number" && Number.isFinite(rawStart) ? Math.floor(rawStart) : fallbackStart;
  if (start < 1 || start > 65535) {
    throw new Error(`browser.cdpPortRangeStart must be between 1 and 65535, got: ${start}`);
  }
  const maxStart = 65535 - rangeSpan;
  if (start > maxStart) {
    throw new Error(
      `browser.cdpPortRangeStart (${start}) is too high for a ${rangeSpan + 1}-port range; max is ${maxStart}.`,
    );
  }
  return start;
}

function normalizeStringList(raw: string[] | undefined): string[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) {
    return undefined;
  }
  const values = raw.map((value) => value.trim()).filter((value): value is string => value.length > 0);
  return values.length > 0 ? values : undefined;
}

function resolveBrowserSsrFPolicy(cfg: BrowserConfig | undefined): SsrFPolicy | undefined {
  const allowPrivateNetwork = cfg?.ssrfPolicy?.allowPrivateNetwork;
  const dangerouslyAllowPrivateNetwork = cfg?.ssrfPolicy?.dangerouslyAllowPrivateNetwork;
  const allowedHostnames = normalizeStringList(cfg?.ssrfPolicy?.allowedHostnames);
  const hostnameAllowlist = normalizeStringList(cfg?.ssrfPolicy?.hostnameAllowlist);
  const hasExplicitPrivateSetting = allowPrivateNetwork !== undefined || dangerouslyAllowPrivateNetwork !== undefined;
  // Browser defaults to trusted-network mode unless explicitly disabled by policy.
  const resolvedAllowPrivateNetwork =
    dangerouslyAllowPrivateNetwork === true || allowPrivateNetwork === true || !hasExplicitPrivateSetting;

  if (!resolvedAllowPrivateNetwork && !hasExplicitPrivateSetting && !allowedHostnames && !hostnameAllowlist) {
    return undefined;
  }

  return {
    ...(resolvedAllowPrivateNetwork ? { dangerouslyAllowPrivateNetwork: true } : {}),
    ...(allowedHostnames ? { allowedHostnames } : {}),
    ...(hostnameAllowlist ? { hostnameAllowlist } : {}),
  };
}

export function parseHttpUrl(raw: string, label: string) {
  const trimmed = raw.trim();
  const parsed = new URL(trimmed);
  const allowed = ["http:", "https:", "ws:", "wss:"];
  if (!allowed.includes(parsed.protocol)) {
    throw new Error(`${label} must be http(s) or ws(s), got: ${parsed.protocol.replace(":", "")}`);
  }

  const isSecure = parsed.protocol === "https:" || parsed.protocol === "wss:";
  const port =
    parsed.port && Number.parseInt(parsed.port, 10) > 0 ? Number.parseInt(parsed.port, 10) : isSecure ? 443 : 80;

  if (Number.isNaN(port) || port <= 0 || port > 65535) {
    throw new Error(`${label} has invalid port: ${parsed.port}`);
  }

  return {
    parsed,
    port,
    normalized: parsed.toString().replace(/\/$/, ""),
  };
}

/**
 * Ensure the default "player-one" profile exists in the profiles map.
 * Auto-creates it with the legacy CDP port (from browser.cdpUrl) or first port if missing.
 */
function ensureDefaultProfile(
  profiles: Record<string, BrowserProfileConfig> | undefined,
  defaultColor: string,
  legacyCdpPort?: number,
  derivedDefaultCdpPort?: number,
  legacyCdpUrl?: string,
): Record<string, BrowserProfileConfig> {
  const result = { ...profiles };
  if (!result[DEFAULT_PLAYER_ONE_BROWSER_PROFILE_NAME]) {
    result[DEFAULT_PLAYER_ONE_BROWSER_PROFILE_NAME] = {
      cdpPort: legacyCdpPort ?? derivedDefaultCdpPort ?? CDP_PORT_RANGE_START,
      color: defaultColor,
      // DERIVED at call time, not frozen from the import-time `CONFIG_DIR`.
      // This line is what mints the value every later comparison is made
      // against, so it comes from the same canon root the ownership checks
      // accept (`resolvePlayerOneManagedBrowserRoots`).
      userDataDir: path.join(
        resolvePlayerOneDefaultBrowserRoot(),
        DEFAULT_PLAYER_ONE_BROWSER_PROFILE_NAME,
        "user-data",
      ),
      // Preserve the full cdpUrl for ws/wss endpoints so resolveProfile()
      // doesn't reconstruct from cdpProtocol/cdpHost/cdpPort (which drops
      // the WebSocket protocol and query params like API keys).
      ...(legacyCdpUrl ? { cdpUrl: legacyCdpUrl } : {}),
    };
  }
  return result;
}

/**
 * Add a profile for every browser a CDP relay is attached to right now.
 *
 * The relay's profiles are the runtime's own and never reach the config file
 * (`relay-profiles.ts` says why), so this is the one place they join the table
 * every reader resolves against. Added LAST on purpose: while a person's
 * browser is attached, the live endpoint is the truth for its own name, and
 * that name carries a digest of the node id, so a configured row could only
 * collide with it deliberately.
 */
function withCdpRelayProfiles(profiles: Record<string, BrowserProfileConfig>): Record<string, BrowserProfileConfig> {
  const relays = cdpRelayProfiles();
  return Object.keys(relays).length > 0 ? { ...profiles, ...relays } : profiles;
}

/**
 * Ensure a built-in "user" profile exists for Chrome's existing-session attach flow.
 */
function ensureDefaultUserBrowserProfile(
  profiles: Record<string, BrowserProfileConfig>,
): Record<string, BrowserProfileConfig> {
  const result = { ...profiles };
  if (result.user) {
    return result;
  }
  result.user = {
    driver: "existing-session",
    attachOnly: true,
    color: "#00AA00",
  };
  return result;
}

export function resolveBrowserConfig(
  cfg: BrowserConfig | undefined,
  rootConfig?: PlayerOneConfig,
): ResolvedBrowserConfig {
  const enabled = cfg?.enabled ?? DEFAULT_PLAYER_ONE_BROWSER_ENABLED;
  const evaluateEnabled = cfg?.evaluateEnabled ?? DEFAULT_BROWSER_EVALUATE_ENABLED;
  const gatewayPort = resolveGatewayPort(rootConfig);
  const controlPort = deriveDefaultBrowserControlPort(gatewayPort ?? DEFAULT_BROWSER_CONTROL_PORT);
  const defaultColor = normalizeHexColor(cfg?.color);
  const remoteCdpTimeoutMs = normalizeTimeoutMs(cfg?.remoteCdpTimeoutMs, 1500);
  const remoteCdpHandshakeTimeoutMs = normalizeTimeoutMs(
    cfg?.remoteCdpHandshakeTimeoutMs,
    Math.max(2000, remoteCdpTimeoutMs * 2),
  );

  const derivedCdpRange = deriveDefaultBrowserCdpPortRange(controlPort);
  const cdpRangeSpan = derivedCdpRange.end - derivedCdpRange.start;
  const cdpPortRangeStart = resolveCdpPortRangeStart(cfg?.cdpPortRangeStart, derivedCdpRange.start, cdpRangeSpan);
  const cdpPortRangeEnd = cdpPortRangeStart + cdpRangeSpan;

  const rawCdpUrl = (cfg?.cdpUrl ?? "").trim();
  let cdpInfo:
    | {
        parsed: URL;
        port: number;
        normalized: string;
      }
    | undefined;
  if (rawCdpUrl) {
    cdpInfo = parseHttpUrl(rawCdpUrl, "browser.cdpUrl");
  } else {
    const derivedPort = controlPort + 1;
    if (derivedPort > 65535) {
      throw new Error(`Derived CDP port (${derivedPort}) is too high; check gateway port configuration.`);
    }
    const derived = new URL(`http://127.0.0.1:${derivedPort}`);
    cdpInfo = {
      parsed: derived,
      port: derivedPort,
      normalized: derived.toString().replace(/\/$/, ""),
    };
  }

  const headless = cfg?.headless === true;
  const noSandbox = cfg?.noSandbox === true;
  const attachOnly = cfg?.attachOnly === true;
  const executablePath = cfg?.executablePath?.trim() || undefined;

  const defaultProfileFromConfig = cfg?.defaultProfile?.trim() || undefined;
  // Use legacy cdpUrl port for backward compatibility when no profiles configured
  const legacyCdpPort = rawCdpUrl ? cdpInfo.port : undefined;
  const isWsUrl = cdpInfo.parsed.protocol === "ws:" || cdpInfo.parsed.protocol === "wss:";
  const legacyCdpUrl = rawCdpUrl && isWsUrl ? cdpInfo.normalized : undefined;
  const profiles = withCdpRelayProfiles(
    ensureDefaultUserBrowserProfile(
      ensureDefaultProfile(cfg?.profiles, defaultColor, legacyCdpPort, cdpPortRangeStart, legacyCdpUrl),
    ),
  );
  const cdpProtocol = cdpInfo.parsed.protocol === "https:" ? "https" : "http";

  const defaultProfile =
    defaultProfileFromConfig ??
    (profiles[DEFAULT_PLAYER_ONE_BROWSER_PROFILE_NAME] ? DEFAULT_PLAYER_ONE_BROWSER_PROFILE_NAME : "user");

  const extraArgs = Array.isArray(cfg?.extraArgs)
    ? cfg.extraArgs.filter((a): a is string => typeof a === "string" && a.trim().length > 0)
    : [];
  const ssrfPolicy = resolveBrowserSsrFPolicy(cfg);
  const idleFailsafe = resolveBrowserIdleFailsafe(cfg);
  const watchdog = resolveBrowserWatchdogPolicy(cfg);
  const scope = resolveBrowserScopePolicy(cfg);
  return {
    enabled,
    evaluateEnabled,
    controlPort,
    cdpPortRangeStart,
    cdpPortRangeEnd,
    cdpProtocol,
    cdpHost: cdpInfo.parsed.hostname,
    cdpIsLoopback: isLoopbackHost(cdpInfo.parsed.hostname),
    remoteCdpTimeoutMs,
    remoteCdpHandshakeTimeoutMs,
    color: defaultColor,
    executablePath,
    headless,
    noSandbox,
    attachOnly,
    defaultProfile,
    profiles,
    ssrfPolicy,
    idleFailsafe,
    watchdog,
    scope,
    extraArgs,
  };
}

/**
 * Resolve a profile by name from the config.
 * Returns null if the profile doesn't exist.
 */
export function resolveProfile(resolved: ResolvedBrowserConfig, profileName: string): ResolvedBrowserProfile | null {
  const profile = resolved.profiles[profileName];
  if (!profile) {
    return null;
  }

  const rawProfileUrl = profile.cdpUrl?.trim() ?? "";
  let cdpHost = resolved.cdpHost;
  let cdpPort = profile.cdpPort ?? 0;
  let cdpUrl = "";
  const driver = profile.driver === "existing-session" ? "existing-session" : "player-one";

  if (driver === "existing-session") {
    // existing-session uses Chrome MCP auto-connect; no CDP port/URL needed
    return {
      name: profileName,
      cdpPort: 0,
      cdpUrl: "",
      cdpHost: "",
      cdpIsLoopback: true,
      userDataDir: resolveUserPath(profile.userDataDir?.trim() || "") || undefined,
      color: profile.color,
      driver,
      attachOnly: true,
    };
  }

  if (rawProfileUrl) {
    const parsed = parseHttpUrl(rawProfileUrl, `browser.profiles.${profileName}.cdpUrl`);
    cdpHost = parsed.parsed.hostname;
    cdpPort = parsed.port;
    cdpUrl = parsed.normalized;
  } else if (cdpPort) {
    cdpUrl = `${resolved.cdpProtocol}://${resolved.cdpHost}:${cdpPort}`;
  } else {
    throw new Error(`Profile "${profileName}" must define cdpPort or cdpUrl.`);
  }

  return {
    name: profileName,
    cdpPort,
    cdpUrl,
    cdpHost,
    cdpIsLoopback: isLoopbackHost(cdpHost),
    userDataDir: resolveUserPath(profile.userDataDir?.trim() || "") || undefined,
    color: profile.color,
    driver,
    attachOnly: profile.attachOnly ?? resolved.attachOnly,
  };
}

export function shouldStartLocalBrowserServer(_resolved: ResolvedBrowserConfig) {
  return true;
}
