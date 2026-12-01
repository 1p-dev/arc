import { SsrFBlockedError } from "../infra/net/ssrf.js";
import { getBrowserAgentActivity } from "./agent-activity.js";
import { isChromeMcpSessionReady } from "./chrome-mcp.js";
import { isChromeReachable, resolvePlayerOneUserDataDir } from "./chrome.js";
import type { ResolvedBrowserProfile } from "./config.js";
import { resolveProfile } from "./config.js";
import { BrowserProfileNotFoundError, toBrowserErrorResponse } from "./errors.js";
import { InvalidBrowserNavigationUrlError } from "./navigation-guard.js";
import { getBrowserProfileCapabilities } from "./profile-capabilities.js";
import { isCdpRelayProfileName } from "./relay-profiles.js";
import { refreshResolvedBrowserConfigFromDisk, resolveBrowserProfileWithHotReload } from "./resolved-config-refresh.js";
import { createProfileAvailability } from "./server-context.availability.js";
import { createProfileResetOps } from "./server-context.reset.js";
import { createProfileSelectionOps } from "./server-context.selection.js";
import { createProfileTabOps } from "./server-context.tab-ops.js";
import type {
  BrowserServerState,
  BrowserRouteContext,
  ContextOptions,
  NativeBrowserRuntimeInfo,
  ProfileContext,
  ProfileRuntimeState,
  ProfileStatus,
} from "./server-context.types.js";
import { hasVisualBrowserBackend } from "./visual-browser-registry.js";

export type {
  BrowserRouteContext,
  BrowserServerState,
  BrowserTab,
  NativeBrowserRuntimeInfo,
  ProfileContext,
  ProfileRuntimeState,
  ProfileStatus,
  StopIdleBrowserOptions,
  StopIdleBrowserResult,
} from "./server-context.types.js";

export function listKnownProfileNames(state: BrowserServerState): string[] {
  const names = new Set(Object.keys(state.resolved.profiles));
  for (const name of state.profiles.keys()) {
    names.add(name);
  }
  return [...names];
}

/**
 * Create a profile-scoped context for browser operations.
 */
function createProfileContext(opts: ContextOptions, profile: ResolvedBrowserProfile): ProfileContext {
  const state = () => {
    const current = opts.getState();
    if (!current) {
      throw new Error("Browser server not started");
    }
    return current;
  };

  const getProfileState = (): ProfileRuntimeState => {
    const current = state();
    let profileState = current.profiles.get(profile.name);
    if (!profileState) {
      profileState = { profile, running: null, lastTargetId: null, reconcile: null };
      current.profiles.set(profile.name, profileState);
    }
    return profileState;
  };

  const setProfileRunning = (running: ProfileRuntimeState["running"]) => {
    const profileState = getProfileState();
    profileState.running = running;
  };

  const { listTabs, listTargets, openTab } = createProfileTabOps({
    profile,
    state,
    getProfileState,
  });

  const { ensureBrowserAvailable, isHttpReachable, isReachable, stopRunningBrowser, stopRunningBrowserIfIdle } =
    createProfileAvailability({
      opts,
      profile,
      state,
      getProfileState,
      setProfileRunning,
    });

  const { ensureTabAvailable, focusTab, closeTab } = createProfileSelectionOps({
    profile,
    getProfileState,
    ensureBrowserAvailable,
    listTabs,
    listTargets,
    openTab,
  });

  const { resetProfile } = createProfileResetOps({
    profile,
    getProfileState,
    stopRunningBrowser,
    isHttpReachable,
    resolvePlayerOneUserDataDir,
  });

  return {
    profile,
    ensureBrowserAvailable,
    ensureTabAvailable,
    isHttpReachable,
    isReachable,
    listTabs,
    openTab,
    focusTab,
    closeTab,
    stopRunningBrowser,
    stopRunningBrowserIfIdle,
    resetProfile,
  };
}

async function inspectProfileStatus(params: {
  opts: ContextOptions;
  current: BrowserServerState;
  name: string;
  probeStopped: boolean;
  signal?: AbortSignal;
}): Promise<ProfileStatus | null> {
  const { opts, current, name, probeStopped, signal } = params;
  signal?.throwIfAborted();
  // A person's own browser behind a CDP relay is an attachment, not a
  // profile anybody manages: it cannot be linked, defaulted or deleted, it
  // exists only while their browser is attached, and its URL carries the
  // token that keeps other processes off that endpoint. `browser status`
  // on the node answers what an agent needs to know about it instead.
  if (isCdpRelayProfileName(name)) {
    return null;
  }
  const profileState = current.profiles.get(name);
  const profile = resolveProfile(current.resolved, name) ?? profileState?.profile;
  if (!profile) {
    return null;
  }
  const capabilities = getBrowserProfileCapabilities(profile);

  let tabCount: number | null = null;
  let running = false;

  if (capabilities.usesChromeMcp) {
    // Profile enumeration must remain side-effect free. Attaching here can
    // cold-start npx and consume the caller's whole request budget.
    running = isChromeMcpSessionReady(profile.name, profile.userDataDir);
  } else if (profileState?.running) {
    running = true;
    try {
      const profileCtx = createProfileContext(opts, profile);
      const tabs = await profileCtx.listTabs();
      tabCount = tabs.filter((t) => t.type === "page").length;
    } catch {
      // Browser might not be responsive
    }
  } else if (probeStopped) {
    // Check if something is listening on the port
    try {
      const reachable = await isChromeReachable(profile.cdpUrl, 200, current.resolved.ssrfPolicy);
      if (reachable) {
        running = true;
        try {
          const profileCtx = createProfileContext(opts, profile);
          const tabs = await profileCtx.listTabs();
          tabCount = tabs.filter((t) => t.type === "page").length;
        } catch {
          // Reachability proves the browser is running, but not its tab count.
        }
      }
    } catch {
      // Not reachable
    }
  }

  return {
    name,
    transport: capabilities.usesChromeMcp ? "chrome-mcp" : "cdp",
    cdpPort: capabilities.usesChromeMcp ? null : profile.cdpPort,
    cdpUrl: capabilities.usesChromeMcp ? null : profile.cdpUrl,
    color: profile.color,
    driver: profile.driver,
    running,
    tabCount,
    isDefault: name === current.resolved.defaultProfile,
    isRemote: !profile.cdpIsLoopback,
    missingFromConfig: !(name in current.resolved.profiles) || undefined,
    reconcileReason: profileState?.reconcile?.reason ?? null,
  };
}

