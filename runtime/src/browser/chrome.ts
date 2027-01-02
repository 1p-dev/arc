import { type ChildProcess, type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolvePlayerOneBrowserProfilesRoot } from "../canon/paths.js";
import type { SsrFPolicy } from "../infra/net/ssrf.js";
import { ensurePortAvailable } from "../infra/ports.js";
import { withTimeout } from "../infra/timeout.js";
import { rawDataToString } from "../infra/ws.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  CHROME_BOOTSTRAP_EXIT_TIMEOUT_MS,
  CHROME_BOOTSTRAP_PREFS_TIMEOUT_MS,
  CHROME_EXIT_LOG_STDERR_GRACE_MS,
  CHROME_LAUNCH_READY_POLL_MS,
  CHROME_LAUNCH_READY_WINDOW_MS,
  CHROME_REACHABILITY_TIMEOUT_MS,
  CHROME_STDERR_HINT_MAX_CHARS,
  CHROME_STOP_PROBE_TIMEOUT_MS,
  CHROME_STOP_TIMEOUT_MS,
  CHROME_WS_READY_TIMEOUT_MS,
} from "./cdp-timeouts.js";
import {
  appendCdpPath,
  assertCdpEndpointAllowed,
  type CdpSendFn,
  fetchCdpChecked,
  isWebSocketUrl,
  openCdpWebSocket,
  withCdpSocket,
} from "./cdp.helpers.js";
import { normalizeCdpWsUrl } from "./cdp.js";
import {
  buildBrowserSystemdScopeLaunch,
  isBrowserScopeLaunchFailure,
  probeBrowserSystemdScopeAvailability,
  readProcessBrowserScopeUnit,
  resolveDefaultBrowserScopePolicy,
  stopBrowserSystemdScope,
  verifyProcessInBrowserScope,
} from "./chrome-scope.js";
import { type BrowserExecutable, resolveBrowserExecutableForPlatform } from "./chrome.executables.js";
import {
  hasLiveChromiumProcessGroupMember,
  isChromiumProcessAlive,
  purgeStaleChromiumProcessSingleton,
  readLiveChromiumProcessSingletonOwner,
  removeOwnedChromiumProcessSingleton,
} from "./chrome.process-singleton.js";
import { decoratePlayerOneProfile, ensureProfileCleanExit, isProfileDecorated } from "./chrome.profile-decoration.js";
import { isManagedBrowserStopRequested, markManagedBrowserStopRequested } from "./chrome.stop-state.js";
import type { ResolvedBrowserConfig, ResolvedBrowserProfile } from "./config.js";
import {
  DEFAULT_BROWSER_WINDOW_HEIGHT,
  DEFAULT_BROWSER_WINDOW_WIDTH,
  DEFAULT_PLAYER_ONE_BROWSER_COLOR,
  DEFAULT_PLAYER_ONE_BROWSER_PROFILE_NAME,
} from "./constants.js";

const log = createSubsystemLogger("browser").child("chrome");

export type { BrowserExecutable } from "./chrome.executables.js";
export {
  findChromeExecutableLinux,
  findChromeExecutableMac,
  findChromeExecutableWindows,
  resolveBrowserExecutableForPlatform,
} from "./chrome.executables.js";
export { decoratePlayerOneProfile, ensureProfileCleanExit, isProfileDecorated } from "./chrome.profile-decoration.js";

function exists(filePath: string) {
  try {
    return fs.existsSync(filePath);
  } catch {
    return false;
  }
}

export type RunningChrome = {
  pid: number;
  exe: BrowserExecutable;
  userDataDir: string;
  cdpPort: number;
  startedAt: number;
  proc: ChildProcess;
  /** Transient systemd user scope isolating this browser on Linux, when active. */
  scopeUnit?: string;
};

export type ManagedBrowserProcessDiagnostics = {
  readStderrTail: () => string;
};

export function formatManagedBrowserExitLine(params: {
  profileName: string;
  pid: number;
  code: number | null;
  signal: NodeJS.Signals | null;
  uptimeMs: number;
  expected: boolean;
  stderrTail: string;
}): string {
  const line =
    `evt=browser.exit profile="${params.profileName}" pid=${params.pid} ` +
    `expected=${params.expected} code=${params.code ?? "none"} ` +
    `signal=${params.signal ?? "none"} uptimeMs=${Math.max(0, Math.round(params.uptimeMs))}`;
  // The stderr tail explains a death nobody asked for; a stop we requested
  // needs no explanation and its output is noise.
  if (params.expected || !params.stderrTail) {
    return line;
  }
  return `${line}\nChrome stderr (tail):\n${params.stderrTail.slice(-CHROME_STDERR_HINT_MAX_CHARS)}`;
}

/**
 * Records why a managed browser process ended. Without this the runtime log has
 * launches and no deaths, so a browser that dies seconds after a healthy start
 * is indistinguishable from one that stopped answering (old tracker #373).
 *
 * Retains a bounded stderr tail for the process lifetime: the stream stays in
 * flowing mode so the pipe cannot fill, and only the last chunk of output is
 * held.
 */
