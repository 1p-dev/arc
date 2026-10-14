import { execFile } from "node:child_process";
import fs from "node:fs";
import { createSubsystemLogger } from "../logging/subsystem.js";

// "liveness", not "watchdog": the console formatter strips a message prefix that
// repeats the displayed subsystem, so a "gateway/watchdog" logger would print
// the arm line as "[watchdog] armed: ..." and the literal "watchdog armed:" the
// install script and the operators grep for would never appear in the journal.
// Found by the first live drill on mai.
const log = createSubsystemLogger("gateway/liveness");

/**
 * Runtime liveness watchdog for systemd hosts (#468).
 *
 * A blocked event loop reads as `active (running)` to systemd forever: on
 * 2026-08-19 a single synchronous loop wedged the runtime for 25 minutes and
 * the only detector was an operator failing to log in (#464). This module is
 * the other half of that fix: while the unit carries `WatchdogSec=`, the
 * runtime must keep sending `WATCHDOG=1` over `NOTIFY_SOCKET`, and it sends it
 * from a plain timer ON the event loop, so that the heartbeat stops the moment
 * the loop does. Never move this to a worker thread: a worker keeps beating
 * while the loop is dead, which defeats the whole mechanism.
 *
 * Sender: `systemd-notify`. Node has no AF_UNIX datagram socket (`dgram` is
 * UDP only), so the process cannot write to NOTIFY_SOCKET itself without a
 * native dependency. `systemd-notify` (systemd >= 253) blocks until the
 * service manager has processed the message, which closes the attribution
 * race a fire-and-exit sender has; with `NotifyAccess=all` it is reliable
 * from any process in the unit's cgroup. Verified on mai (systemd 255) with a
 * transient unit before this shipped.
 *
 * Why `NotifyAccess=all` and why WATCHDOG_PID is deliberately ignored: the
 * unit's main PID is the CLI respawn wrapper (`entry.ts` re-execs the runtime
 * with NODE_OPTIONS and stays as the parent); the process whose loop can wedge
 * is the child, and `systemd-notify` sends from its own short-lived PID. Both
 * are non-main members of the cgroup, so `NotifyAccess=main` would silently
 * discard every heartbeat and the watchdog would kill a healthy runtime every
 * window. The unit drop-in that pairs with this module is installed by
 * `scripts/install-gateway-watchdog.sh`.
 *
 * Not armed on Kubernetes: there is no NOTIFY_SOCKET there, and the chart's
 * livenessProbe on `/healthz` (served by this same loop) does the same job.
 */

/** Heartbeat period ceiling. A 120s window beats every 30s (4 misses = kill). */
export const WATCHDOG_HEARTBEAT_MAX_MS = 30_000;
/** A heartbeat that fires this much later than scheduled is a measured loop stall worth a warn line. */
export const WATCHDOG_STALL_WARN_MS = 2_000;

export type SystemdWatchdogConfig = {
  notifySocket: string;
  /** Full watchdog window from WATCHDOG_USEC. */
  windowMs: number;
  /** Heartbeat interval: a quarter of the window, capped at WATCHDOG_HEARTBEAT_MAX_MS. */
  intervalMs: number;
};

/**
 * Read the watchdog contract systemd hands a service: `NOTIFY_SOCKET` plus
 * `WATCHDOG_USEC` (set only when the unit has `WatchdogSec=`). Returns null
 * when either is missing, which is every non-systemd and every k8s run.
 */
export function resolveSystemdWatchdogConfig(env: NodeJS.ProcessEnv = process.env): SystemdWatchdogConfig | null {
  const notifySocket = env.NOTIFY_SOCKET?.trim();
  if (!notifySocket) {
    return null;
  }
  const usec = Number.parseInt(env.WATCHDOG_USEC ?? "", 10);
  if (!Number.isFinite(usec) || usec <= 0) {
    return null;
  }
  const windowMs = Math.floor(usec / 1000);
  const intervalMs = Math.max(1_000, Math.min(WATCHDOG_HEARTBEAT_MAX_MS, Math.floor(windowMs / 4)));
  return { notifySocket, windowMs, intervalMs };
}

export type WatchdogHeartbeatSender = (message: string, cb: (err: Error | null) => void) => void;

