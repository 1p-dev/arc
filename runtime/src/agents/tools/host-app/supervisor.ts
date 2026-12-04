/**
 * Supervisor for permanently-hosted managed apps.
 *
 * Owns the VOLATILE runtime state (live child handles, log ring buffers,
 * pending respawn timers) in a process-global map. The DURABLE intent +
 * failure state lives in the host_site registry (host-site.ts) and is written
 * back through the injected `persistAppState` dep -- this module never touches
 * the registry file directly, which keeps it free of a host-site import cycle
 * and trivially unit-testable (inject a fake `spawn` + fake clock).
 *
 * Crash handling delegates the decision to the pure `decideRespawn`
 * (respawn-policy.ts): boot relaunch + capped crash-respawn with backoff.
 */

import { spawn as nodeSpawn } from "node:child_process";
import { isRestoreHoldActive } from "../../../backup/restore-hold-marker.js";
import { TimeoutError, withTimeout } from "../../../infra/timeout.js";
import {
  buildCleanAgentChildEnvironment,
  prepareAgentChildLaunch,
  type PrepareAgentChildLaunchInput,
  type PreparedAgentChildLaunch,
} from "../../child-runtime.js";
import { isHostAppProcessAlive, isLoopbackPortOccupied, readProcessStartTime } from "./process-alive.js";
import { decideRespawn, looksLikeDuplicateExit } from "./respawn-policy.js";
import {
  isHostAppsGatewayShuttingDown,
  markHostAppsGatewayShuttingDown,
  registerHostAppsShutdownHandlers,
  resetHostAppsGatewayShuttingDownForTests,
  type HostAppsShutdownOptions,
} from "./shutdown-state.js";
import { FAST_EXIT_RESET_MS, type AppSpec, type AppState } from "./types.js";