/**
 * Enumerate browser profile statuses. Probes run concurrently across profiles
 * while preserving profile order. When `probeStopped` is false (used by
 * resource diagnostics polls), stopped profiles are not probed with a 200 ms
 * port timeout.
 */
export async function listBrowserProfileStatuses(
  opts: ContextOptions,
  options: { signal?: AbortSignal; probeStopped?: boolean } = {},
): Promise<ProfileStatus[]> {
  const { signal, probeStopped = true } = options;
  signal?.throwIfAborted();
  const current = opts.getState();
  if (!current) {
    throw new Error("Browser server not started");
  }
  refreshResolvedBrowserConfigFromDisk({
    current,
    refreshConfigFromDisk: opts.refreshConfigFromDisk === true,
    mode: "cached",
  });

  const names = listKnownProfileNames(current);
  const inspected = await Promise.all(
    names.map((name) => inspectProfileStatus({ opts, current, name, probeStopped, signal })),
  );
  signal?.throwIfAborted();
  return inspected.filter((entry): entry is ProfileStatus => entry !== null);
}

export function createBrowserRouteContext(opts: ContextOptions): BrowserRouteContext {
  const refreshConfigFromDisk = opts.refreshConfigFromDisk === true;

  const state = () => {
    const current = opts.getState();
    if (!current) {
      throw new Error("Browser server not started");
    }
    return current;
  };

  const forProfile = (profileName?: string): ProfileContext => {
    const current = state();
    const name = profileName ?? current.resolved.defaultProfile;
    const profile = resolveBrowserProfileWithHotReload({
      current,
      refreshConfigFromDisk,
      name,
    });

    if (!profile) {
      const available = Object.keys(current.resolved.profiles).join(", ");
      throw new BrowserProfileNotFoundError(
        `Profile "${name}" not found. Available profiles: ${available || "(none)"}`,
      );
    }
    return createProfileContext(opts, profile);
  };

  const listProfiles = async (signal?: AbortSignal): Promise<ProfileStatus[]> =>
    await listBrowserProfileStatuses(opts, { signal, probeStopped: true });

  const listNativeRuntimes = (nowMs = Date.now()): NativeBrowserRuntimeInfo[] => {
    const current = state();
    const runtimes: NativeBrowserRuntimeInfo[] = [];
    for (const [name, runtime] of current.profiles) {
      const running = runtime.running;
      if (!running || runtime.profile.driver !== "player-one" || !runtime.profile.cdpIsLoopback) {
        continue;
      }
      const lastUsedAtMs = runtime.lastUsedAtMs ?? running.startedAt;
      const activity = getBrowserAgentActivity(name);
      runtimes.push({
        profile: name,
        userDataDir: running.userDataDir,
        pid: running.pid,
        startedAtMs: running.startedAt,
        lastUsedAtMs,
        ageMs: Math.max(0, nowMs - running.startedAt),
        idleMs: Math.max(0, nowMs - lastUsedAtMs),
        activeCalls: activity.activeCalls,
        connectionCount: activity.connectionCount,
        visualBackend: hasVisualBrowserBackend(name),
      });
    }
    return runtimes;
  };

  // Create default profile context for backward compatibility
  const getDefaultContext = () => forProfile();

  const mapTabError = (err: unknown) => {
    const browserMapped = toBrowserErrorResponse(err);
    if (browserMapped) {
      return browserMapped;
    }
    if (err instanceof SsrFBlockedError) {
      return { status: 400, message: err.message };
    }
    if (err instanceof InvalidBrowserNavigationUrlError) {
      return { status: 400, message: err.message };
    }
    return null;
  };

  return {
    state,
    forProfile,
    listProfiles,
    listNativeRuntimes,
    // Legacy methods delegate to default profile
    ensureBrowserAvailable: () => getDefaultContext().ensureBrowserAvailable(),
    ensureTabAvailable: (targetId) => getDefaultContext().ensureTabAvailable(targetId),
    isHttpReachable: (timeoutMs) => getDefaultContext().isHttpReachable(timeoutMs),
    isReachable: (timeoutMs) => getDefaultContext().isReachable(timeoutMs),
    listTabs: () => getDefaultContext().listTabs(),
    openTab: (url) => getDefaultContext().openTab(url),
    focusTab: (targetId) => getDefaultContext().focusTab(targetId),
    closeTab: (targetId) => getDefaultContext().closeTab(targetId),
    stopRunningBrowser: () => getDefaultContext().stopRunningBrowser(),
    stopRunningBrowserIfIdle: (options) => getDefaultContext().stopRunningBrowserIfIdle(options),
    resetProfile: () => getDefaultContext().resetProfile(),
    mapTabError,
  };
}