/** Default sender: `systemd-notify WATCHDOG=1`, bounded so a stuck notify cannot pile up. */
export const sendViaSystemdNotify: WatchdogHeartbeatSender = (message, cb) => {
  execFile("systemd-notify", [message], { timeout: 10_000 }, (err) => cb(err));
};

export type SystemdWatchdogHandle = {
  config: SystemdWatchdogConfig;
  /** Heartbeats sent so far (for tests and diagnostics). */
  beats: () => number;
  stop: () => void;
};

const WATCHDOG_SINGLETON = Symbol.for("player-one.systemdWatchdog");

export type StartSystemdWatchdogOptions = {
  env?: NodeJS.ProcessEnv;
  send?: WatchdogHeartbeatSender;
  now?: () => number;
  setIntervalFn?: typeof setInterval;
  clearIntervalFn?: typeof clearInterval;
  logger?: Pick<typeof log, "info" | "warn" | "error">;
};

/**
 * Arm the heartbeat. Idempotent per process (globalThis singleton): in-process
 * runtime restarts re-run startup but must not stack timers. Returns null when
 * systemd did not ask for a watchdog.
 */
export function startSystemdWatchdog(opts: StartSystemdWatchdogOptions = {}): SystemdWatchdogHandle | null {
  const env = opts.env ?? process.env;
  const config = resolveSystemdWatchdogConfig(env);
  if (!config) {
    return null;
  }
  const existing = (globalThis as Record<PropertyKey, unknown>)[WATCHDOG_SINGLETON] as
    | SystemdWatchdogHandle
    | undefined;
  if (existing) {
    return existing;
  }

  const logger = opts.logger ?? log;
  const send = opts.send ?? sendViaSystemdNotify;
  const now = opts.now ?? Date.now;
  const setIntervalFn = opts.setIntervalFn ?? setInterval;
  const clearIntervalFn = opts.clearIntervalFn ?? clearInterval;

  let beats = 0;
  let inFlight = false;
  let lastTick = now();
  let lastSendErrorAt = Number.NEGATIVE_INFINITY;

  const tick = () => {
    const t = now();
    const late = t - lastTick - config.intervalMs;
    lastTick = t;
    if (late >= WATCHDOG_STALL_WARN_MS) {
      // Precursor telemetry (#468 item 4): a late heartbeat IS a measured
      // event-loop stall. The plugin's 200ms sampler reports smaller ones.
      logger.warn(
        `event loop stall: watchdog heartbeat fired ${late}ms late (interval ${config.intervalMs}ms, window ${config.windowMs}ms)`,
      );
    }
    if (inFlight) {
      // The previous notify has not returned; do not stack a second one.
      return;
    }
    inFlight = true;
    send("WATCHDOG=1", (err) => {
      inFlight = false;
      if (err) {
        // Throttled: a missing systemd-notify binary would otherwise log
        // every 30s forever. The watchdog WILL fire in that case, which is
        // the right outcome -- the unit asked for heartbeats we cannot send.
        if (t - lastSendErrorAt > 10 * 60_000) {
          lastSendErrorAt = t;
          logger.error(`watchdog heartbeat failed (systemd will restart the gateway if this persists): ${String(err)}`);
        }
        return;
      }
      beats += 1;
    });
  };

  const timer = setIntervalFn(tick, config.intervalMs);
  // Must not keep the process alive on its own; the runtime decides when to exit.
  (timer as { unref?: () => void }).unref?.();

  logger.info(
    `watchdog armed: ${Math.round(config.windowMs / 1000)}s window, ${Math.round(config.intervalMs / 1000)}s heartbeat (systemd-notify, NotifyAccess=all)`,
  );

  const handle: SystemdWatchdogHandle = {
    config,
    beats: () => beats,
    stop: () => {
      clearIntervalFn(timer);
      delete (globalThis as Record<PropertyKey, unknown>)[WATCHDOG_SINGLETON];
    },
  };
  (globalThis as Record<PropertyKey, unknown>)[WATCHDOG_SINGLETON] = handle;
  // Send the first beat now rather than one interval from now, so a slow boot
  // is not counted against the window.
  tick();
  return handle;
}

