/**
 * Types for permanently-hosted managed apps. These extend the host_site
 * registry (../host-site.ts) so one maintained list covers both
 * static mounts and process-backed permanent sites.
 *
 * Durable INTENT (argv, port, autostart, url binding) lives in the registry
 * JSON. Volatile RUNTIME state (pid, child handle, log buffer, respawn timer)
 * lives only in memory -- see supervisor.ts.
 */

export type SiteKind = "static" | "app";

/** How hard we try to keep a crashed app alive before giving up. */
export interface AppRespawnPolicy {
  /** Rapid (<FAST_EXIT_RESET_MS) crashes allowed within `windowMs` before we give up. */
  maxRetries: number;
  /** Crash-counting window, ms. */
  windowMs: number;
}

/** The stable public URL binding for a process-backed site, managed through Player One Admin. */
export interface AppUrlBinding {
  /** Local port the public URL routes to. */
  port: number;
  /** The STABLE public subdomain / custom domain. The URL is a function of this. */
  domain: string;
  /** Player One Admin binding GUID once created. */
  bindingId?: string;
  /** "allocated" = first minted by /internal/sites; "custom" = operator-owned domain. */
  kind: "allocated" | "custom";
  /**
   * Set when the last re-bind failed and nothing is routing this domain.
   *
   * The domain is kept deliberately -- it is the operator's link and the next
   * boot should try to reclaim it -- but while this is present the URL resolves
   * to the platform and gets the default page. Surfaces must say so rather than
   * report a bare `publicUrl`: a registry that claims a working URL it knows is
   * unrouted defeats the four-surface diagnostic entirely, because every other
   * surface really is healthy (#487).
   */
  notRouting?: {
    /** Epoch ms of the failed re-bind. */
    since: number;
    /** What Player One Admin said, for the operator and the heal path. */
    reason: string;
  };
  /**
   * Set when the last gateway start could not read the site from the platform,
   * so nothing is known about it: the binding was not touched and most likely
   * still routes. Never a reason to call the address dead.
   */
  unchecked?: {
    /** Epoch ms of the failed read. */
    since: number;
    /** Why the read failed. */
    reason: string;
  };
  /**
   * A person changed this site in the dashboard, and the agent leaves it as
   * they left it (Frank, 2026-11-26): `off` -- they turned it off, so it stays
   * off at restart; `removed` -- they removed it, so it is not made again and
   * the app has no public address. Surfaces say so instead of a bare URL.
   */
  personChange?: {
    kind: "off" | "removed";
    /** Epoch ms the agent first saw it. */
    since: number;
  };
}

/** The durable spec for a managed app. */
export interface AppSpec {
  /** argv to spawn, e.g. ["npx","-y","serve","-l","5173","-s","."]. */
  argv: string[];
  /**
   * Working directory override. When absent the supervisor derives it from the
   * mount's workspaceId + dirPath (same resolution as static serving).
   */
  cwd?: string;
  /** Non-secret environment variables merged over the clean runtime allowlist. */
  env?: Record<string, string>;
  /**
   * Local port the server binds. Absent for a background service (a daemon
   * with no HTTP surface): it is supervised and autostarted exactly like a
   * server, but can never get a URL binding.
   */
  port?: number;
  /** Relaunch on runtime boot. */
  autostart: boolean;
  /** Capped crash-respawn policy. */
  respawn: AppRespawnPolicy;
  /** Stable public URL binding. Absent for LAN-only apps. */
  urlBinding?: AppUrlBinding;
}

export type AppStatus = "starting" | "running" | "crashed" | "failed" | "stopped";

/**
 * Durable failure/lifecycle state. The live child handle lives in memory, while
 * `pid` records the last launched OS pid so another launch or status check can
 * verify whether an original process is still serving. The restart counter is
 * persisted so a boot-loop across runtime restarts still counts toward the cap.
 */
export interface AppState {
  status: AppStatus;
  pid?: number;
  /** OS process start time (`/proc/<pid>/stat` field 22 on Linux) to guard against PID reuse. */
  pidStartTime?: string;
  lastExitCode?: number | null;
  lastExitSignal?: string | null;
  lastExitAtMs?: number;
  /** Rapid crashes counted in the current window. */
  restartsInWindow?: number;
  windowStartedAtMs?: number;
  lastError?: string;
}

export const DEFAULT_RESPAWN_POLICY: AppRespawnPolicy = {
  maxRetries: 5,
  windowMs: 10 * 60_000,
};

/** A process that ran at least this long before exiting "earned its keep": its rapid-crash counter resets. */
export const FAST_EXIT_RESET_MS = 60_000;

/** Exponential backoff curve for respawns. */
export const BACKOFF = {
  initialMs: 1_000,
  factor: 2,
  maxMs: 30_000,
  /** +/- fraction applied as jitter. */
  jitter: 0.2,
} as const;
