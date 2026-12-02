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
import {
  buildCleanAgentChildEnvironment,
  prepareAgentChildLaunch,
  type PrepareAgentChildLaunchInput,
  type PreparedAgentChildLaunch,
} from "../../child-runtime.js";
import { attachChildProcessBridge } from "./child-bridge.js";
import { decideRespawn } from "./respawn-policy.js";
import type { AppSpec, AppState } from "./types.js";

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

export interface SupervisorDeps {
  /** Spawn a child for exact `argv`, `cwd` and clean `env`. */
  spawn(argv: string[], opts: { cwd?: string; env?: Record<string, string> }): SpawnedChild;
  /** Resolve the working directory for a mount (e.g. workspace dir + dirPath). */
  resolveCwd(mount: AppMountView): Promise<string | undefined>;
  /** Resolve the owning workspace root, the working directory of last resort. */
  resolveWorkspaceRoot?(mount: AppMountView): Promise<string | undefined>;
  /** Test seam for the child launch preparation. */
  prepareLaunch?(input: PrepareAgentChildLaunchInput): Promise<PreparedAgentChildLaunch>;
  /** Persist a patch onto the mount's durable appState. */
  persistAppState(id: string, appState: AppState): Promise<void>;
  /** Tell the owner the site gave up (best-effort; never throws into the supervisor). */
  notifyOwner(mount: AppMountView, message: string): Promise<void>;
  now(): number;
  random(): number;
  log?(message: string): void;
}

interface RunningApp {
  id: string;
  child: SpawnedChild;
  pid?: number;
  startedAtMs: number;
  intentionalStop: boolean;
  restartsInWindow: number;
  windowStartedAtMs: number;
  logBuffer: string[];
  detach?: () => void;
  exited: boolean;
  respawnTimer?: ReturnType<typeof setTimeout>;
}

const LOG_BUFFER_MAX = 300;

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

/** Default spawner: a real child process with the shutdown-signal bridge attached. */
export function defaultSpawn(argv: string[], opts: { cwd?: string; env?: Record<string, string> }): SpawnedChild {
  const [cmd, ...args] = argv;
  if (!cmd) {
    throw new Error("app argv is empty");
  }
  const child = nodeSpawn(cmd, args, {
    cwd: opts.cwd,
    env: opts.env ?? buildCleanAgentChildEnvironment(),
    stdio: ["ignore", "pipe", "pipe"],
  });
  // Forward runtime shutdown signals to the child (no orphans on pod stop).
  attachChildProcessBridge(child);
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
  const cur = running().get(mount.id);
  if (cur && !cur.exited) {
    return { pid: cur.pid };
  }
  if (cur?.respawnTimer) {
    return { pid: cur.pid };
  } // mid-backoff; let it respawn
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
  try {
    const workspaceRoot = (await deps.resolveWorkspaceRoot?.(mount)) ?? cwd ?? process.cwd();
    const cleanEnv = buildCleanAgentChildEnvironment({ requestedEnv: app.env });
    // oxlint-disable-next-line typescript/unbound-method -- an injected free function on a plain deps object, with a free function as the default.
    const prepared = await (deps.prepareLaunch ?? prepareAgentChildLaunch)({
      argv: app.argv,
      cwd: cwd ?? workspaceRoot,
      env: cleanEnv,
    });
    child = deps.spawn([prepared.command, ...prepared.args], {
      cwd: prepared.cwd,
      env: prepared.env,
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

  const entry: RunningApp = {
    id: mount.id,
    child,
    pid: child.pid,
    startedAtMs: deps.now(),
    intentionalStop: false,
    restartsInWindow: seedRestarts,
    windowStartedAtMs: seedWindow,
    logBuffer: [],
    exited: false,
  };
  running().set(mount.id, entry);

  child.stdout?.on("data", (c) => pushLog(entry, c));
  child.stderr?.on("data", (c) => pushLog(entry, c));
  child.on("error", (err) => {
    pushLog(entry, `[supervisor] child error: ${err.message}`);
  });
  child.on("exit", (code, signal) => {
    // Nothing awaits an exit handler, so its failures have to be caught here or
    // they surface as process-level unhandled rejections.
    void handleExit(mount, deps, entry, code, signal).catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      pushLog(entry, `[supervisor] exit handling failed: ${message}`);
      deps.log?.(`[host-app] exit handling failed for ${mount.id}: ${message}`);
    });
  });

  await deps.persistAppState(mount.id, {
    status: "running",
    restartsInWindow: seedRestarts,
    windowStartedAtMs: seedWindow,
  });
  return { pid: child.pid };
}

async function handleExit(
  mount: AppMountView,
  deps: SupervisorDeps,
  entry: RunningApp,
  code: number | null,
  signal: NodeJS.Signals | null,
): Promise<void> {
  entry.exited = true;
  const decision = decideRespawn({
    exitCode: code,
    exitSignal: signal,
    intentionalStop: entry.intentionalStop,
    startedAtMs: entry.startedAtMs,
    nowMs: deps.now(),
    restartsInWindow: entry.restartsInWindow,
    windowStartedAtMs: entry.windowStartedAtMs,
    policy: mount.app!.respawn,
    jitterRoll: deps.random(),
  });

  const base: AppState = {
    status: "crashed",
    lastExitCode: code,
    lastExitSignal: signal,
    lastExitAtMs: deps.now(),
    restartsInWindow: decision.restartsInWindow,
    windowStartedAtMs: decision.windowStartedAtMs,
  };

  if (decision.action === "stopped") {
    running().delete(entry.id);
    await deps.persistAppState(entry.id, { ...base, status: "stopped" });
    return;
  }

  if (decision.action === "give-up") {
    running().delete(entry.id);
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
  entry.respawnTimer = setTimeout(() => {
    entry.respawnTimer = undefined;
    running().delete(entry.id);
    void spawnSingleFlight(mount, deps, decision.restartsInWindow, decision.windowStartedAtMs);
  }, decision.delayMs);
}

/** Stop a managed app intentionally (no respawn). Leaves the registry entry so it can be restarted. */
export async function stopApp(id: string, deps: SupervisorDeps): Promise<void> {
  const entry = running().get(id);
  if (!entry) {
    await deps.persistAppState(id, { status: "stopped" });
    return;
  }
  entry.intentionalStop = true;
  if (entry.respawnTimer) {
    clearTimeout(entry.respawnTimer);
    entry.respawnTimer = undefined;
    running().delete(id);
    await deps.persistAppState(id, { status: "stopped" });
    return;
  }
  entry.detach?.();
  try {
    entry.child.kill("SIGTERM");
  } catch {
    // already gone -- the exit handler (if any) finalises state
  }
  // The exit handler sees intentionalStop and persists "stopped".
}

/** Restart a managed app: clear failure state, reset the crash counter, relaunch. */
export async function restartApp(
  mount: AppMountView,
  deps: SupervisorDeps,
): Promise<{ pid?: number } | { error: string }> {
  if (isRestoreHoldActive()) {
    return { error: RESTORE_HOLD_APP_ERROR };
  }
  await stopApp(mount.id, deps);
  const fresh: AppMountView = {
    ...mount,
    appState: { status: "starting", restartsInWindow: 0, windowStartedAtMs: deps.now() },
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
}