/** The minimal child surface the supervisor needs. Real children satisfy it; tests fake it. */
export interface SpawnedChild {
  pid?: number;
  stdout?: { on(event: "data", cb: (chunk: Buffer | string) => void): void } | null;
  stderr?: { on(event: "data", cb: (chunk: Buffer | string) => void): void } | null;
  on(event: "exit", cb: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  on(event: "error", cb: (err: Error) => void): void;
  kill(signal?: NodeJS.Signals): void;
}

/** Just enough of a SiteMount for the supervisor; avoids importing host-site.ts. */
export interface AppMountView {
  id: string;
  name?: string;
  workspaceId?: string;
  dirPath?: string;
  ownerAgentId?: string;
  app?: AppSpec;
  appState?: AppState;
}

export interface SpawnOptions {
  cwd?: string;
  env?: Record<string, string>;
  /** Called if the runtime forwards a shutdown signal to the child so exit handling does not count it as a crash. */
  onShutdownSignal?: () => void;
}

export interface SupervisorDeps {
  /** Spawn a child for exact `argv`, `cwd` and clean `env`. */
  spawn(argv: string[], opts: SpawnOptions): SpawnedChild;
  /** Resolve the working directory for a mount (e.g. workspace dir + dirPath). */
  resolveCwd(mount: AppMountView): Promise<string | undefined>;
  /** Resolve the owning workspace root, the working directory of last resort. */
  resolveWorkspaceRoot?(mount: AppMountView): Promise<string | undefined>;
  /** Test seam for the child launch preparation. */
  prepareLaunch?(input: PrepareAgentChildLaunchInput): Promise<PreparedAgentChildLaunch>;
  /** Test seam for OS liveness verification of a persisted PID. */
  isProcessAlive?: (pid: number, argv: readonly string[], expectedStartTime?: string) => boolean;
  /** Optional lookup for durable mount state (used by stopApp to detect adopted unsupervised PIDs). */
  resolveMount?: (id: string) => AppMountView | undefined;
  /** Test seam for checking whether a local port is already occupied. */
  isPortOccupied?: (port: number) => Promise<boolean>;
  /** Bounded wait after SIGTERM before escalating to SIGKILL (default DEFAULT_STOP_GRACE_MS). */
  stopGraceMs?: number;
  /** Bounded wait after SIGKILL escalation (default DEFAULT_KILL_GRACE_MS). */
  killGraceMs?: number;
  /** Persist a patch onto the mount's durable appState. */
  persistAppState(id: string, appState: AppState): Promise<void>;
  /** Tell the owner the site gave up (best-effort; never throws into the supervisor). */
  notifyOwner(mount: AppMountView, message: string): Promise<void>;
  now(): number;
  random(): number;
  log?(message: string): void;
}

/** Default bounded wait after SIGTERM before escalating to SIGKILL on stop/restart. */
export const DEFAULT_STOP_GRACE_MS = 5_000;
/** Default bounded wait after SIGKILL escalation before failing closed. */
export const DEFAULT_KILL_GRACE_MS = 2_000;
/** Default bounded wait during post-drain gateway shutdown (fits inside CLOSE_STEP_BUDGET_MS). */
export const DEFAULT_GATEWAY_SHUTDOWN_GRACE_MS = 2_000;
/** Default bounded wait after SIGKILL during post-drain gateway shutdown. */
export const DEFAULT_GATEWAY_SHUTDOWN_KILL_GRACE_MS = 500;

interface RunningApp {
  id: string;
  child: SpawnedChild;
  pid?: number;
  startedAtMs: number;
  intentionalStop: boolean;
  /** True when the runtime itself received a shutdown signal (SIGTERM/SIGINT/etc.). */
  gatewayShuttingDown: boolean;
  restartsInWindow: number;
  windowStartedAtMs: number;
  logBuffer: string[];
  detach?: () => void;
  exited: boolean;
  processExitedPromise: Promise<void>;
  resolveProcessExited: () => void;
  exitHandledPromise: Promise<void>;
  resolveExitHandled: () => void;
  respawnTimer?: ReturnType<typeof setTimeout>;
}

const LOG_BUFFER_MAX = 300;
const childDetachHandles = new WeakMap<SpawnedChild, () => void>();

interface SupervisorGlobal {
  __hostAppRunning?: Map<string, RunningApp>;
  __hostAppLaunching?: Map<string, Promise<{ pid?: number } | { error: string }>>;
}

function running(): Map<string, RunningApp> {
  const g = globalThis as unknown as SupervisorGlobal;
  if (!g.__hostAppRunning) {
    g.__hostAppRunning = new Map();
  }
  return g.__hostAppRunning;
}

function launching(): Map<string, Promise<{ pid?: number } | { error: string }>> {
  const g = globalThis as unknown as SupervisorGlobal;
  if (!g.__hostAppLaunching) {
    g.__hostAppLaunching = new Map();
  }
  return g.__hostAppLaunching;
}

const EXIT_SAFETY_NET_KEY = Symbol.for("player-one.host-app.exit-safety-net");

function ensureExitSafetyNetInstalled(): void {
  const g = globalThis as Record<PropertyKey, unknown>;
  if (g[EXIT_SAFETY_NET_KEY]) {
    return;
  }
  g[EXIT_SAFETY_NET_KEY] = true;
  process.on("exit", () => {
    signalAllHostAppsForGatewayShutdownSync();
  });
}

function ensureShutdownHandlersRegistered(): void {
  registerHostAppsShutdownHandlers({
    stopAll: stopAllHostAppsForGatewayShutdown,
    signalAllSync: signalAllHostAppsForGatewayShutdownSync,
  });
}

/**
 * Default spawner: a real child process whose teardown is owned by the
 * gateway's post-drain close path (`stopAllHostAppsForGatewayShutdown` from
 * `server-close.ts` / `run-loop.ts`), NOT immediate `SIGTERM` forwarding at
 * `t = 0 ms`, so hosted local routers stay alive while `STOP_DRAIN_MS` drains
 * in-flight turns. A single `process.on("exit")` hook remains as an orphan
 * safety net if the process exits unexpectedly without closing cleanly.
 */
export function defaultSpawn(argv: string[], opts: SpawnOptions): SpawnedChild {
  const [cmd, ...args] = argv;
  if (!cmd) {
    throw new Error("app argv is empty");
  }
  ensureExitSafetyNetInstalled();
  const child = nodeSpawn(cmd, args, {
    cwd: opts.cwd,
    env: opts.env ?? buildCleanAgentChildEnvironment(),
    stdio: ["ignore", "pipe", "pipe"],
  });
  return child as unknown as SpawnedChild;
}

function pushLog(entry: RunningApp, chunk: Buffer | string): void {
  const text = typeof chunk === "string" ? chunk : chunk.toString("utf-8");
  for (const line of text.split(/\r?\n/)) {
    if (line.length === 0) {
      continue;
    }
    entry.logBuffer.push(line);
  }
  if (entry.logBuffer.length > LOG_BUFFER_MAX) {
    entry.logBuffer.splice(0, entry.logBuffer.length - LOG_BUFFER_MAX);
  }
}

/**
 * Launch a managed app if it isn't already running. Idempotent: a second call
 * while the app is up (or awaiting a respawn) is a no-op. Seeds the crash
 * counters from the durable appState so a boot-loop across restarts still
 * counts toward the cap.
 */
/** Why no app starts while a restored instance waits for Go live (backup/restore-hold.ts). */
export const RESTORE_HOLD_APP_ERROR = "Arc was restored from a backup and waits for Go live; apps start then.";

export async function launchApp(
  mount: AppMountView,
  deps: SupervisorDeps,
): Promise<{ pid?: number } | { error: string }> {
  if (!mount.app) {
    return { error: "not an app mount" };
  }
  // Every start goes through here (boot, host-app, restart): none while a
  // full restore is held, whatever asked.
  if (isRestoreHoldActive()) {
    return { error: RESTORE_HOLD_APP_ERROR };
  }
  if (isHostAppsGatewayShuttingDown()) {
    return { error: "gateway is shutting down" };
  }
  ensureShutdownHandlersRegistered();
  const cur = running().get(mount.id);
  if (cur && !cur.exited) {
    return { pid: cur.pid };
  }
  if (cur?.respawnTimer) {
    return { pid: cur.pid };
  } // mid-backoff; let it respawn

  // If a previously launched process for this mount is still alive on the host
  // (e.g. survived an unclean shutdown or another caller already started it),
  // do not double-spawn it or let a duplicate exit clobber the registry.
  const priorPid = mount.appState?.pid;
  const checkAlive = (pid: number, argv: readonly string[], startTime?: string): boolean =>
    deps.isProcessAlive ? deps.isProcessAlive(pid, argv, startTime) : isHostAppProcessAlive(pid, argv, startTime);
  if (typeof priorPid === "number" && checkAlive(priorPid, mount.app.argv, mount.appState?.pidStartTime)) {
    if (mount.appState?.status !== "running" || mount.appState?.lastError !== undefined) {
      await deps.persistAppState(mount.id, {
        status: "running",
        pid: priorPid,
        ...(mount.appState?.pidStartTime !== undefined ? { pidStartTime: mount.appState.pidStartTime } : {}),
        restartsInWindow: mount.appState?.restartsInWindow ?? 0,
        windowStartedAtMs: mount.appState?.windowStartedAtMs ?? deps.now(),
        lastError: undefined,
      });
    }
    return { pid: priorPid };
  }

  const seedRestarts = mount.appState?.restartsInWindow ?? 0;
  const seedWindow = mount.appState?.windowStartedAtMs ?? deps.now();
  return spawnSingleFlight(mount, deps, seedRestarts, seedWindow);
}

/**
 * Single-flight wrapper around `spawnAndWire` keyed by `mount.id`. Set
 * synchronously before the first await so concurrent callers (boot reconcile,
 * operator extension, `restartApp`, or a `hosting` call arriving mid-boot)
 * never double-spawn the same app.
 */
function spawnSingleFlight(
  mount: AppMountView,
  deps: SupervisorDeps,
  seedRestarts: number,
  seedWindow: number,
): Promise<{ pid?: number } | { error: string }> {
  const inFlight = launching();
  const existing = inFlight.get(mount.id);
  if (existing) {
    return existing;
  }
  const promise = spawnAndWire(mount, deps, seedRestarts, seedWindow).finally(() => {
    if (inFlight.get(mount.id) === promise) {
      inFlight.delete(mount.id);
    }
  });
  inFlight.set(mount.id, promise);
  return promise;
}

async function spawnAndWire(
  mount: AppMountView,
  deps: SupervisorDeps,
  seedRestarts: number,
  seedWindow: number,
): Promise<{ pid?: number } | { error: string }> {
  const app = mount.app!;
  let cwd: string | undefined;
  try {
    cwd = app.cwd ?? (await deps.resolveCwd(mount));
  } catch (err) {
    cwd = app.cwd;
    deps.log?.(`[host-app] resolveCwd failed for ${mount.id}: ${String(err)}`);
  }

  let child: SpawnedChild;
  let entryRef: RunningApp | undefined;
  let shutdownSignaled = false;
  const onShutdownSignal = () => {
    shutdownSignaled = true;
    if (entryRef) {
      entryRef.gatewayShuttingDown = true;
    }
  };
  try {
    const workspaceRoot = (await deps.resolveWorkspaceRoot?.(mount)) ?? cwd ?? process.cwd();
    const cleanEnv = buildCleanAgentChildEnvironment({ requestedEnv: app.env });
    // oxlint-disable-next-line typescript/unbound-method -- an injected free function on a plain deps object, with a free function as the default.
    const prepared = await (deps.prepareLaunch ?? prepareAgentChildLaunch)({
      argv: app.argv,
      cwd: cwd ?? workspaceRoot,
      env: cleanEnv,
    });
    if (isHostAppsGatewayShuttingDown()) {
      return { error: "gateway is shutting down" };
    }
    child = deps.spawn([prepared.command, ...prepared.args], {
      cwd: prepared.cwd,
      env: prepared.env,
      onShutdownSignal,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await deps.persistAppState(mount.id, {
      status: "failed",
      lastError: message,
      lastExitAtMs: deps.now(),
      restartsInWindow: seedRestarts,
      windowStartedAtMs: seedWindow,
    });
    return { error: message };
  }

  let resolveProcessExited!: () => void;
  const processExitedPromise = new Promise<void>((resolve) => {
    resolveProcessExited = resolve;
  });
  let resolveExitHandled!: () => void;
  const exitHandledPromise = new Promise<void>((resolve) => {
    resolveExitHandled = resolve;
  });

  const entry: RunningApp = {
    id: mount.id,
    child,
    pid: child.pid,
    startedAtMs: deps.now(),
    intentionalStop: false,
    gatewayShuttingDown: shutdownSignaled,
    restartsInWindow: seedRestarts,
    windowStartedAtMs: seedWindow,
    logBuffer: [],
    detach: childDetachHandles.get(child),
    exited: false,
    processExitedPromise,
    resolveProcessExited,
    exitHandledPromise,
    resolveExitHandled,
  };
  entryRef = entry;
  running().set(mount.id, entry);

  child.stdout?.on("data", (c) => pushLog(entry, c));
  child.stderr?.on("data", (c) => pushLog(entry, c));
  child.on("error", (err) => {
    pushLog(entry, `[supervisor] child error: ${err.message}`);
  });
  child.on("exit", (code, signal) => {
    entry.exited = true;
    entry.resolveProcessExited();
    // Nothing awaits an exit handler, so its failures have to be caught here or
    // they surface as process-level unhandled rejections.
    void handleExit(mount, deps, entry, code, signal)
      .catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        pushLog(entry, `[supervisor] exit handling failed: ${message}`);
        deps.log?.(`[host-app] exit handling failed for ${mount.id}: ${message}`);
      })
      .finally(() => {
        entry.resolveExitHandled();
      });
  });

  if (!entry.exited && running().get(mount.id) === entry) {
    const pidStartTime = readProcessStartTime(child.pid);
    await deps.persistAppState(mount.id, {
      status: "running",
      pid: child.pid,
      ...(pidStartTime !== undefined ? { pidStartTime } : {}),
      restartsInWindow: seedRestarts,
      windowStartedAtMs: seedWindow,
      lastError: undefined,
    });
  }
  return { pid: child.pid };
}

async function detectDuplicateExit(
  mount: AppMountView,
  deps: SupervisorDeps,
  entry: RunningApp,
  ranMs: number,
): Promise<{ duplicate: boolean; liveOriginalPid?: number }> {
  if (entry.intentionalStop) {
    return { duplicate: false };
  }
  const priorPid =
    typeof mount.appState?.pid === "number" && mount.appState.pid !== entry.pid ? mount.appState.pid : undefined;
  const checkAlive = (pid: number, argv: readonly string[], startTime?: string): boolean =>
    deps.isProcessAlive ? deps.isProcessAlive(pid, argv, startTime) : isHostAppProcessAlive(pid, argv, startTime);
  if (priorPid !== undefined && mount.app && checkAlive(priorPid, mount.app.argv, mount.appState?.pidStartTime)) {
    return { duplicate: true, liveOriginalPid: priorPid };
  }
  if (looksLikeDuplicateExit(entry.logBuffer)) {
    return { duplicate: true };
  }
  if (ranMs < FAST_EXIT_RESET_MS && mount.app?.port !== undefined) {
    const portOccupied = deps.isPortOccupied
      ? await deps.isPortOccupied(mount.app.port)
      : await isLoopbackPortOccupied(mount.app.port);
    if (portOccupied) {
      return { duplicate: true };
    }
  }
  return { duplicate: false };
}

async function handleExit(
  mount: AppMountView,
  deps: SupervisorDeps,
  entry: RunningApp,
  code: number | null,
  signal: NodeJS.Signals | null,
): Promise<void> {
  entry.exited = true;
  // Identity guard: if a newer live process has already replaced `entry` for
  // this id, this stale exit must never delete it or clobber the registry.
  if (running().get(entry.id) !== entry) {
    return;
  }

  // Runtime shutdown (SIGTERM/SIGINT via run-loop stop or child-bridge): never
  // count as a crash, never respawn during shutdown, and NEVER overwrite the
  // durable `running` status to `stopped`, or the next boot/container restart
  // would skip autostarting the app.
  if ((entry.gatewayShuttingDown || isHostAppsGatewayShuttingDown()) && !entry.intentionalStop) {
    running().delete(entry.id);
    return;
  }

  const nowMs = deps.now();
  const ranMs = Math.max(0, nowMs - entry.startedAtMs);
  const dup = await detectDuplicateExit(mount, deps, entry, ranMs);
  if (running().get(entry.id) !== entry) {
    return;
  }
  if ((entry.gatewayShuttingDown || isHostAppsGatewayShuttingDown()) && !entry.intentionalStop) {
    running().delete(entry.id);
    return;
  }

  const decision = decideRespawn({
    exitCode: code,
    exitSignal: signal,
    intentionalStop: entry.intentionalStop,
    duplicateExit: dup.duplicate,
    startedAtMs: entry.startedAtMs,
    nowMs,
    restartsInWindow: entry.restartsInWindow,
    windowStartedAtMs: entry.windowStartedAtMs,
    policy: mount.app!.respawn,
    jitterRoll: deps.random(),
  });

  const base: AppState = {
    status: "crashed",
    pid: undefined,
    pidStartTime: undefined,
    lastExitCode: code,
    lastExitSignal: signal,
    lastExitAtMs: nowMs,
    restartsInWindow: decision.restartsInWindow,
    windowStartedAtMs: decision.windowStartedAtMs,
  };

  if (decision.action === "stopped") {
    if (running().get(entry.id) === entry) {
      running().delete(entry.id);
    }
    await deps.persistAppState(entry.id, { ...base, status: "stopped" });
    return;
  }

  if (decision.action === "duplicate") {
    if (running().get(entry.id) === entry) {
      running().delete(entry.id);
    }
    deps.log?.(
      `[host-app] ${entry.id}: duplicate launch exited (code=${String(code)} signal=${String(signal)}); original process still serving, preserving running state`,
    );
    const originalStartTime =
      mount.appState?.pidStartTime ??
      (dup.liveOriginalPid !== undefined ? readProcessStartTime(dup.liveOriginalPid) : undefined);
    await deps.persistAppState(entry.id, {
      status: "running",
      ...(dup.liveOriginalPid !== undefined ? { pid: dup.liveOriginalPid } : {}),
      pidStartTime: originalStartTime,
      restartsInWindow: entry.restartsInWindow,
      windowStartedAtMs: entry.windowStartedAtMs,
      lastError: undefined,
    });
    return;
  }

  if (decision.action === "give-up") {
    if (running().get(entry.id) === entry) {
      running().delete(entry.id);
    }
    await deps.persistAppState(entry.id, {
      ...base,
      status: "failed",
      lastError: `gave up after ${decision.restartsInWindow} rapid crashes within the window`,
    });
    await deps
      .notifyOwner(
        mount,
        `Your permanently-hosted ${mount.app?.port ? "site" : "background service"} "${mount.name ?? mount.id}" keeps crashing, so I've stopped restarting it for now. ` +
          `Ask me to look into it, or to restart it once the cause is fixed.`,
      )
      .catch(() => undefined);
    return;
  }

  // respawn after backoff
  await deps.persistAppState(entry.id, { ...base, status: "crashed" });
  if (running().get(entry.id) !== entry || entry.intentionalStop) {
    return;
  }
  entry.respawnTimer = setTimeout(() => {
    entry.respawnTimer = undefined;
    if (running().get(entry.id) !== entry || entry.intentionalStop) {
      return;
    }
    running().delete(entry.id);
    void spawnSingleFlight(mount, deps, decision.restartsInWindow, decision.windowStartedAtMs);
  }, decision.delayMs);
}

/**
 * Stop a managed app intentionally (no respawn), waiting for the process to
 * exit with a bounded SIGTERM grace period before escalating to SIGKILL.
 * Leaves the registry entry so it can be restarted.
 */
export async function stopApp(id: string, deps: SupervisorDeps): Promise<{ error?: string } | void> {
  const inflight = launching().get(id);
  if (inflight) {
    await inflight.catch(() => undefined);
  }
  const entry = running().get(id);
  if (!entry) {
    // If an adopted prior process is still alive outside this supervisor,
    // fail closed truthfully instead of claiming `stopped` or spawning a duplicate.
    const mount = deps.resolveMount?.(id);
    const priorPid = mount?.appState?.pid;
    const checkAlive = (pid: number, argv: readonly string[], startTime?: string): boolean =>
      deps.isProcessAlive ? deps.isProcessAlive(pid, argv, startTime) : isHostAppProcessAlive(pid, argv, startTime);
    if (
      mount?.app &&
      typeof priorPid === "number" &&
      checkAlive(priorPid, mount.app.argv, mount.appState?.pidStartTime)
    ) {
      const msg = `app ${id} is running unsupervised as pid ${priorPid} and was not stopped; stop pid ${priorPid} directly first`;
      deps.log?.(`[host-app] ${msg}`);
      return { error: msg };
    }
    await deps.persistAppState(id, { status: "stopped", pid: undefined, pidStartTime: undefined });
    return;
  }
  entry.intentionalStop = true;
  if (entry.respawnTimer) {
    clearTimeout(entry.respawnTimer);
    entry.respawnTimer = undefined;
    if (running().get(id) === entry) {
      running().delete(id);
    }
    await deps.persistAppState(id, { status: "stopped", pid: undefined, pidStartTime: undefined });
    return;
  }
  entry.detach?.();

  const stopGraceMs = deps.stopGraceMs ?? DEFAULT_STOP_GRACE_MS;
  const killGraceMs = deps.killGraceMs ?? DEFAULT_KILL_GRACE_MS;

  if (!entry.exited) {
    let signalFailed = false;
    try {
      entry.child.kill("SIGTERM");
    } catch {
      signalFailed = true;
    }
    if (signalFailed && !entry.exited) {
      entry.exited = true;
      entry.resolveProcessExited();
      if (running().get(id) === entry) {
        running().delete(id);
      }
      await deps.persistAppState(id, { status: "stopped", pid: undefined });
      return;
    }
    if (!entry.exited) {
      try {
        await withTimeout(() => entry.processExitedPromise, {
          timeoutMs: stopGraceMs,
          label: `host-app stop ${id}`,
        });
      } catch (err) {
        if (!TimeoutError.is(err)) {
          throw err;
        }
      }
    }
    if (!entry.exited) {
      deps.log?.(
        `[host-app] ${id} (pid ${entry.pid ?? "unknown"}) did not exit within ${stopGraceMs}ms after SIGTERM; escalating to SIGKILL`,
      );
      try {
        entry.child.kill("SIGKILL");
      } catch {
        // already gone between timeout and SIGKILL
      }
      if (!entry.exited) {
        try {
          await withTimeout(() => entry.processExitedPromise, {
            timeoutMs: killGraceMs,
            label: `host-app kill ${id}`,
          });
        } catch (err) {
          if (!TimeoutError.is(err)) {
            throw err;
          }
        }
      }
    }
    if (!entry.exited) {
      const msg = `app ${id} (pid ${entry.pid ?? "unknown"}) did not exit within ${stopGraceMs + killGraceMs}ms after SIGTERM and SIGKILL`;
      deps.log?.(`[host-app] ${msg}`);
      return { error: msg };
    }
  }

  // Wait for handleExit to settle, then ensure durable "stopped" is persisted
  // even if stopApp landed while handleExit was already awaiting a "crashed" write.
  await entry.exitHandledPromise;
  if (running().get(id) === entry) {
    running().delete(id);
  }
  await deps.persistAppState(id, { status: "stopped", pid: undefined, pidStartTime: undefined });
}

/** Restart a managed app: stop and wait for exit, clear failure state, reset crash counter, relaunch. */
export async function restartApp(
  mount: AppMountView,
  deps: SupervisorDeps,
): Promise<{ pid?: number } | { error: string }> {
  if (isRestoreHoldActive()) {
    return { error: RESTORE_HOLD_APP_ERROR };
  }
  if (isHostAppsGatewayShuttingDown()) {
    return { error: "gateway is shutting down" };
  }
  ensureShutdownHandlersRegistered();
  const stopDeps: SupervisorDeps = deps.resolveMount
    ? deps
    : { ...deps, resolveMount: (targetId) => (targetId === mount.id ? mount : undefined) };
  const stopRes = await stopApp(mount.id, stopDeps);
  if (stopRes && stopRes.error) {
    return { error: stopRes.error };
  }
  const fresh: AppMountView = {
    ...mount,
    appState: {
      status: "starting",
      pid: undefined,
      pidStartTime: undefined,
      restartsInWindow: 0,
      windowStartedAtMs: deps.now(),
      lastError: undefined,
      lastExitCode: undefined,
      lastExitSignal: undefined,
    },
  };
  await deps.persistAppState(mount.id, fresh.appState!);
  return launchApp(fresh, deps);
}

export interface AppRuntimeInfo {
  running: boolean;
  awaitingRespawn: boolean;
  pid?: number;
}

/** Live runtime view for the `list` action (reconciles persisted status against reality). */
export function appRuntime(id: string): AppRuntimeInfo {
  const entry = running().get(id);
  if (!entry) {
    return { running: false, awaitingRespawn: false };
  }
  if (entry.respawnTimer) {
    return { running: false, awaitingRespawn: true };
  }
  return { running: !entry.exited, awaitingRespawn: false, pid: entry.pid };
}

/** Tail the in-memory log ring buffer for a managed app. */
export function appLogs(id: string, lines = 100): string[] {
  const entry = running().get(id);
  if (!entry) {
    return [];
  }
  return entry.logBuffer.slice(-lines);
}

/**
 * Best-effort synchronous teardown for force-exit and unexpected process exit:
 * marks every supervised app as gateway-shutting-down, cancels pending respawn
 * timers, and sends `SIGTERM` without overwriting durable `"running"` state.
 */
export function signalAllHostAppsForGatewayShutdownSync(): void {
  markHostAppsGatewayShuttingDown();
  for (const entry of running().values()) {
    entry.gatewayShuttingDown = true;
    if (entry.respawnTimer) {
      clearTimeout(entry.respawnTimer);
      entry.respawnTimer = undefined;
    }
    entry.detach?.();
    if (!entry.exited) {
      try {
        entry.child.kill("SIGTERM");
      } catch {
        // already gone
      }
    }
  }
}

/**
 * Post-drain gateway shutdown teardown (called from `server-close.ts` on full
 * stop and from `run-loop.ts` before full-process `SIGUSR1` respawn).
 *
 * Cancels pending respawn timers and stops every live managed child with a
 * bounded `SIGTERM` -> `SIGKILL` grace window, without setting
 * `intentionalStop` or overwriting durable `status: "running"` to `"stopped"`
 * so the next boot autostarts every app cleanly.
 */
export async function stopAllHostAppsForGatewayShutdown(opts?: HostAppsShutdownOptions): Promise<void> {
  markHostAppsGatewayShuttingDown();
  const graceMs = opts?.graceMs ?? DEFAULT_GATEWAY_SHUTDOWN_GRACE_MS;
  const killGraceMs = opts?.killGraceMs ?? DEFAULT_GATEWAY_SHUTDOWN_KILL_GRACE_MS;
  const entries = [...running().values()];
  await Promise.all(
    entries.map(async (entry) => {
      entry.gatewayShuttingDown = true;
      if (entry.respawnTimer) {
        clearTimeout(entry.respawnTimer);
        entry.respawnTimer = undefined;
      }
      entry.detach?.();
      if (entry.exited) {
        if (running().get(entry.id) === entry) {
          running().delete(entry.id);
        }
        return;
      }
      let signalFailed = false;
      try {
        entry.child.kill("SIGTERM");
      } catch {
        signalFailed = true;
      }
      if (!signalFailed && !entry.exited) {
        try {
          await withTimeout(() => entry.processExitedPromise, {
            timeoutMs: graceMs,
            label: `host-app gateway shutdown ${entry.id}`,
          });
        } catch (err) {
          if (!TimeoutError.is(err)) {
            throw err;
          }
        }
      }
      if (!signalFailed && !entry.exited) {
        try {
          entry.child.kill("SIGKILL");
        } catch {
          // already gone
        }
        if (!entry.exited) {
          try {
            await withTimeout(() => entry.processExitedPromise, {
              timeoutMs: killGraceMs,
              label: `host-app gateway kill ${entry.id}`,
            });
          } catch (err) {
            if (!TimeoutError.is(err)) {
              throw err;
            }
          }
        }
      }
      if (entry.exited) {
        await entry.exitHandledPromise.catch(() => undefined);
      }
      if (running().get(entry.id) === entry) {
        running().delete(entry.id);
      }
    }),
  );
}

ensureShutdownHandlersRegistered();

/** Test-only: clear the in-memory running and in-flight launch maps. */
export function __resetSupervisorForTests(): void {
  const g = globalThis as unknown as SupervisorGlobal;
  for (const entry of g.__hostAppRunning?.values() ?? []) {
    if (entry.respawnTimer) {
      clearTimeout(entry.respawnTimer);
    }
  }
  g.__hostAppRunning = new Map();
  g.__hostAppLaunching = new Map();
  resetHostAppsGatewayShuttingDownForTests();
  ensureShutdownHandlersRegistered();
}