/**
 * Deliberate unhappy-path drill (#468): `PLAYER_ONE_WATCHDOG_DRILL_BLOCK_AFTER_MS=<n>`
 * blocks the event loop forever n ms after arming, so an operator can watch
 * systemd kill and restart the runtime and the post-restart notice appear.
 * Only honoured when the watchdog is armed (NOTIFY_SOCKET + WATCHDOG_USEC),
 * so it can never wedge an unsupervised runtime; it logs loudly before it
 * blocks. Never set this on a host you are not drilling.
 */
export function scheduleWatchdogDrillIfRequested(
  env: NodeJS.ProcessEnv = process.env,
  armed: boolean = false,
  logger: Pick<typeof log, "warn" | "error"> = log,
): boolean {
  const raw = env.PLAYER_ONE_WATCHDOG_DRILL_BLOCK_AFTER_MS?.trim();
  if (!raw) {
    return false;
  }
  const afterMs = Number.parseInt(raw, 10);
  if (!Number.isFinite(afterMs) || afterMs < 0) {
    return false;
  }
  if (!armed) {
    logger.warn(
      "PLAYER_ONE_WATCHDOG_DRILL_BLOCK_AFTER_MS is set but the watchdog is not armed (no NOTIFY_SOCKET/WATCHDOG_USEC); ignoring the drill",
    );
    return false;
  }
  setTimeout(() => {
    logger.error(
      `WATCHDOG DRILL: blocking the event loop forever now (PLAYER_ONE_WATCHDOG_DRILL_BLOCK_AFTER_MS=${afterMs}); systemd should kill and restart this gateway`,
    );
    // Synchronous spin: no awaits, no yields. This is the #464 shape on purpose.
    for (;;) {
      /* block */
    }
  }, afterMs).unref();
  logger.warn(`WATCHDOG DRILL armed: the event loop will block in ${afterMs}ms`);
  return true;
}

// ---------------------------------------------------------------------------
// Post-watchdog restart detection
// ---------------------------------------------------------------------------

/**
 * systemd only exposes `$SERVICE_RESULT` to `ExecStopPost=`, never to the
 * next `ExecStart=`, so the unit drop-in runs a stop-post hook that writes
 * this marker when the previous instance died of the watchdog. The runtime
 * consumes it on the next boot and turns it into an ERROR journal line plus a
 * durable operator card (see gateway/watchdog-restart-notices.ts).
 */
export const WATCHDOG_RESTART_MARKER_ENV = "PLAYER_ONE_WATCHDOG_RESTART_MARKER";

export type WatchdogRestartMarker = {
  /** ISO timestamp the hook wrote, i.e. when systemd finished killing the wedged process. */
  at: string;
  result: string;
  exit?: string;
  path: string;
};

/**
 * Read and remove the marker written by the ExecStopPost hook. Returns null
 * when no marker env is set (non-systemd, k8s), when no marker exists (the
 * previous stop was not a watchdog kill), or on any read error -- fail open,
 * this runs at boot.
 */
export function consumeWatchdogRestartMarker(
  env: NodeJS.ProcessEnv = process.env,
  io: Pick<typeof fs, "readFileSync" | "unlinkSync"> = fs,
): WatchdogRestartMarker | null {
  const path = env[WATCHDOG_RESTART_MARKER_ENV]?.trim();
  if (!path) {
    return null;
  }
  let raw: string;
  try {
    raw = io.readFileSync(path, "utf8");
  } catch {
    return null;
  }
  try {
    io.unlinkSync(path);
  } catch {
    // A marker we cannot delete would re-fire every boot; say so once and carry on.
    log.warn(`watchdog restart marker could not be removed after reading: ${path}`);
  }
  const fields = new Map<string, string>();
  for (const line of raw.split(/\r?\n/)) {
    const idx = line.indexOf("=");
    if (idx <= 0) {
      continue;
    }
    fields.set(line.slice(0, idx).trim(), line.slice(idx + 1).trim());
  }
  const result = fields.get("result") ?? "";
  if (result !== "watchdog") {
    return null;
  }
  return {
    at: fields.get("at") || "unknown time",
    result,
    exit: fields.get("exit") || undefined,
    path,
  };
}