export function attachManagedBrowserProcessDiagnostics(params: {
  proc: ChildProcess;
  profileName: string;
  userDataDir: string;
  startedAt: number;
}): ManagedBrowserProcessDiagnostics {
  const { proc, profileName, userDataDir, startedAt } = params;
  let stderrTail = "";
  proc.stderr?.on("data", (chunk: Buffer) => {
    stderrTail += chunk.toString("utf8");
    if (stderrTail.length > CHROME_STDERR_HINT_MAX_CHARS) {
      stderrTail = stderrTail.slice(-CHROME_STDERR_HINT_MAX_CHARS);
    }
  });

  const pid = typeof proc.pid === "number" ? proc.pid : -1;
  let logged = false;
  const logExit = (code: number | null, signal: NodeJS.Signals | null, expected: boolean) => {
    if (logged) {
      return;
    }
    logged = true;
    const line = formatManagedBrowserExitLine({
      profileName,
      pid,
      code,
      signal,
      uptimeMs: Date.now() - startedAt,
      expected,
      stderrTail: stderrTail.trim(),
    });
    if (expected) {
      log.info(line);
    } else {
      log.warn(line);
    }
  };

  proc.once("exit", (code, signal) => {
    // Whether we asked for this exit is decided now, at the moment of death.
    // The owner's exit handler cleans up the dead browser with stopPlayerOneChrome(),
    // which marks it stop-requested before the deferred line below is written,
    // so a death nobody asked for was logged as an expected stop without its
    // stderr (#847).
    const expected = isManagedBrowserStopRequested(proc);
    if (pid > 0) {
      try {
        removeOwnedChromiumProcessSingleton(userDataDir, { pid });
      } catch (error) {
        log.warn(`failed to clean Chromium ProcessSingleton files for profile "${profileName}": ${String(error)}`);
      }
    }
    // Chromium writes its dying words just before exit, and that output can
    // still be in flight. Wait briefly for the stream to close so the tail
    // carries them, but never let a child holding the pipe delay the line.
    const graceTimer = setTimeout(() => logExit(code, signal, expected), CHROME_EXIT_LOG_STDERR_GRACE_MS);
    graceTimer.unref?.();
    proc.once("close", () => {
      clearTimeout(graceTimer);
      logExit(code, signal, expected);
    });
  });

  return {
    readStderrTail: () => stderrTail.trim(),
  };
}

function resolveBrowserExecutable(resolved: ResolvedBrowserConfig): BrowserExecutable | null {
  return resolveBrowserExecutableForPlatform(resolved, process.platform);
}

export function resolvePlayerOneUserDataDir(
  profileName = DEFAULT_PLAYER_ONE_BROWSER_PROFILE_NAME,
  configuredUserDataDir?: string,
) {
  // The state-dir root, resolved at call time; one of the managed browser
  // roots, so the sweeper and the orphan reaper prove this browser ours.
  return configuredUserDataDir || path.join(resolvePlayerOneBrowserProfilesRoot(), profileName, "user-data");
}

function cdpUrlForPort(cdpPort: number) {
  return `http://127.0.0.1:${cdpPort}`;
}

