import type { Server } from "node:http";
import type { RunningChrome } from "./chrome.js";
import type { BrowserTransport } from "./client.js";
import type { BrowserTab } from "./client.js";
import type { ResolvedBrowserConfig, ResolvedBrowserProfile } from "./config.js";

export type { BrowserTab };

/**
 * Runtime state for a single profile's Chrome instance.
 */
export type ProfileRuntimeState = {
  profile: ResolvedBrowserProfile;
  running: RunningChrome | null;
  /** Sticky tab selection when callers omit targetId (keeps snapshot+act consistent). */
  lastTargetId?: string | null;
  /**
   * Sticky selection per agent chat. One profile is shared by every chat on the
   * instance, so a single lastTargetId hands one chat the tab another chat just
   * touched; this keeps each chat's stickiness to its own tabs.
   */
  lastTargetIdBySession?: Map<string, string>;
  reconcile?: {
    previousProfile: ResolvedBrowserProfile;
    reason: string;
  } | null;
  /**
   * When this profile's browser was last needed. Every route that needs the
   * browser running (agent calls, the UI proxy, handoffs) refreshes it through
   * ensureBrowserAvailable; status reads never do. Unset until the first such
   * operation. The idle lifecycle (#621) reads it the way the sweeper reads a
   * chrome-mcp session's lastUsedAtMs.
   */
  lastUsedAtMs?: number;
  /**
   * The last time ensureBrowserAvailable stopped a running browser and launched
   * another in its place, and why (#625). Read by ensureTabAvailable so a
   * targetId that died with the old browser is refused with the cause. A
   * `settings-changed` replacement is one a config change asked for (#853): the
   * call that performs it says so in its result.
   */
  lastReplacedRunning?: {
    atMs: number;
    pid: number;
    reason: string;
    cause?: "unresponsive" | "settings-changed";
    /** Chats told that this restart took their tab, so none is refused for it twice. */
    toldSessionKeys?: Set<string>;
  } | null;
};

/**
 * A running player-one-driver browser this control server owns, as the idle
 * lifecycle, the agent's `sessions` view and resource diagnostics see it.
 */
export type NativeBrowserRuntimeInfo = {
  profile: string;
  userDataDir: string;
  pid: number;
  startedAtMs: number;
  lastUsedAtMs: number;
  ageMs: number;
  idleMs: number;
  /** Browser operations executing for an agent right now. */
  activeCalls: number;
  connectionCount: number;
  /** A visible (observe or human-login) backend is attached; housekeeping never stops it. */
  visualBackend: boolean;
};

export type StopIdleBrowserOptions = {
  /** Stop only the exact browser that was inventoried. */
  expectedPid?: number;
  /** Skip when the browser served an operation since it was inventoried. */
  expectedLastUsedAtMs?: number;
  /** Skip while an agent call is in flight (default true). */
  requireInactive?: boolean;
  /** Why the browser is being stopped; for the log line only. */
  reason?: "idle-failsafe" | "memory-pressure";
};

export type StopIdleBrowserResult = {
  stopped: boolean;
  skippedReason?: "not-running" | "activity-changed" | "active" | "visual-browser";
};

export type BrowserServerState = {
  server?: Server | null;
  port: number;
  resolved: ResolvedBrowserConfig;
  profiles: Map<string, ProfileRuntimeState>;
};

type BrowserProfileActions = {
  ensureBrowserAvailable: () => Promise<void>;
  ensureTabAvailable: (targetId?: string) => Promise<BrowserTab>;
  isHttpReachable: (timeoutMs?: number) => Promise<boolean>;
  isReachable: (timeoutMs?: number) => Promise<boolean>;
  listTabs: () => Promise<BrowserTab[]>;
  openTab: (url: string) => Promise<BrowserTab>;
  focusTab: (targetId: string) => Promise<void>;
  closeTab: (targetId: string) => Promise<void>;
  stopRunningBrowser: () => Promise<{ stopped: boolean }>;
  /** The idle lifecycle's stop: every guard is re-checked here, against the live record. */
  stopRunningBrowserIfIdle: (options?: StopIdleBrowserOptions) => Promise<StopIdleBrowserResult>;
  resetProfile: () => Promise<{ moved: boolean; from: string; to?: string }>;
};

export type BrowserRouteContext = {
  state: () => BrowserServerState;
  forProfile: (profileName?: string) => ProfileContext;
  listProfiles: (signal?: AbortSignal) => Promise<ProfileStatus[]>;
  /** Side-effect free: the owned player-one-driver browsers currently running. */
  listNativeRuntimes: (nowMs?: number) => NativeBrowserRuntimeInfo[];
  // Legacy methods delegate to default profile for backward compatibility
  mapTabError: (err: unknown) => { status: number; message: string } | null;
} & BrowserProfileActions;

export type ProfileContext = {
  profile: ResolvedBrowserProfile;
} & BrowserProfileActions;

export type ProfileStatus = {
  name: string;
  transport: BrowserTransport;
  cdpPort: number | null;
  cdpUrl: string | null;
  color: string;
  driver: ResolvedBrowserProfile["driver"];
  running: boolean;
  /** Exact page-tab count, or null when the transport could not be inspected. */
  tabCount: number | null;
  isDefault: boolean;
  isRemote: boolean;
  missingFromConfig?: boolean;
  reconcileReason?: string | null;
};

export type ContextOptions = {
  getState: () => BrowserServerState | null;
  onEnsureAttachTarget?: (profile: ResolvedBrowserProfile) => Promise<void>;
  refreshConfigFromDisk?: boolean;
};
