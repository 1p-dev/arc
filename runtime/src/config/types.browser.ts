export type BrowserProfileConfig = {
  /** CDP port for this profile. Allocated once at creation, persisted permanently. */
  cdpPort?: number;
  /** CDP URL for this profile (use for remote Chrome). */
  cdpUrl?: string;
  /** Explicit user data directory for existing-session Chrome MCP attachment. */
  userDataDir?: string;
  /** Profile driver (default: Player One). */
  driver?: "player-one" | "existing-session";
  /** If true, never launch a browser for this profile; only attach. Falls back to browser.attachOnly. */
  attachOnly?: boolean;
  /** Profile color (hex). Auto-assigned at creation. */
  color: string;
};
export type BrowserSnapshotDefaults = {
  /** Default snapshot mode (applies when mode is not provided). */
  mode?: "efficient";
};
export type BrowserSsrFPolicyConfig = {
  /** Legacy alias for private-network access. Prefer dangerouslyAllowPrivateNetwork. */
  allowPrivateNetwork?: boolean;
  /** If true, permit browser navigation to private/internal networks. Default: true */
  dangerouslyAllowPrivateNetwork?: boolean;
  /**
   * Explicitly allowed hostnames (exact-match), including blocked names like localhost.
   * Example: ["localhost", "metadata.internal"]
   */
  allowedHostnames?: string[];
  /**
   * Hostname allowlist patterns for browser navigation.
   * Supports exact hosts and "*.example.com" wildcard subdomains.
   */
  hostnameAllowlist?: string[];
};
export type BrowserIdleFailsafeConfig = {
  /** Enable automatic release of inactive managed browser sessions. Default: true. */
  enabled?: boolean;
  /** Hours before an inactive managed browser session is released. Default: 6. */
  idleHours?: number;
};
export type BrowserWatchdogConfig = {
  /** Enable the page-action watchdog and its memory cap. Default: true. */
  enabled?: boolean;
  /**
   * Budget for one page action when the caller supplies no deadline of its own
   * (the HTTP control server). In-process callers are watched just inside their
   * own transport deadline. Default: 60000.
   */
  actionBudgetMs?: number;
  /**
   * Managed-browser private memory, in MiB, above which a page action is
   * refused and the browser is recovered. 0 disables the cap. Default: 2048.
   */
  memoryCapMb?: number;
};
export type BrowserScopeConfig = {
  /** Enable Linux systemd user scope isolation for managed Chromium. Default: true. */
  enabled?: boolean;
  /** Soft memory limit for the browser scope as an absolute systemd size (e.g. "3G"). Default: "3G". */
  memoryHigh?: string;
  /** Hard memory limit for the browser scope as an absolute systemd size (e.g. "4G"). Default: "4G". */
  memoryMax?: string;
};
export type BrowserConfig = {
  enabled?: boolean;
  /** If false, disable browser act:evaluate (arbitrary JS). Default: true */
  evaluateEnabled?: boolean;
  /** Base URL of the CDP endpoint (for remote browsers). Default: loopback CDP on the derived port. */
  cdpUrl?: string;
  /** Remote CDP HTTP timeout (ms). Default: 1500. */
  remoteCdpTimeoutMs?: number;
  /** Remote CDP WebSocket handshake timeout (ms). Default: max(remoteCdpTimeoutMs * 2, 2000). */
  remoteCdpHandshakeTimeoutMs?: number;
  /** Accent color for the 1p browser profile (hex). Default: #FF4500 */
  color?: string;
  /** Override the browser executable path (all platforms). */
  executablePath?: string;
  /** Start Chrome headless (best-effort). Default: false */
  headless?: boolean;
  /** Pass --no-sandbox to Chrome (Linux containers). Default: false */
  noSandbox?: boolean;
  /** If true: never launch; only attach to an existing browser. Default: false */
  attachOnly?: boolean;
  /** Starting local CDP port for auto-assigned browser profiles. Default derives from runtime port. */
  cdpPortRangeStart?: number;
  /** Default profile to use when profile param is omitted. Default: "chrome" */
  defaultProfile?: string;
  /** Named browser profiles with explicit CDP ports or URLs. */
  profiles?: Record<string, BrowserProfileConfig>;
  /** Default snapshot options (applied by the browser tool/CLI when unset). */
  snapshotDefaults?: BrowserSnapshotDefaults;
  /** SSRF policy for browser navigation/open-tab operations. */
  ssrfPolicy?: BrowserSsrFPolicyConfig;
  /** Automatic lifecycle failsafe for inactive managed browser sessions. */
  idleFailsafe?: BrowserIdleFailsafeConfig;
  /** Watchdog for page actions that never answer, and the managed-browser memory cap. */
  watchdog?: BrowserWatchdogConfig;
  /** Linux systemd user scope isolation and absolute memory caps for managed Chromium. */
  scope?: BrowserScopeConfig;
  /**
   * Additional Chrome launch arguments.
   * Useful for stealth flags, window size overrides, or custom user-agent strings.
   * Example: ["--window-size=1920,1080", "--disable-infobars"]
   */
  extraArgs?: string[];
};