export function buildPlayerOneChromeLaunchArgs(params: {
  resolved: ResolvedBrowserConfig;
  profile: ResolvedBrowserProfile;
  userDataDir: string;
}): string[] {
  const { resolved, profile, userDataDir } = params;
  const args: string[] = [
    `--remote-debugging-port=${profile.cdpPort}`,
    `--user-data-dir=${userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-infobars",
    "--disable-sync",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-features=Translate,MediaRouter",
    "--disable-session-crashed-bubble",
    "--hide-crash-restore-bubble",
    "--password-store=basic",
    // Open maximised, and give headless (which has no window manager to
    // maximise against) a full-HD window so pages get a desktop viewport
    // instead of Chromium's 800x600 default. `extraArgs` is appended after
    // these, and Chromium takes the last value of a repeated switch, so a
    // caller's own --window-size still wins.
    "--start-maximized",
    "--window-position=0,0",
    `--window-size=${DEFAULT_BROWSER_WINDOW_WIDTH},${DEFAULT_BROWSER_WINDOW_HEIGHT}`,
  ];

  if (resolved.headless) {
    args.push("--headless=new");
    args.push("--disable-gpu");
  }
  if (resolved.noSandbox) {
    args.push("--no-sandbox");
    args.push("--disable-setuid-sandbox");
  }
  if (process.platform === "linux") {
    args.push("--disable-dev-shm-usage");
  }
  if (resolved.extraArgs.length > 0) {
    args.push(...resolved.extraArgs);
  }

  return args;
}

async function canOpenWebSocket(url: string, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const ws = openCdpWebSocket(url, { handshakeTimeoutMs: timeoutMs });
    ws.once("open", () => {
      try {
        ws.close();
      } catch {
        // ignore
      }
      resolve(true);
    });
    ws.once("error", () => resolve(false));
  });
}

export async function isChromeReachable(
  cdpUrl: string,
  timeoutMs = CHROME_REACHABILITY_TIMEOUT_MS,
  ssrfPolicy?: SsrFPolicy,
): Promise<boolean> {
  try {
    await assertCdpEndpointAllowed(cdpUrl, ssrfPolicy);
    if (isWebSocketUrl(cdpUrl)) {
      // Direct WebSocket endpoint — probe via WS handshake.
      return await canOpenWebSocket(cdpUrl, timeoutMs);
    }
    const version = await fetchChromeVersion(cdpUrl, timeoutMs, ssrfPolicy);
    return Boolean(version);
  } catch {
    return false;
  }
}

type ChromeVersion = {
  webSocketDebuggerUrl?: string;
  Browser?: string;
  "User-Agent"?: string;
};

async function fetchChromeVersion(
  cdpUrl: string,
  timeoutMs = CHROME_REACHABILITY_TIMEOUT_MS,
  ssrfPolicy?: SsrFPolicy,
): Promise<ChromeVersion | null> {
  const ctrl = new AbortController();
  const t = setTimeout(ctrl.abort.bind(ctrl), timeoutMs);
  try {
    await assertCdpEndpointAllowed(cdpUrl, ssrfPolicy);
    const versionUrl = appendCdpPath(cdpUrl, "/json/version");
    const res = await fetchCdpChecked(versionUrl, timeoutMs, { signal: ctrl.signal });
    const data = (await res.json()) as ChromeVersion;
    if (!data || typeof data !== "object") {
      return null;
    }
    return data;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

export async function getChromeWebSocketUrl(
  cdpUrl: string,
  timeoutMs = CHROME_REACHABILITY_TIMEOUT_MS,
  ssrfPolicy?: SsrFPolicy,
): Promise<string | null> {
  await assertCdpEndpointAllowed(cdpUrl, ssrfPolicy);
  if (isWebSocketUrl(cdpUrl)) {
    // Direct WebSocket endpoint — the cdpUrl is already the WebSocket URL.
    return cdpUrl;
  }
  const version = await fetchChromeVersion(cdpUrl, timeoutMs, ssrfPolicy);
  const wsUrl = (version?.webSocketDebuggerUrl ?? "").trim();
  if (!wsUrl) {
    return null;
  }
  return normalizeCdpWsUrl(wsUrl, cdpUrl);
}

async function canRunCdpHealthCommand(wsUrl: string, timeoutMs = CHROME_WS_READY_TIMEOUT_MS): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const ws = openCdpWebSocket(wsUrl, {
      handshakeTimeoutMs: timeoutMs,
    });
    let settled = false;
    const onMessage = (raw: Parameters<typeof rawDataToString>[0]) => {
      if (settled) {
        return;
      }
      let parsed: { id?: unknown; result?: unknown } | null = null;
      try {
        parsed = JSON.parse(rawDataToString(raw)) as { id?: unknown; result?: unknown };
      } catch {
        return;
      }
      if (parsed?.id !== 1) {
        return;
      }
      finish(Boolean(parsed.result && typeof parsed.result === "object"));
    };

    const finish = (value: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      ws.off("message", onMessage);
      try {
        ws.close();
      } catch {
        // ignore
      }
      resolve(value);
    };
    const timer = setTimeout(
      () => {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
        finish(false);
      },
      Math.max(50, timeoutMs + 25),
    );

    ws.once("open", () => {
      try {
        ws.send(
          JSON.stringify({
            id: 1,
            method: "Browser.getVersion",
          }),
        );
      } catch {
        finish(false);
      }
    });

    ws.on("message", onMessage);

    ws.once("error", () => {
      finish(false);
    });
    ws.once("close", () => {
      finish(false);
    });
  });
}

export async function isChromeCdpReady(
  cdpUrl: string,
  timeoutMs = CHROME_REACHABILITY_TIMEOUT_MS,
  handshakeTimeoutMs = CHROME_WS_READY_TIMEOUT_MS,
  ssrfPolicy?: SsrFPolicy,
): Promise<boolean> {
  const wsUrl = await getChromeWebSocketUrl(cdpUrl, timeoutMs, ssrfPolicy).catch(() => null);
  if (!wsUrl) {
    return false;
  }
  return await canRunCdpHealthCommand(wsUrl, handshakeTimeoutMs);
}

/**
 * Why a launched Chromium never answered on its DevTools port, in the terms
 * that separate the causes (#847): it died during startup, it handed the
 * profile to another live Chromium holding the ProcessSingleton lock, or it
 * kept running with a silent endpoint. The bare "failed to start" said none of
 * these, so a failed launch could not be told from a slow one.
 */
function describeChromeStartupFailure(params: {
  proc: ChildProcess;
  userDataDir: string;
  readyStartedAt: number;
}): string {
  const { proc } = params;
  const pid = typeof proc.pid === "number" ? proc.pid : -1;
  const named = pid > 0 ? `Chromium (pid ${pid})` : "Chromium";
  const waitedMs = Math.max(0, Math.round(Date.now() - params.readyStartedAt));
  const outcome =
    proc.exitCode != null || proc.signalCode != null
      ? `${named} exited during startup (code ${proc.exitCode ?? "none"}, signal ${proc.signalCode ?? "none"}).`
      : `${named} was still running after ${waitedMs}ms, but its DevTools endpoint never answered.`;
  let lockOwner: { pid: number } | null = null;
  try {
    lockOwner = readLiveChromiumProcessSingletonOwner(params.userDataDir);
  } catch {
    // An unreadable lock is no evidence either way.
  }
  if (!lockOwner || lockOwner.pid === pid) {
    return outcome;
  }
  return `${outcome} Another live process (pid ${lockOwner.pid}) holds this profile's ProcessSingleton lock, so the new browser could not take the profile.`;
}

export async function launchPlayerOneChrome(
  resolved: ResolvedBrowserConfig,
  profile: ResolvedBrowserProfile,
  opts?: { env?: NodeJS.ProcessEnv; initialUrl?: string },
): Promise<RunningChrome> {
  if (!profile.cdpIsLoopback) {
    throw new Error(`Profile "${profile.name}" is remote; cannot launch local Chrome.`);
  }
  await ensurePortAvailable(profile.cdpPort);

  const exe = resolveBrowserExecutable(resolved);
  if (!exe) {
    throw new Error("No supported browser found (Chrome/Brave/Edge/Chromium on macOS, Linux, or Windows).");
  }

  const userDataDir = resolvePlayerOneUserDataDir(profile.name, profile.userDataDir);
  fs.mkdirSync(userDataDir, { recursive: true });
  const staleSingleton = purgeStaleChromiumProcessSingleton(userDataDir);
  if (staleSingleton.purged) {
    log.warn(
      `removed stale Chromium ProcessSingleton files for profile "${profile.name}" ` +
        `(lock ${staleSingleton.lockTarget}; reason ${staleSingleton.reason})`,
    );
  }

  const needsDecorate = !isProfileDecorated(
    userDataDir,
    profile.name,
    (profile.color ?? DEFAULT_PLAYER_ONE_BROWSER_COLOR).toUpperCase(),
  );

  const spawnEnv: NodeJS.ProcessEnv = {
    ...process.env,
    // Reduce accidental sharing with the user's env.
    HOME: os.homedir(),
    ...opts?.env,
  };
  const scopePolicy = resolved.scope ?? resolveDefaultBrowserScopePolicy();
  let scopeAvailability = probeBrowserSystemdScopeAvailability({
    env: spawnEnv,
    policy: scopePolicy,
  });
  if (!scopeAvailability.available) {
    if (scopeAvailability.warnOnSkip) {
      log.warn(`evt=browser.scope.fallback profile="${profile.name}" reason=${scopeAvailability.reason}`);
    } else {
      log.debug(`evt=browser.scope.skip profile="${profile.name}" reason=${scopeAvailability.reason}`);
    }
  }

  // First launch to create preference files if missing, then decorate and relaunch.
  const spawnOnce = (initialUrl?: string, forcePlain = false) => {
    const args = buildPlayerOneChromeLaunchArgs({
      resolved,
      profile,
      userDataDir,
    });
    if (initialUrl) {
      args.push("--", initialUrl);
    }
    const spawnOptions = {
      stdio: ["ignore", "ignore", "pipe"] as ["ignore", "ignore", "pipe"],
      detached: process.platform !== "win32",
      env: spawnEnv,
    };
    let scopeUnit: string | undefined;
    let proc: ChildProcessWithoutNullStreams;
    if (!forcePlain && scopeAvailability.available) {
      const scoped = buildBrowserSystemdScopeLaunch({
        profileName: profile.name,
        executablePath: exe.path,
        chromeArgs: args,
        policy: scopePolicy,
      });
      try {
        proc = spawn(scoped.command, scoped.args, spawnOptions) as unknown as ChildProcessWithoutNullStreams;
        scopeUnit = scoped.scopeUnit;
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        log.warn(`evt=browser.scope.fallback profile="${profile.name}" scope="${scoped.scopeUnit}" reason=${reason}`);
        scopeAvailability = { available: false, reason, warnOnSkip: false };
        proc = spawn(exe.path, args, spawnOptions) as unknown as ChildProcessWithoutNullStreams;
      }
    } else {
      // stdio tuple: discard stdout to prevent buffer saturation in constrained
      // environments (e.g. Docker), while keeping stderr piped for diagnostics.
      // Cast to ChildProcessWithoutNullStreams so callers can use .stderr safely;
      // the tuple overload resolution varies across @types/node versions.
      proc = spawn(exe.path, args, spawnOptions) as unknown as ChildProcessWithoutNullStreams;
    }
    let spawnError: Error | null = null;
    proc.on("error", (err) => {
      spawnError = err;
    });
    const diagnostics = attachManagedBrowserProcessDiagnostics({
      proc,
      profileName: profile.name,
      userDataDir,
      startedAt: Date.now(),
    });
    return { proc, diagnostics, scopeUnit, readSpawnError: () => spawnError };
  };

  const startedAt = Date.now();

  const localStatePath = path.join(userDataDir, "Local State");
  const preferencesPath = path.join(userDataDir, "Default", "Preferences");
  const needsBootstrap = !exists(localStatePath) || !exists(preferencesPath);

  // If the profile doesn't exist yet, bootstrap it once so Chrome creates defaults.
  // Then decorate (if needed) before the "real" run.
  if (needsBootstrap) {
    let bootstrap = spawnOnce();
    const deadline = Date.now() + CHROME_BOOTSTRAP_PREFS_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (exists(localStatePath) && exists(preferencesPath)) {
        break;
      }
      const bootstrapScopeError = bootstrap.scopeUnit ? bootstrap.readSpawnError() : null;
      const bootstrapStderr = bootstrap.scopeUnit ? bootstrap.diagnostics.readStderrTail() : "";
      if (
        bootstrap.scopeUnit &&
        isBrowserScopeLaunchFailure({
          spawnError: bootstrapScopeError,
          exitCode: bootstrap.proc.exitCode,
          stderrTail: bootstrapStderr,
        })
      ) {
        markManagedBrowserStopRequested(bootstrap.proc);
        const stderrDetail = bootstrapStderr.replace(/\s+/g, " ").trim();
        const reason = bootstrapScopeError
          ? bootstrapScopeError.message || String(bootstrapScopeError)
          : stderrDetail || `exit code ${bootstrap.proc.exitCode}`;
        log.warn(
          `evt=browser.scope.fallback profile="${profile.name}" scope="${bootstrap.scopeUnit}" reason=${reason}`,
        );
        scopeAvailability = { available: false, reason, warnOnSkip: false };
        bootstrap = spawnOnce(undefined, true);
        continue;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    await stopPlayerOneChrome(
      {
        pid: bootstrap.proc.pid ?? -1,
        exe,
        userDataDir,
        cdpPort: profile.cdpPort,
        startedAt,
        proc: bootstrap.proc,
        ...(bootstrap.scopeUnit ? { scopeUnit: bootstrap.scopeUnit } : {}),
      },
      CHROME_BOOTSTRAP_EXIT_TIMEOUT_MS,
    );
  }

  if (needsDecorate) {
    try {
      decoratePlayerOneProfile(userDataDir, {
        name: profile.name,
        color: profile.color,
      });
      log.info(`Player One browser profile decorated (${profile.color})`);
    } catch (err) {
      log.warn(`Player One browser profile decoration failed: ${String(err)}`);
    }
  }

  try {
    ensureProfileCleanExit(userDataDir);
  } catch (err) {
    log.warn(`Player One browser clean-exit prefs failed: ${String(err)}`);
  }

  let launched = spawnOnce(opts?.initialUrl);
  let readyStartedAt = Date.now();

  // Wait for CDP to come up.
  let readyDeadline = Date.now() + CHROME_LAUNCH_READY_WINDOW_MS;
  let answeredInLoop = false;
  while (Date.now() < readyDeadline) {
    if (await isChromeReachable(profile.cdpUrl)) {
      answeredInLoop = true;
      break;
    }
    const scopeSpawnError = launched.scopeUnit ? launched.readSpawnError() : null;
    const scopeStderr = launched.scopeUnit ? launched.diagnostics.readStderrTail() : "";
    if (
      launched.scopeUnit &&
      isBrowserScopeLaunchFailure({
        spawnError: scopeSpawnError,
        exitCode: launched.proc.exitCode,
        stderrTail: scopeStderr,
      })
    ) {
      // Fail open to plain spawn if systemd-run could not create or enter the
      // transient scope, so managed browsing still works.
      markManagedBrowserStopRequested(launched.proc);
      const stderrDetail = scopeStderr.replace(/\s+/g, " ").trim();
      const reason = scopeSpawnError
        ? scopeSpawnError.message || String(scopeSpawnError)
        : stderrDetail || `exit code ${launched.proc.exitCode}`;
      log.warn(`evt=browser.scope.fallback profile="${profile.name}" scope="${launched.scopeUnit}" reason=${reason}`);
      scopeAvailability = { available: false, reason, warnOnSkip: false };
      launched = spawnOnce(opts?.initialUrl, true);
      readyStartedAt = Date.now();
      readyDeadline = Date.now() + CHROME_LAUNCH_READY_WINDOW_MS;
      continue;
    }
    await new Promise((r) => setTimeout(r, CHROME_LAUNCH_READY_POLL_MS));
  }

  const { proc, diagnostics, scopeUnit } = launched;

  // Only a loop that ran out of time is a failure; a browser that answered is not asked again.
  if (!answeredInLoop) {
    // Read before the stop below changes the answer.
    const startupFailure = describeChromeStartupFailure({ proc, userDataDir, readyStartedAt });
    log.warn(`evt=browser.launch-failed profile="${profile.name}" port=${profile.cdpPort} ${startupFailure}`);
    const stderrOutput = diagnostics.readStderrTail();
    const stderrHint = stderrOutput ? `\nChrome stderr:\n${stderrOutput.slice(0, CHROME_STDERR_HINT_MAX_CHARS)}` : "";
    const sandboxHint =
      process.platform === "linux" && !resolved.noSandbox
        ? "\nHint: If running in a container or as root, try setting browser.noSandbox: true in config."
        : "";
    await stopPlayerOneChrome(
      {
        pid: proc.pid ?? -1,
        exe,
        userDataDir,
        cdpPort: profile.cdpPort,
        startedAt,
        proc,
        ...(scopeUnit ? { scopeUnit } : {}),
      },
      CHROME_STOP_TIMEOUT_MS,
    ).catch(() => {});
    throw new Error(
      `Failed to start Chrome CDP on port ${profile.cdpPort} for profile "${profile.name}". ${startupFailure}${sandboxHint}${stderrHint}`,
    );
  }

  const pid = proc.pid ?? -1;
  let effectiveScopeUnit = scopeUnit;
  if (effectiveScopeUnit && pid > 0) {
    const scopeCheck = verifyProcessInBrowserScope(pid, effectiveScopeUnit);
    if (!scopeCheck.verified && scopeCheck.reason === "escaped") {
      log.warn(
        `evt=browser.scope.escaped profile="${profile.name}" pid=${pid} ` +
          `expectedScope="${effectiveScopeUnit}" observedCgroup="${scopeCheck.observedCgroup}"`,
      );
      effectiveScopeUnit = undefined;
    }
  }
  const scopeNote = effectiveScopeUnit ? ` scope=${effectiveScopeUnit}` : "";
  log.info(
    `Player One browser started (${exe.kind}) profile "${profile.name}" on 127.0.0.1:${profile.cdpPort} ` +
      `(pid ${pid}${scopeNote}) readyMs=${Date.now() - readyStartedAt}`,
  );

  return {
    pid,
    exe,
    userDataDir,
    cdpPort: profile.cdpPort,
    startedAt,
    proc,
    ...(effectiveScopeUnit ? { scopeUnit: effectiveScopeUnit } : {}),
  };
}

export async function stopPlayerOneChrome(running: RunningChrome, timeoutMs = CHROME_STOP_TIMEOUT_MS) {
  markManagedBrowserStopRequested(running.proc);
  if (hasRunningChromeExited(running)) {
    return;
  }
  const cdpUrl = cdpUrlForPort(running.cdpPort);
  await closeOwnedChromeByCdp({
    cdpUrl,
    cdpPort: running.cdpPort,
    userDataDir: running.userDataDir,
    timeoutMs,
    // The profile's owner is only this handle's to close while it is this
    // handle's browser. An out-of-date handle (a launch that handed the profile
    // to another Chromium, a root that already died) otherwise sent
    // Browser.close to whichever browser held the profile now (#847).
    ...(running.pid > 0 ? { expectedPid: running.pid } : {}),
  });

  if (hasRunningChromeExited(running)) {
    return;
  }
  signalRunningChrome(running, "SIGTERM");

  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (hasRunningChromeExited(running)) {
      return;
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  if (hasRunningChromeExited(running)) {
    return;
  }
  signalRunningChrome(running, "SIGKILL");
  const scopeUnit = running.scopeUnit ?? (running.pid > 0 ? readProcessBrowserScopeUnit(running.pid) : undefined);
  if (scopeUnit) {
    await stopBrowserSystemdScope(scopeUnit);
  }
  const forceDeadline = Date.now() + Math.min(500, Math.max(50, timeoutMs));
  while (Date.now() < forceDeadline) {
    if (hasRunningChromeExited(running)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Failed to stop Chromium process tree rooted at pid ${running.pid}.`);
}

type CdpProcessInfo = {
  id?: unknown;
  type?: unknown;
};

function hasRunningChromeExited(running: RunningChrome): boolean {
  if (process.platform !== "win32" && running.pid > 0) {
    try {
      process.kill(-running.pid, 0);
      // The group answers while it holds only zombies: Chromium children that
      // outlived the root and were never reaped. A group of the dead has
      // exited, and waiting on it only ends in "Failed to stop" (#847).
      if (hasLiveChromiumProcessGroupMember(running.pid) !== false) {
        return false;
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EPERM") {
        return false;
      }
      if (code !== "ESRCH") {
        // Fall back to direct child liveness when this browser predates
        // process-group isolation or the platform rejects group probes.
      }
    }
  }
  if (running.proc.exitCode != null || running.proc.signalCode != null) {
    return true;
  }
  return running.pid > 0 && !isChromiumProcessAlive(running.pid);
}

function signalRunningChrome(running: RunningChrome, signal: NodeJS.Signals): void {
  const rootAlive = running.proc.exitCode == null && running.proc.signalCode == null;
  if (signal === "SIGTERM" && rootAlive) {
    // Send SIGTERM only to the browser root so Chromium tears down its own
    // zygote and GPU helpers cleanly. Signalling the whole process group kills
    // zygote/gpu-process immediately while the browser main loop is still
    // running, causing Chromium to abort with "GPU process isn't usable".
    if (running.pid > 0) {
      try {
        process.kill(running.pid, signal);
        return;
      } catch {
        // Fall back to the direct child handle if the PID probe/signal fails.
      }
    }
    try {
      running.proc.kill(signal);
    } catch {
      // The process may have exited between the liveness check and the signal.
    }
    return;
  }
  if (process.platform !== "win32" && running.pid > 0) {
    try {
      process.kill(-running.pid, signal);
      return;
    } catch {
      // Fall back to the direct child handle for browsers launched before
      // process-group isolation was introduced.
    }
  }
  try {
    running.proc.kill(signal);
  } catch {
    // The process may have exited between the liveness check and the signal.
  }
}

function normalizeCommandLineValue(value: string): string {
  const normalized = value.replaceAll("\\", "/");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function commandLineMatchesManagedProfile(params: {
  commandLine: string;
  cdpPort: number;
  userDataDir: string;
}): boolean {
  const commandLine = normalizeCommandLineValue(params.commandLine);
  const userDataDir = normalizeCommandLineValue(params.userDataDir);
  return (
    commandLine.includes("--user-data-dir") &&
    commandLine.includes(userDataDir) &&
    commandLine.includes(`--remote-debugging-port=${params.cdpPort}`)
  );
}

function liveProcessIds(processIds: readonly number[]): number[] {
  return processIds.filter((pid) => isChromiumProcessAlive(pid));
}

async function waitForProcessIdsToExit(processIds: readonly number[], deadline: number): Promise<boolean> {
  while (Date.now() < deadline) {
    if (liveProcessIds(processIds).length === 0) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, Math.max(1, Math.min(50, deadline - Date.now()))));
  }
  return liveProcessIds(processIds).length === 0;
}

function signalProcessIds(processIds: readonly number[], signal: NodeJS.Signals): void {
  for (const pid of liveProcessIds(processIds)) {
    try {
      process.kill(pid, signal);
    } catch {
      // The process may have exited between the liveness check and the signal.
    }
  }
}

type OwnedChromeByCdpParams = {
  cdpUrl: string;
  cdpPort: number;
  userDataDir: string;
  timeoutMs?: number;
  ssrfPolicy?: SsrFPolicy;
  /**
   * The browser pid the caller holds a handle for. When set, a browser that
   * owns the profile under any other pid is not the caller's to touch.
   */
  expectedPid?: number;
};

async function useOwnedChromeByCdp(
  params: OwnedChromeByCdpParams,
  onOwned: (send: CdpSendFn, processIds: number[], commandTimeoutMs: number) => Promise<void>,
): Promise<{ browserPid: number; processIds: number[]; scopeUnit?: string } | null> {
  const timeoutMs = params.timeoutMs ?? CHROME_STOP_TIMEOUT_MS;
  const owner = readLiveChromiumProcessSingletonOwner(params.userDataDir);
  if (!owner || (params.expectedPid !== undefined && owner.pid !== params.expectedPid)) {
    return null;
  }
  const deadline = Date.now() + Math.max(1, timeoutMs);
  const probeTimeoutMs = Math.max(1, Math.min(CHROME_REACHABILITY_TIMEOUT_MS, deadline - Date.now()));
  const wsUrl = await getChromeWebSocketUrl(params.cdpUrl, probeTimeoutMs, params.ssrfPolicy).catch(() => null);
  if (!wsUrl) {
    return null;
  }

  let browserPid = -1;
  let processIds: number[] = [];
  let scopeUnit: string | undefined;
  const commandTimeoutMs = Math.max(1, Math.min(CHROME_WS_READY_TIMEOUT_MS, deadline - Date.now()));
  try {
    await withCdpSocket(
      wsUrl,
      async (send) => {
        // Stop waiting only; the caller below swallows any failure.
        const [systemInfo, processInfo] = await withTimeout(
          () => Promise.all([send("SystemInfo.getInfo"), send("SystemInfo.getProcessInfo")]),
          { timeoutMs: commandTimeoutMs, label: "CDP ownership command" },
        );
        const commandLine =
          typeof (systemInfo as { commandLine?: unknown })?.commandLine === "string"
            ? (systemInfo as { commandLine: string }).commandLine
            : "";
        const rows = Array.isArray((processInfo as { processInfo?: unknown })?.processInfo)
          ? ((processInfo as { processInfo: CdpProcessInfo[] }).processInfo ?? [])
          : [];
        const browserPids = rows
          .filter((row) => row.type === "browser")
          .map((row) => row.id)
          .filter((pid): pid is number => Number.isSafeInteger(pid) && Number(pid) > 0);
        const currentOwner = readLiveChromiumProcessSingletonOwner(params.userDataDir);
        if (
          browserPids.length !== 1 ||
          browserPids[0] !== owner.pid ||
          currentOwner?.pid !== owner.pid ||
          currentOwner.hostname !== owner.hostname ||
          !commandLineMatchesManagedProfile({
            commandLine,
            cdpPort: params.cdpPort,
            userDataDir: params.userDataDir,
          })
        ) {
          return;
        }
        browserPid = browserPids[0];
        // Capture the transient scope while the browser root is still alive,
        // before onOwned (e.g. Browser.close) can cause the root to exit.
        scopeUnit = readProcessBrowserScopeUnit(browserPid);
        processIds = Array.from(
          new Set(
            rows.map((row) => row.id).filter((pid): pid is number => Number.isSafeInteger(pid) && Number(pid) > 0),
          ),
        );
        await onOwned(send, processIds, commandTimeoutMs);
      },
      { handshakeTimeoutMs: commandTimeoutMs },
    );
  } catch {
    // Browser.close commonly tears down the socket before returning its response.
    // Once ownership was proved, callers can use the captured process identity.
  }
  return browserPid > 0 && processIds.length > 0
    ? { browserPid, processIds, ...(scopeUnit ? { scopeUnit } : {}) }
    : null;
}

export async function isOwnedChromeByCdp(params: OwnedChromeByCdpParams): Promise<boolean> {
  return (await useOwnedChromeByCdp(params, async () => {})) !== null;
}

export async function closeOwnedChromeByCdp(params: OwnedChromeByCdpParams): Promise<boolean> {
  let closeSent = false;
  const timeoutMs = params.timeoutMs ?? CHROME_STOP_TIMEOUT_MS;
  const owned = await useOwnedChromeByCdp(params, async (send, _processIds, commandTimeoutMs) => {
    closeSent = true;
    await withTimeout(() => send("Browser.close"), { timeoutMs: commandTimeoutMs, label: "CDP ownership command" });
  });
  if (!closeSent || !owned) {
    return false;
  }
  const { browserPid, processIds, scopeUnit } = owned;

  const deadline = Date.now() + Math.max(1, timeoutMs);
  const gracefulDeadline = Math.min(deadline, Date.now() + Math.max(1, timeoutMs / 2));
  if (!(await waitForProcessIdsToExit(processIds, gracefulDeadline))) {
    // Signal only the browser root on SIGTERM while it is still alive so
    // Chromium shuts down its own helpers instead of aborting on dead zygote/GPU.
    const termTargets = isChromiumProcessAlive(browserPid) ? [browserPid] : processIds;
    signalProcessIds(termTargets, "SIGTERM");
    const terminateDeadline = Math.min(deadline, Date.now() + Math.max(1, timeoutMs / 4));
    if (!(await waitForProcessIdsToExit(processIds, terminateDeadline))) {
      signalProcessIds(processIds, "SIGKILL");
      if (scopeUnit) {
        await stopBrowserSystemdScope(scopeUnit);
      }
      await waitForProcessIdsToExit(processIds, deadline);
    }
  }

  const processesGone = liveProcessIds(processIds).length === 0;
  const cdpGone = !(await isChromeReachable(params.cdpUrl, CHROME_STOP_PROBE_TIMEOUT_MS, params.ssrfPolicy));
  return processesGone && cdpGone;
}

export async function stopUntrackedPlayerOneChrome(
  resolved: ResolvedBrowserConfig,
  profile: ResolvedBrowserProfile,
  timeoutMs = CHROME_STOP_TIMEOUT_MS,
): Promise<boolean> {
  if (profile.driver !== "player-one" || profile.attachOnly || !profile.cdpIsLoopback) {
    return false;
  }
  return await closeOwnedChromeByCdp({
    cdpUrl: profile.cdpUrl,
    cdpPort: profile.cdpPort,
    userDataDir: resolvePlayerOneUserDataDir(profile.name, profile.userDataDir),
    timeoutMs,
    ssrfPolicy: resolved.ssrfPolicy,
  });
}

/**
 * What the profile's own files and the process table prove about the Chromium
 * on this port, with no CDP socket involved. `useOwnedChromeByCdp()` above needs
 * a working websocket, so a managed browser whose devtools socket has gone
 * silent cannot be recognised by it at all, and was reported to operators as a
 * foreign process (#737). These two facts survive both a runtime restart and a
 * dead websocket, which is exactly when the in-memory handle is gone.
 */
export type DurablePlayerOneChromeOwner = {
  pid: number;
  hostname: string;
  /** The owner's command line was readable and named this profile and port. */
  commandLineVerified: boolean;
  /** Transient systemd user scope holding this owner on Linux, when detected. */
  scopeUnit?: string;
};

function readProcessCommandLine(pid: number): string | null {
  if (process.platform !== "linux") {
    return null;
  }
  try {
    const argv = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
    return argv.length > 0 ? argv.join(" ") : null;
  } catch {
    return null;
  }
}

/**
 * The durable half of the ownership proof. The profile's ProcessSingleton lock
 * names the host and pid of the Chromium holding this user-data directory, and,
 * where the process table is readable, that pid's command line must name this
 * profile directory and CDP port. A lock whose pid is alive but running
 * something else (a reused pid) is not ours, and neither is a lock from another
 * host.
 */
export function readDurablePlayerOneChromeOwner(params: {
  cdpPort: number;
  userDataDir: string;
  hostname?: string;
  isProcessAlive?: (pid: number) => boolean;
  readCommandLine?: (pid: number) => string | null;
  readScopeUnit?: (pid: number) => string | undefined;
}): DurablePlayerOneChromeOwner | null {
  const owner = readLiveChromiumProcessSingletonOwner(params.userDataDir, {
    hostname: params.hostname,
    isProcessAlive: params.isProcessAlive,
  });
  if (!owner) {
    return null;
  }
  const scopeUnit = (params.readScopeUnit ?? readProcessBrowserScopeUnit)(owner.pid);
  const commandLine = (params.readCommandLine ?? readProcessCommandLine)(owner.pid);
  if (commandLine == null) {
    // No readable process table (not Linux, or no permission on this pid). The
    // live lock inside Player One's own managed directory is the whole proof there is.
    return {
      pid: owner.pid,
      hostname: owner.hostname,
      commandLineVerified: false,
      ...(scopeUnit ? { scopeUnit } : {}),
    };
  }
  if (!commandLineMatchesManagedProfile({ commandLine, cdpPort: params.cdpPort, userDataDir: params.userDataDir })) {
    return null;
  }
  return {
    pid: owner.pid,
    hostname: owner.hostname,
    commandLineVerified: true,
    ...(scopeUnit ? { scopeUnit } : {}),
  };
}

function hasLiveOwnedProcessGroup(pid: number): boolean {
  if (process.platform === "win32" || pid <= 0) {
    return false;
  }
  try {
    process.kill(-pid, 0);
    return hasLiveChromiumProcessGroupMember(pid) !== false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitForOwnedProcessTreeToExit(pid: number, deadline: number): Promise<boolean> {
  const isGone = () => liveProcessIds([pid]).length === 0 && !hasLiveOwnedProcessGroup(pid);
  while (Date.now() < deadline) {
    if (isGone()) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, Math.max(1, Math.min(50, deadline - Date.now()))));
  }
  return isGone();
}

function signalOwnedProcessTree(pid: number, signal: NodeJS.Signals): void {
  if (process.platform !== "win32" && pid > 0) {
    try {
      // A managed browser leads its own process group, so this reaps its children.
      process.kill(-pid, signal);
      return;
    } catch {
      // Fall back to the single process for a browser launched before
      // process-group isolation, or on a platform that rejects group signals.
    }
  }
  signalProcessIds([pid], signal);
}

/**
 * Stops a Chromium proved ours by `readDurablePlayerOneChromeOwner()`. `Browser.close`
 * is not available here, because the websocket that would carry it is the thing
 * that failed, so the owned process tree is signalled directly and the profile's
 * singleton files are cleared for the relaunch. Reports success only once the
 * process is gone and the port has stopped serving.
 */
export async function stopDurablePlayerOneChromeOwner(params: {
  owner: DurablePlayerOneChromeOwner;
  cdpUrl: string;
  userDataDir: string;
  timeoutMs?: number;
  ssrfPolicy?: SsrFPolicy;
  stopScope?: (scopeUnit: string) => Promise<boolean>;
}): Promise<boolean> {
  const timeoutMs = params.timeoutMs ?? CHROME_STOP_TIMEOUT_MS;
  const pid = params.owner.pid;
  const deadline = Date.now() + Math.max(1, timeoutMs);
  // Send SIGTERM only to the browser root PID so Chromium shuts down its own
  // helpers cleanly; escalate to the whole process group and transient scope on
  // SIGKILL if the root or any live helper survives the grace window.
  signalProcessIds([pid], "SIGTERM");
  const gracefulDeadline = Math.min(deadline, Date.now() + Math.max(1, timeoutMs / 2));
  if (!(await waitForOwnedProcessTreeToExit(pid, gracefulDeadline))) {
    signalOwnedProcessTree(pid, "SIGKILL");
    const scopeUnit = params.owner.scopeUnit ?? readProcessBrowserScopeUnit(pid);
    if (scopeUnit) {
      await (params.stopScope ?? stopBrowserSystemdScope)(scopeUnit);
    }
    await waitForOwnedProcessTreeToExit(pid, deadline);
  }
  if (liveProcessIds([pid]).length > 0 || hasLiveOwnedProcessGroup(pid)) {
    return false;
  }
  try {
    removeOwnedChromiumProcessSingleton(params.userDataDir, { hostname: params.owner.hostname, pid });
  } catch (error) {
    log.warn(`failed to remove Chromium ProcessSingleton files after stopping pid ${pid}: ${String(error)}`);
  }
  return !(await isChromeReachable(params.cdpUrl, CHROME_STOP_PROBE_TIMEOUT_MS, params.ssrfPolicy));
}
