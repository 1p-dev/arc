import fs from "node:fs";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { KeyedAsyncQueue } from "../plugin-sdk/keyed-async-queue.js";
import { getBrowserAgentActivity } from "./agent-activity.js";
import { browserStopKey, trackBrowserStop, waitForBrowserStop } from "./browser-stops.js";
import {
  CHROME_MCP_ATTACH_READY_POLL_MS,
  CHROME_MCP_ATTACH_READY_WINDOW_MS,
  PROFILE_ATTACH_RETRY_TIMEOUT_MS,
  PROFILE_POST_RESTART_WS_TIMEOUT_MS,
  PROFILE_TRACKED_HTTP_RECHECK_TIMEOUT_MS,
  resolveCdpReachabilityTimeouts,
} from "./cdp-timeouts.js";
import {
  closeChromeMcpSession,
  ensureChromeMcpAvailable,
  isChromeMcpSessionReady,
  listChromeMcpTabs,
} from "./chrome-mcp.js";
import {
  isChromeCdpReady,
  isChromeReachable,
  isOwnedChromeByCdp,
  launchPlayerOneChrome,
  readDurablePlayerOneChromeOwner,
  resolvePlayerOneUserDataDir,
  stopDurablePlayerOneChromeOwner,
  stopPlayerOneChrome,
  stopUntrackedPlayerOneChrome,
  type DurablePlayerOneChromeOwner,
} from "./chrome.js";
import type { ResolvedBrowserProfile } from "./config.js";
import {
  BrowserProfileNotFoundError,
  BrowserProfileUnavailableError,
  describeManagedUnhealthyBrowser,
} from "./errors.js";
import { getBrowserProfileCapabilities } from "./profile-capabilities.js";
import { isPwAiLoaded } from "./pw-ai-state.js";
import {
  CDP_READY_AFTER_LAUNCH_MAX_TIMEOUT_MS,
  CDP_READY_AFTER_LAUNCH_MIN_TIMEOUT_MS,
  CDP_READY_AFTER_LAUNCH_POLL_MS,
  CDP_READY_AFTER_LAUNCH_WINDOW_MS,
} from "./server-context.constants.js";
import type {
  BrowserServerState,
  ContextOptions,
  ProfileRuntimeState,
  StopIdleBrowserOptions,
  StopIdleBrowserResult,
} from "./server-context.types.js";
import { hasVisualBrowserBackend, stopVisualBrowserBackend } from "./visual-browser-registry.js";

const log = createSubsystemLogger("browser").child("availability");

/**
 * One ensure at a time per browser, across every caller in the process (#847).
 * A profile context is rebuilt for each request, so nothing narrower sees two
 * callers of the same profile: unserialised, both found no browser, both
 * launched one into the same user-data directory and port, and the second
 * handle replaced the first in the profile's runtime state.
 */
const ensureQueue = new KeyedAsyncQueue();

type AvailabilityDeps = {
  opts: ContextOptions;
  profile: ResolvedBrowserProfile;
  state: () => BrowserServerState;
  getProfileState: () => ProfileRuntimeState;
  setProfileRunning: (running: ProfileRuntimeState["running"]) => void;
};

type AvailabilityOps = {
  isHttpReachable: (timeoutMs?: number) => Promise<boolean>;
  isReachable: (timeoutMs?: number) => Promise<boolean>;
  ensureBrowserAvailable: () => Promise<void>;
  stopRunningBrowser: () => Promise<{ stopped: boolean }>;
  stopRunningBrowserIfIdle: (options?: StopIdleBrowserOptions) => Promise<StopIdleBrowserResult>;
};

export function createProfileAvailability({
  opts,
  profile,
  state,
  getProfileState,
  setProfileRunning,
}: AvailabilityDeps): AvailabilityOps {
  const capabilities = getBrowserProfileCapabilities(profile);
  const browserKey = browserStopKey(profile);
  const resolveTimeouts = (timeoutMs: number | undefined) =>
    resolveCdpReachabilityTimeouts({
      profileIsLoopback: profile.cdpIsLoopback,
      timeoutMs,
      remoteHttpTimeoutMs: state().resolved.remoteCdpTimeoutMs,
      remoteHandshakeTimeoutMs: state().resolved.remoteCdpHandshakeTimeoutMs,
    });

  const isHttpReachable = async (timeoutMs?: number) => {
    if (capabilities.usesChromeMcp) {
      return isChromeMcpSessionReady(profile.name, profile.userDataDir);
    }
    const { httpTimeoutMs } = resolveTimeouts(timeoutMs);
    return await isChromeReachable(profile.cdpUrl, httpTimeoutMs, state().resolved.ssrfPolicy);
  };

  const isReachable = async (timeoutMs?: number) => {
    if (capabilities.usesChromeMcp) {
      return isChromeMcpSessionReady(profile.name, profile.userDataDir);
    }
    // A CDP relay has one client slot and the agent's Playwright is in it, so
    // the websocket probe below would answer "gone" about a browser it is
    // driving right now (`profile-capabilities.ts`).
    if (capabilities.readinessIsHttpOnly) {
      return await isHttpReachable(timeoutMs);
    }
    const { httpTimeoutMs, wsTimeoutMs } = resolveTimeouts(timeoutMs);
    return await isChromeCdpReady(profile.cdpUrl, httpTimeoutMs, wsTimeoutMs, state().resolved.ssrfPolicy);
  };

  const stoppingByRunning = new WeakMap<NonNullable<ProfileRuntimeState["running"]>, Promise<void>>();
  const stopOwnedRunning = (running: NonNullable<ProfileRuntimeState["running"]>): Promise<void> => {
    const existing = stoppingByRunning.get(running);
    if (existing) {
      return existing;
    }
    const stopping = stopPlayerOneChrome(running).finally(() => {
      if (stoppingByRunning.get(running) === stopping) {
        stoppingByRunning.delete(running);
      }
    });
    stoppingByRunning.set(running, stopping);
    return stopping;
  };

  // The idle clock for this profile's browser (#621). Strictly increasing, so a
  // stop that compares its inventoried reading against the live one detects any
  // use in between, even two within the same millisecond.
  const markBrowserUsed = (nowMs = Date.now()) => {
    const profileState = getProfileState();
    profileState.lastUsedAtMs = Math.max(nowMs, (profileState.lastUsedAtMs ?? 0) + 1);
  };

  const visibleBrowserUnreachableError = () =>
    new BrowserProfileUnavailableError(
      `Visible browser for profile "${profile.name}" is not reachable. Stop and restart the visible browser session instead of launching a separate automation browser.`,
    );

  const isRunningProcessAlive = (running: NonNullable<ProfileRuntimeState["running"]>) =>
    running.proc.exitCode == null && running.proc.signalCode == null;

  const recordReplacedRunning = (previous: { pid: number }, reason: string) => {
    getProfileState().lastReplacedRunning = { atMs: Date.now(), pid: previous.pid, reason };
  };

  /**
   * Stops the Chromium this profile's own lock and command line prove is ours
   * when the runtime holds no live handle for it and its devtools have gone
   * silent. Refuses, naming the pid, when it will not die.
   */
  const stopSilentDurableOwner = async (params: {
    owner: DurablePlayerOneChromeOwner;
    userDataDir: string;
    reason: "cdp-ws-unreachable" | "cdp-http-unreachable";
  }): Promise<void> => {
    const { owner, userDataDir, reason } = params;
    const silent = reason === "cdp-ws-unreachable" ? "websocket" : "endpoint";
    const note =
      silent === "websocket"
        ? "cdp websocket silent and no handle held; stopping the browser we own and relaunching"
        : "devtools endpoint silent and no live handle held; stopping the browser we own before launching";
    log.warn(
      `evt=browser.unhealthy-owned profile="${profile.name}" pid=${owner.pid} ` +
        `cmdlineVerified=${owner.commandLineVerified} reason=${reason} note=${note}`,
    );
    if (
      !(await stopDurablePlayerOneChromeOwner({
        owner,
        cdpUrl: profile.cdpUrl,
        userDataDir,
        ssrfPolicy: state().resolved.ssrfPolicy,
      }))
    ) {
      throw new BrowserProfileUnavailableError(
        describeManagedUnhealthyBrowser({
          profileName: profile.name,
          cdpPort: profile.cdpPort,
          pid: owner.pid,
          silent,
        }),
      );
    }
    recordReplacedRunning({ pid: owner.pid }, reason);
  };

  const attachRunning = (running: NonNullable<ProfileRuntimeState["running"]>) => {
    setProfileRunning(running);
    running.proc.on("exit", () => {
      if (!opts.getState()) {
        return;
      }
      void stopOwnedRunning(running)
        .then(() => {
          if (opts.getState() && getProfileState().running === running) {
            setProfileRunning(null);
          }
        })
        .catch(() => {
          // Retain ownership so an explicit stop or relaunch can retry cleanup.
        });
    });
  };

  const closePlaywrightBrowserConnectionForProfile = async (cdpUrl?: string): Promise<void> => {
    try {
      const mod = await import("./pw-ai.js");
      await mod.closePlaywrightBrowserConnection(cdpUrl ? { cdpUrl } : undefined);
    } catch {
      // ignore
    }
  };

  const reconcileProfileRuntime = async (): Promise<void> => {
    const profileState = getProfileState();
    const reconcile = profileState.reconcile;
    if (!reconcile) {
      return;
    }
    profileState.lastTargetId = null;

    const previousProfile = reconcile.previousProfile;
    if (profileState.running) {
      const previousRunning = profileState.running;
      await stopOwnedRunning(previousRunning);
      if (getProfileState().running === previousRunning) {
        setProfileRunning(null);
      }
      // The browser this call relaunches was stopped on purpose; the route
      // layer tells the caller why, and a stale targetId is explained (#853).
      getProfileState().lastReplacedRunning = {
        atMs: Date.now(),
        pid: previousRunning.pid,
        reason: reconcile.reason,
        cause: "settings-changed",
      };
    }
    if (getBrowserProfileCapabilities(previousProfile).usesChromeMcp) {
      await closeChromeMcpSession(previousProfile.name).catch(() => false);
    }
    await closePlaywrightBrowserConnectionForProfile(previousProfile.cdpUrl);
    if (previousProfile.cdpUrl !== profile.cdpUrl) {
      await closePlaywrightBrowserConnectionForProfile(profile.cdpUrl);
    }
    const currentProfileState = getProfileState();
    if (currentProfileState.reconcile === reconcile) {
      currentProfileState.reconcile = null;
    }
  };

  const waitForCdpReadyAfterLaunch = async (): Promise<void> => {
    // launchPlayerOneChrome() can return before Chrome is fully ready to serve /json/version + CDP WS.
    // If a follow-up call races ahead, we can hit PortInUseError trying to launch again on the same port.
    const deadlineMs = Date.now() + CDP_READY_AFTER_LAUNCH_WINDOW_MS;
    while (Date.now() < deadlineMs) {
      const remainingMs = Math.max(0, deadlineMs - Date.now());
      // Keep each attempt short; loopback profiles derive a WS timeout from this value.
      const attemptTimeoutMs = Math.max(
        CDP_READY_AFTER_LAUNCH_MIN_TIMEOUT_MS,
        Math.min(CDP_READY_AFTER_LAUNCH_MAX_TIMEOUT_MS, remainingMs),
      );
      if (await isReachable(attemptTimeoutMs)) {
        return;
      }
      await new Promise((r) => setTimeout(r, CDP_READY_AFTER_LAUNCH_POLL_MS));
    }
    throw new Error(`Chrome CDP websocket for profile "${profile.name}" is not reachable after start.`);
  };

  const waitForChromeMcpReadyAfterAttach = async (): Promise<void> => {
    const deadlineMs = Date.now() + CHROME_MCP_ATTACH_READY_WINDOW_MS;
    let lastError: unknown;
    while (Date.now() < deadlineMs) {
      try {
        await listChromeMcpTabs(profile.name, profile.userDataDir);
        return;
      } catch (err) {
        lastError = err;
      }
      await new Promise((r) => setTimeout(r, CHROME_MCP_ATTACH_READY_POLL_MS));
    }
    const detail = lastError instanceof Error ? ` Last error: ${lastError.message}` : "";
    throw new BrowserProfileUnavailableError(
      `Chrome MCP existing-session attach for profile "${profile.name}" timed out waiting for tabs to become available.` +
        ` Approve the browser attach prompt, keep the browser open, and retry.${detail}`,
    );
  };

  const ensureBrowserAvailableNow = async (): Promise<void> => {
    await reconcileProfileRuntime();
    if (capabilities.usesChromeMcp) {
      if (profile.userDataDir && !fs.existsSync(profile.userDataDir)) {
        throw new BrowserProfileUnavailableError(
          `Browser user data directory not found for profile "${profile.name}": ${profile.userDataDir}`,
        );
      }
      await ensureChromeMcpAvailable(profile.name, profile.userDataDir);
      await waitForChromeMcpReadyAfterAttach();
      return;
    }
    // Every operation that needs the browser passes through here; status reads
    // (GET /, /profiles, the resource monitor) never do, which is what keeps a
    // browser that is merely being looked at from counting as in use.
    markBrowserUsed();
    const current = state();
    const remoteCdp = capabilities.isRemote;
    const attachOnly = profile.attachOnly;
    const profileState = getProfileState();
    let httpReachable = await isHttpReachable();
    // The handle can be cleared underneath us by the exit handler; hold it.
    const tracked = profileState.running;
    if (
      !httpReachable &&
      !attachOnly &&
      !remoteCdp &&
      profile.cdpIsLoopback &&
      tracked &&
      isRunningProcessAlive(tracked)
    ) {
      // A browser we hold a live handle for is busy, not gone, when one short
      // probe misses, and stopping it loses the page being edited in it (#625).
      // Bounded second look; a process
      // that has exited skips it and is replaced at once.
      httpReachable = await isHttpReachable(PROFILE_TRACKED_HTTP_RECHECK_TIMEOUT_MS);
      if (!httpReachable) {
        log.warn(
          `evt=browser.unreachable profile="${profile.name}" pid=${tracked.pid} ` +
            `recheckMs=${PROFILE_TRACKED_HTTP_RECHECK_TIMEOUT_MS} note=process alive, devtools endpoint silent; replacing`,
        );
      }
    }

    if (!httpReachable) {
      if ((attachOnly || remoteCdp) && opts.onEnsureAttachTarget) {
        await opts.onEnsureAttachTarget(profile);
        if (await isHttpReachable(PROFILE_ATTACH_RETRY_TIMEOUT_MS)) {
          return;
        }
      }
      // Browser control service can restart while a loopback Player One browser is still
      // alive. Give that pre-existing browser one longer probe window before falling
      // back to local executable resolution.
      if (!attachOnly && !remoteCdp && profile.cdpIsLoopback && !profileState.running) {
        if (
          (await isHttpReachable(PROFILE_ATTACH_RETRY_TIMEOUT_MS)) &&
          (await isReachable(PROFILE_ATTACH_RETRY_TIMEOUT_MS)) &&
          (hasVisualBrowserBackend(profile.name) ||
            (await isOwnedChromeByCdp({
              cdpUrl: profile.cdpUrl,
              cdpPort: profile.cdpPort,
              userDataDir: resolvePlayerOneUserDataDir(profile.name, profile.userDataDir),
              timeoutMs: PROFILE_ATTACH_RETRY_TIMEOUT_MS,
              ssrfPolicy: current.resolved.ssrfPolicy,
            })))
        ) {
          return;
        }
      }
      if (attachOnly || remoteCdp) {
        throw new BrowserProfileUnavailableError(
          remoteCdp
            ? `Remote CDP for profile "${profile.name}" is not reachable at ${profile.cdpUrl}.`
            : `Browser attachOnly is enabled and profile "${profile.name}" is not running.`,
        );
      }
      const previousRunning = profileState.running;
      if (previousRunning) {
        // The Chromium root can exit before descendants in its detached process group.
        // Retain and reap that ownership before launching a replacement browser.
        await stopOwnedRunning(previousRunning);
        if (getProfileState().running === previousRunning) {
          setProfileRunning(null);
        }
        recordReplacedRunning(previousRunning, "cdp-http-unreachable");
      }
      if (hasVisualBrowserBackend(profile.name)) {
        throw visibleBrowserUnreachableError();
      }
      // A live Chromium of ours can still hold this profile with no live handle
      // behind it: the handle went with a control-service restart, or it was a
      // launch that lost the profile to this one. Launching beside it only hands
      // the profile over, and every launch then failed with "Failed to start
      // Chrome CDP" for as long as it lived (#847). Before stopping it, the same
      // bounded second look a tracked browser gets (#625).
      const userDataDir = resolvePlayerOneUserDataDir(profile.name, profile.userDataDir);
      const durableOwner = readDurablePlayerOneChromeOwner({ cdpPort: profile.cdpPort, userDataDir });
      if (durableOwner) {
        if (
          (await isHttpReachable(PROFILE_TRACKED_HTTP_RECHECK_TIMEOUT_MS)) &&
          (await isReachable(PROFILE_ATTACH_RETRY_TIMEOUT_MS)) &&
          (await isOwnedChromeByCdp({
            cdpUrl: profile.cdpUrl,
            cdpPort: profile.cdpPort,
            userDataDir,
            timeoutMs: PROFILE_ATTACH_RETRY_TIMEOUT_MS,
            ssrfPolicy: current.resolved.ssrfPolicy,
          }))
        ) {
          return;
        }
        await stopSilentDurableOwner({ owner: durableOwner, userDataDir, reason: "cdp-http-unreachable" });
      }
      log.info(
        `evt=browser.launch profile="${profile.name}" reason=cdp-http-unreachable ` +
          `replacedRunning=${Boolean(previousRunning) || Boolean(durableOwner)}`,
      );
      const launched = await launchPlayerOneChrome(current.resolved, profile);
      attachRunning(launched);
      try {
        await waitForCdpReadyAfterLaunch();
      } catch (err) {
        await stopOwnedRunning(launched);
        if (getProfileState().running === launched) {
          setProfileRunning(null);
        }
        throw err;
      }
      return;
    }

    // A local managed profile may survive a runtime restart. Reattach only
    // when the live CDP browser proves it owns this profile's lock and path.
    if (await isReachable()) {
      if (attachOnly || remoteCdp || profileState.running || hasVisualBrowserBackend(profile.name)) {
        return;
      }
      if (
        await isOwnedChromeByCdp({
          cdpUrl: profile.cdpUrl,
          cdpPort: profile.cdpPort,
          userDataDir: resolvePlayerOneUserDataDir(profile.name, profile.userDataDir),
          ssrfPolicy: current.resolved.ssrfPolicy,
        })
      ) {
        return;
      }
      throw new BrowserProfileUnavailableError(
        `Port ${profile.cdpPort} is serving a browser for profile "${profile.name}", but it is not using Arc's managed profile directory. Stop the conflicting browser and retry.`,
      );
    }

    // HTTP responds but WebSocket fails. For attachOnly/remote profiles, never perform
    // local ownership/restart handling; just run attach retries and surface attach errors.
    if (attachOnly || remoteCdp) {
      if (opts.onEnsureAttachTarget) {
        await opts.onEnsureAttachTarget(profile);
        if (await isReachable(PROFILE_ATTACH_RETRY_TIMEOUT_MS)) {
          return;
        }
      }
      throw new BrowserProfileUnavailableError(
        remoteCdp
          ? `Remote CDP websocket for profile "${profile.name}" is not reachable.`
          : `The browser for profile "${profile.name}" could not be reached this time, so the action did not run. Try the same call again in a few seconds; stop the profile only if it keeps failing.`,
      );
    }

    // HTTP responds but the websocket does not. Whether the browser on this port
    // is ours is a question of evidence, not of whether we still hold a handle:
    // the handle is gone after a control-service restart, and the CDP ownership
    // proof cannot run without the very websocket that just failed. The profile's
    // ProcessSingleton lock and the owner's command line answer it without a
    // socket, and until they were consulted here the runtime told operators to
    // reset the profile of a browser it had launched itself (#737).
    const previousRunning = profileState.running;
    // The same second look the HTTP probe gets (#625): one short websocket miss
    // on a browser we hold a live handle for is a busy browser or a stalled
    // gateway, not a dead one. A process that has exited skips the look and is
    // replaced at once; one still silent after it is replaced.
    if (previousRunning && profile.cdpIsLoopback && isRunningProcessAlive(previousRunning)) {
      if (await isReachable(PROFILE_TRACKED_HTTP_RECHECK_TIMEOUT_MS)) {
        return;
      }
      log.warn(
        `evt=browser.unreachable profile="${profile.name}" pid=${previousRunning.pid} ` +
          `recheckMs=${PROFILE_TRACKED_HTTP_RECHECK_TIMEOUT_MS} note=process alive, devtools websocket silent; replacing`,
      );
    }
    if (previousRunning) {
      await stopOwnedRunning(previousRunning);
      if (getProfileState().running === previousRunning) {
        setProfileRunning(null);
      }
      recordReplacedRunning(previousRunning, "cdp-ws-unreachable");
    } else {
      const userDataDir = resolvePlayerOneUserDataDir(profile.name, profile.userDataDir);
      const durableOwner = readDurablePlayerOneChromeOwner({ cdpPort: profile.cdpPort, userDataDir });
      if (!durableOwner) {
        throw new BrowserProfileUnavailableError(
          `Port ${profile.cdpPort} is in use for profile "${profile.name}" but not by Arc. ` +
            `Run action=reset-profile profile=${profile.name} to kill the process.`,
        );
      }
      if (hasVisualBrowserBackend(profile.name)) {
        throw visibleBrowserUnreachableError();
      }
      await stopSilentDurableOwner({ owner: durableOwner, userDataDir, reason: "cdp-ws-unreachable" });
    }

    if (hasVisualBrowserBackend(profile.name)) {
      throw visibleBrowserUnreachableError();
    }

    log.info(`evt=browser.launch profile="${profile.name}" reason=cdp-ws-unreachable replacedRunning=true`);
    const relaunched = await launchPlayerOneChrome(current.resolved, profile);
    attachRunning(relaunched);

    if (!(await isReachable(PROFILE_POST_RESTART_WS_TIMEOUT_MS))) {
      throw new Error(`Chrome CDP websocket for profile "${profile.name}" is not reachable after restart.`);
    }
  };

  const startsItsOwnBrowser = capabilities.mode === "local-managed" && !profile.attachOnly;
  const ensureUnlessStoppingOrRemoved = async (): Promise<void> => {
    await waitForBrowserStop(browserKey);
    // Asked every time: a call queued behind another starts after the delete's
    // stop has ended, and would launch a browser for a profile that is gone.
    if (startsItsOwnBrowser && !(profile.name in state().resolved.profiles)) {
      throw new BrowserProfileNotFoundError(`Profile "${profile.name}" was removed, so its browser was not started.`);
    }
    await ensureBrowserAvailableNow();
  };

  const ensureBrowserAvailable = (): Promise<void> => ensureQueue.enqueue(browserKey, ensureUnlessStoppingOrRemoved);

  const stopRunningBrowserNow = async (): Promise<{ stopped: boolean }> => {
    await reconcileProfileRuntime();
    if (await stopVisualBrowserBackend(profile.name)) {
      const profileState = getProfileState();
      if (profileState.running) {
        const previousRunning = profileState.running;
        await stopOwnedRunning(previousRunning);
        if (getProfileState().running === previousRunning) {
          setProfileRunning(null);
        }
      }
      await closePlaywrightBrowserConnectionForProfile(profile.cdpUrl);
      return { stopped: true };
    }
    if (capabilities.usesChromeMcp) {
      const stopped = await closeChromeMcpSession(profile.name);
      return { stopped };
    }
    const profileState = getProfileState();
    if (!profileState.running) {
      return { stopped: await stopUntrackedPlayerOneChrome(state().resolved, profile) };
    }
    const previousRunning = profileState.running;
    await stopOwnedRunning(previousRunning);
    if (getProfileState().running === previousRunning) {
      setProfileRunning(null);
    }
    return { stopped: true };
  };

  const stopRunningBrowser = (): Promise<{ stopped: boolean }> => trackBrowserStop(browserKey, stopRunningBrowserNow);

  const stopRunningBrowserIfIdleNow = async (options: StopIdleBrowserOptions): Promise<StopIdleBrowserResult> => {
    if (capabilities.usesChromeMcp) {
      return { stopped: false, skippedReason: "not-running" };
    }
    const profileState = getProfileState();
    const running = profileState.running;
    if (!running) {
      return { stopped: false, skippedReason: "not-running" };
    }
    if (
      (options.expectedPid !== undefined && options.expectedPid !== running.pid) ||
      (options.expectedLastUsedAtMs !== undefined && options.expectedLastUsedAtMs !== profileState.lastUsedAtMs)
    ) {
      return { stopped: false, skippedReason: "activity-changed" };
    }
    if (hasVisualBrowserBackend(profile.name)) {
      return { stopped: false, skippedReason: "visual-browser" };
    }
    if (options.requireInactive !== false && getBrowserAgentActivity(profile.name).activeCalls > 0) {
      return { stopped: false, skippedReason: "active" };
    }
    const idleMs = Math.max(0, Date.now() - (profileState.lastUsedAtMs ?? running.startedAt));
    log.info(
      `evt=browser.idle-stop profile="${profile.name}" pid=${running.pid} idleMs=${idleMs} ` +
        `reason=${options.reason ?? "idle"}`,
    );
    await stopOwnedRunning(running);
    if (getProfileState().running === running) {
      setProfileRunning(null);
    }
    if (isPwAiLoaded()) {
      await closePlaywrightBrowserConnectionForProfile(profile.cdpUrl);
    }
    return { stopped: true };
  };

  const stopRunningBrowserIfIdle = (options: StopIdleBrowserOptions = {}): Promise<StopIdleBrowserResult> =>
    trackBrowserStop(browserKey, () => stopRunningBrowserIfIdleNow(options));

  return {
    isHttpReachable,
    isReachable,
    ensureBrowserAvailable,
    stopRunningBrowser,
    stopRunningBrowserIfIdle,
  };
}
