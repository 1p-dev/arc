import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveStateDir } from "../config/paths.js";
import { createSubsystemLogger, type SubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { EVENT_LOOP_CHECK_MS } from "./event-loop-monitor.js";
import { PRESSURE_MARKER_FILENAME, type ResourceSnapshot } from "./resource-monitor.js";
import { STARVED_SAMPLER_FACTOR } from "./resource-pressure.js";
import { recordResourceEvent } from "./resource-store.js";

const log = createSubsystemLogger("resource-safe-mode");
/** The probable-liveness-kill line goes where the systemd watchdog's restart
 *  line goes (`gateway/watchdog-restart-notices.ts`), so diagnostics finds both. */
const livenessLog = createSubsystemLogger("gateway/liveness");

/**
 * OOM-aware boot (#138 Phase 4): break the restart-amplification loop.
 *
 * The original incident: the kernel OOM-kills the container, the supervisor
 * respawns it, and boot auto-resume rebuilds the exact workload that caused
 * the kill — 26 restarts in 11 hours. This module decides ONCE, at the very
 * top of boot (before any auto-resume path runs and before the resource
 * monitor's first tick overwrites the evidence), whether the previous
 * lifetime probably died of memory pressure, and if so holds background
 * auto-resume for a bounded window.
 *
 * Evidence, all local files in <state>/resource-monitor/:
 *  - last-pressure.json  (Phase 1 marker, a ResourceSnapshot written every
 *    sample; "state at death" if fresh)
 *  - clean-shutdown.json (NEW sentinel: written on every deliberate stop or
 *    restart; absent after SIGKILL/OOM/eviction/power loss)
 *  - boot-history.json   (NEW: recent boots + the repeat-breaker lock; the
 *    breaker authority lives here, NOT in the fail-open SQLite store)
 *
 * probable OOM  = no sentinel AND marker fresh AND marker.state high|critical
 *                 AND the marker came from a real cgroup (dev laptops never
 *                 enter safe mode)
 * safe mode     = probable OOM -> hold with a wall-clock expiry (fail-open:
 *                 a wedged latch decays to normal on its own)
 * breaker lock  = >= BREAKER_BOOTS probable-OOM boots within BREAKER_WINDOW
 *                 -> hold until an operator clears it (config kill switch
 *                 and the ADMIN RPC are the escape hatches)
 *
 * probable liveness kill (#64) = a sentinel from a SIGTERM that a Kubernetes
 *                 pod got within SHORT_LIFETIME_MS of its gateway starting,
 *                 after readiness, with event-loop blocks after readiness
 *                 that can account for the probe's failures
 *                 (`blocksExplainLivenessKill`). A liveness kill is a SIGTERM,
 *                 so the run loop writes the sentinel and the death used to
 *                 read as clean. Recorded and logged only: safe mode is for
 *                 memory, and the operator ruled out a restart-loop breaker
 *                 (2026-10-17).
 *
 * FAIL OPEN EVERYWHERE: any read/parse/write error resolves to a NORMAL
 * boot with one warning. This runs before most infrastructure is up and a
 * throw here would brick the runtime.
 */

export const CLEAN_SHUTDOWN_FILENAME = "clean-shutdown.json";
export const BOOT_HISTORY_FILENAME = "boot-history.json";

/** Marker older than this cannot blame the previous death on memory. Wide on
 *  purpose: CrashLoopBackOff can delay the respawn by minutes. */
const PROBABLE_OOM_WINDOW_MS = 60 * 60 * 1000;

/** Repeat breaker: this many probable-OOM boots inside the window locks
 *  safe mode until an operator clears it. */
const BREAKER_BOOTS = 3;
const BREAKER_WINDOW_MS = 60 * 60 * 1000;

/**
 * Amnesty for a breaker lock: sustained healthy runtime is proof the crash
 * loop is over, and a crash-looping process can never accumulate it. Without
 * this, a lock is stale evidence with no expiry — a tenant sat blocked for
 * eleven days on a lock from three bad boots, through clean boots and healthy
 * memory, because only an operator clear could release it (#250 reopen).
 * Boot counting cannot substitute: boot history is pruned to the breaker
 * window, and a locked instance that stays up never boots again at all.
 */
const AMNESTY_LOCK_UPTIME_MS = 60 * 60 * 1000;
/** Marker must be recent for its state to count as live evidence. */
const AMNESTY_MARKER_FRESH_MS = 5 * 60 * 1000;

/** Re-evaluate at most this often; the check reads the marker from disk. */
const AMNESTY_CHECK_INTERVAL_MS = 60 * 1000;

/**
 * A clean-shutdown sentinel older than the marker by more than this is
 * stale: the process ran on well past the "clean" stop it recorded. Covers
 * the graceful drain window (90s drain + 30s stop budget) with slack.
 */
const SENTINEL_GRACE_MS = 5 * 60 * 1000;

/** Boot entries kept in boot-history.json (age-pruned to the breaker window
 *  first, so interleaved clean restarts cannot evict in-window OOM boots). */
const BOOT_HISTORY_CAP = 40;

const DEFAULT_HOLD_MINUTES = 10;

/**
 * A lifetime shorter than this is a short one (#64): counted in the boot
 * history, and the only kind a SIGTERM after long blocks is blamed on the
 * liveness probe for. A lifetime is one gateway start (`currentLifetimeMs`),
 * so an in-process restart begins a new one. A liveness kill loop lives for
 * its boot plus three failed probes, about three minutes on the 2026-10-14
 * tenant (ready at about 25 s, then three 30 s probe periods). Ten minutes
 * covers a boot several times slower than that, and a gateway that has served
 * for longer has finished its boot-time work, so a SIGTERM then is far more
 * likely a deploy or an operator.
 */
export const SHORT_LIFETIME_MS = 10 * 60_000;

/**
 * The shortest block that can fail a liveness probe (#64): the probe's
 * timeout. The tenant chart's liveness probe calls `/healthz` every 30 s with
 * a 10 s timeout and kills the gateway after three failures in a row, so a
 * probe fails when the loop is held for the 10 s after it is sent. A shorter
 * block delays a probe without failing it, and a loaded but healthy boot has
 * those, so counting them would blame deploys on the probe.
 *
 * Compared with `couldFailLivenessProbe`, which allows for the lag monitor
 * reading a block short by up to one check interval.
 */
export const LIVENESS_KILL_BLOCK_MS = 10_000;

/**
 * A block long enough to fail all three probes of a liveness kill by itself:
 * two probe periods and the timeout (#64). One block shorter than this fails
 * at most two of them, so it needs another long block beside it to account for
 * the kill.
 */
export const LIVENESS_KILL_SINGLE_BLOCK_MS = 2 * 30_000 + LIVENESS_KILL_BLOCK_MS;

/**
 * Whether a block the lag monitor measured at `lagMs` may have held the loop
 * for `atLeastMs`. The monitor's lag is how late its tick was, which reads a
 * block short by up to one check interval, so a block that really failed a
 * 10 s probe can be recorded at 9.8 s.
 */
export function couldFailLivenessProbe(lagMs: number, atLeastMs = LIVENESS_KILL_BLOCK_MS): boolean {
  return Number.isFinite(lagMs) && lagMs + EVENT_LOOP_CHECK_MS >= atLeastMs;
}

/**
 * Whether the long blocks after readiness can account for a liveness kill
 * (#64): three probes failed 30 s apart, so one block of 10 s explains one of
 * them at most. Two or more long blocks, or one long enough to fail all three
 * alone, are the evidence of a kill; a single shorter one is what a busy but
 * healthy boot that was then rolled looks like.
 */
export function blocksExplainLivenessKill(longBlocksAfterReadyMs: readonly number[]): boolean {
  const long = longBlocksAfterReadyMs.filter((lagMs) => couldFailLivenessProbe(lagMs));
  return long.length >= 2 || long.some((lagMs) => couldFailLivenessProbe(lagMs, LIVENESS_KILL_SINGLE_BLOCK_MS));
}

export type SafeModeCause = "probable-oom" | "breaker-locked" | null;

/** How the previous lifetime ended, as the boot after it classifies it. */
export type BootCause = "clean" | "probable-liveness-kill" | "probable-oom" | "unknown";

/**
 * What a lifetime looked like when a stop was requested, written into the
 * clean-shutdown sentinel by the run loop (#64). A stop is deliberate, but a
 * Kubernetes liveness kill is a stop too: these are what tell the next boot
 * one from the other.
 */
export type ShutdownLifetime = {
  /** How long this gateway start had run at the stop request (`currentLifetimeMs`). */
  uptimeMs: number;
  /**
   * Whether the gateway ran in a Kubernetes pod. Only there does a liveness
   * probe send SIGTERM: the systemd watchdog sends SIGKILL and leaves its own
   * marker, and a compose healthcheck only marks the container unhealthy, so
   * a SIGTERM anywhere else came from an operator or from tooling.
   */
  kubernetes: boolean;
  /** Whether the gateway had published readiness (`/health` answering ready). */
  readinessPublished: boolean;
  /** How long readiness had been published at the stop, null while it was not. */
  readyForMs: number | null;
  /** The worst event-loop block in the 90 s before the stop (`RECENT_BLOCK_WINDOW_MS`), null when none. */
  worstRecentBlockMs: number | null;
  /** How long before the stop that block ended. */
  worstRecentBlockAgoMs: number | null;
  /**
   * The blocks in those 90 s that started after readiness was published and
   * could each have failed a liveness probe (`couldFailLivenessProbe`), by
   * measured lag, oldest first. Kubernetes starts the liveness probe only
   * once the startup probe has had `/health` answer ready, so a block that
   * began before then cannot have failed it.
   */
  longBlocksAfterReadyMs: number[];
  /** The late boot steps open at the stop, such as `workspace-watch:initial-scan`. */
  openLateSteps: string[];
};

/** A stop as the sentinel recorded it: its reason (`stop:SIGTERM`) and lifetime. */
export type RecordedStop = ShutdownLifetime & { reason: string };

export interface ResolvedSafeModeConfig {
  enabled: boolean;
  holdMinutes: number;
}

export interface SafeModeStatus {
  active: boolean;
  locked: boolean;
  cause: SafeModeCause;
  sinceMs: number | null;
  /** Non-locked holds decay on their own (fail open); null while locked. */
  expiresAtMs: number | null;
  probableOomBootsInWindow: number;
  /**
   * Why the boot could not be attributed, when it could not (#490). Present
   * only for an unattributed boot, and it names the counter that was missing:
   * "unknown" with no reason is the silence, "unknown because memory.events was
   * unreadable and memory.max said max" is something an operator can act on.
   */
  unknownReason?: string;
  prevMarker: {
    atMs: number;
    state: string;
    fraction: number | null;
    recentPeak?: { atMs: number; state: string; fraction: number | null };
  } | null;
  responsibleCommands: Array<{
    sessionKey: string;
    command: string;
    processName: string;
    rssBytes: number;
  }>;
}

interface BootHistoryEntry {
  bootId: string;
  atMs: number;
  probableOom: boolean;
  markerState?: string;
  markerAtMs?: number;
  safeMode: boolean;
  /** How the previous lifetime ended (#64). Absent on entries written before it. */
  cause?: BootCause;
  /** Whether the previous lifetime was shorter than SHORT_LIFETIME_MS; absent when unknown. */
  shortLived?: boolean;
  /** The previous lifetime's stop, when its sentinel recorded one. */
  prevStop?: RecordedStop;
}

interface BootHistoryFile {
  v: 1;
  boots: BootHistoryEntry[];
  lock: { atMs: number; count: number; reason: string } | null;
}

export function resolveSafeModeConfig(cfg?: PlayerOneConfig): ResolvedSafeModeConfig {
  const resources = (cfg as { resources?: Record<string, unknown> } | undefined)?.resources ?? {};
  const raw = (resources.safeMode ?? {}) as Record<string, unknown>;
  const holdMinutes =
    typeof raw.holdMinutes === "number" && Number.isFinite(raw.holdMinutes)
      ? Math.min(Math.max(Math.floor(raw.holdMinutes), 1), 24 * 60)
      : DEFAULT_HOLD_MINUTES;
  return {
    enabled: raw.enabled !== false,
    holdMinutes,
  };
}

// ── Shared module state ─────────────────────────────────────────────────────

type SafeModeSubscriber = (status: SafeModeStatus) => void;

const RESOURCE_SAFE_MODE_STATE_KEY = Symbol.for("player-one.resourceSafeModeState");

const INACTIVE: SafeModeStatus = {
  active: false,
  locked: false,
  cause: null,
  sinceMs: null,
  expiresAtMs: null,
  probableOomBootsInWindow: 0,
  prevMarker: null,
  responsibleCommands: [],
};

const sharedState = resolveGlobalSingleton(RESOURCE_SAFE_MODE_STATE_KEY, () => ({
  status: { ...INACTIVE } as SafeModeStatus,
  subscribers: new Set<SafeModeSubscriber>(),
  historyPath: null as string | null,
  lastAmnestyCheckMs: 0,
  uptimeMsForTests: null as number | null,
  /** The first stop request of this lifetime, which the sentinel keeps (see the writer). */
  stopIntent: null as { reason: string; lifetime?: ShutdownLifetime } | null,
  /**
   * Process uptime when this lifetime began, set by `evaluateBootSafeMode`
   * (see `currentLifetimeMs`). Null until the first gateway start.
   */
  lifetimeStartUptimeMs: null as number | null,
}));

function processUptimeMs(): number {
  return sharedState.uptimeMsForTests ?? process.uptime() * 1000;
}

/**
 * How long this lifetime has run: since the process started, for its first
 * gateway start, or since the in-process restart that began a later one
 * (#64). The boot history counts a lifetime per start, because every start
 * runs `evaluateBootSafeMode`, and on Kubernetes every SIGUSR1 restart is in
 * process (`ops/deploy/start.sh` sets `PLAYER_ONE_NO_RESPAWN=1`), so a gateway
 * killed three minutes after such a restart must not read as half an hour
 * old. Process uptime is monotonic, so a wall-clock step cannot stretch it.
 */
export function currentLifetimeMs(): number {
  return Math.max(0, processUptimeMs() - (sharedState.lifetimeStartUptimeMs ?? 0));
}

function markerDir(stateDir?: string): string {
  return path.join(stateDir ?? resolveStateDir(), "resource-monitor");
}

function readJsonFile<T>(filePath: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

function writeJsonFileSync(filePath: string, value: unknown): void {
  // Tiny files; tmp+rename so a mid-write death never leaves a truncated
  // file for the next boot to choke on.
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

/**
 * Record that this lifetime is ending on purpose. Called from the run-loop's
 * shutdown/restart request (intent-based: immune to the force-exit timer and
 * supervisor SIGKILLs of a slow close) and, belt-and-braces, from the close
 * handler for embedders that bypass the run loop. Synchronous and
 * swallow-all: a failed write only risks one false-positive safe-mode boot.
 *
 * The run loop passes `lifetime`, what the process looked like at the request
 * (#64). The request's reason and lifetime are kept for the rest of this
 * lifetime: the close handler's later write refreshes the time only. It used
 * to replace `stop:SIGTERM` with `gateway-close`, which leaves the next boot
 * unable to tell a SIGTERM from any other stop.
 */
export function writeCleanShutdownSentinelSync(reason: string, stateDir?: string, lifetime?: ShutdownLifetime): void {
  if (process.env.VITEST && !stateDir) {
    return;
  }
  if (lifetime) {
    sharedState.stopIntent = { reason, lifetime };
  }
  const intent = sharedState.stopIntent ?? { reason };
  try {
    writeJsonFileSync(path.join(markerDir(stateDir), CLEAN_SHUTDOWN_FILENAME), {
      v: 1,
      atMs: Date.now(),
      reason: intent.reason,
      ...(intent.lifetime ? { lifetime: intent.lifetime } : {}),
    });
  } catch (err) {
    log.warn(`clean-shutdown sentinel write failed: ${String(err)}`);
  }
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * The stop a sentinel recorded, or null for a sentinel without one: every
 * sentinel written before #64, and one from an embedder that bypasses the run
 * loop. Field by field, so a damaged record degrades to "no lifetime".
 */
function readRecordedStop(sentinel: { reason?: unknown; lifetime?: unknown } | null): RecordedStop | null {
  const raw = sentinel?.lifetime;
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const lifetime = raw as Record<string, unknown>;
  const uptimeMs = finiteOrNull(lifetime.uptimeMs);
  if (uptimeMs === null) {
    return null;
  }
  return {
    reason: typeof sentinel?.reason === "string" ? sentinel.reason : "unknown",
    uptimeMs,
    kubernetes: lifetime.kubernetes === true,
    readinessPublished: lifetime.readinessPublished === true,
    readyForMs: finiteOrNull(lifetime.readyForMs),
    worstRecentBlockMs: finiteOrNull(lifetime.worstRecentBlockMs),
    worstRecentBlockAgoMs: finiteOrNull(lifetime.worstRecentBlockAgoMs),
    // Each entry was at least 9.8 s and the window is 90 s, so a real record
    // holds about nine; the cap only bounds a damaged one.
    longBlocksAfterReadyMs: Array.isArray(lifetime.longBlocksAfterReadyMs)
      ? lifetime.longBlocksAfterReadyMs
          .filter((lagMs): lagMs is number => typeof lagMs === "number" && Number.isFinite(lagMs))
          .slice(0, 16)
      : [],
    openLateSteps: Array.isArray(lifetime.openLateSteps)
      ? lifetime.openLateSteps.filter((step): step is string => typeof step === "string").slice(0, 8)
      : [],
  };
}

/**
 * The ERROR line for a probable liveness kill, in the shape of the systemd
 * watchdog's (`formatWatchdogRestartLogLine`): the cause first, then the
 * evidence, then where to look.
 */
export function formatLivenessKillLogLine(stop: RecordedStop, shortLifetimesInWindow: number): string {
  const steps =
    stop.openLateSteps.length > 0 ? `with ${stop.openLateSteps.join(", ")} open` : "with no late boot step open";
  const longest = stop.longBlocksAfterReadyMs.length > 0 ? Math.max(...stop.longBlocksAfterReadyMs) : null;
  const ready = stop.readyForMs !== null ? ` and ${Math.round(stop.readyForMs / 1000)}s after readiness` : "";
  const after =
    stop.worstRecentBlockAgoMs !== null
      ? `, ${Math.round(stop.worstRecentBlockAgoMs / 1000)}s after the worst block`
      : "";
  return (
    `gateway restarted after a probable liveness kill: the event loop was blocked for ` +
    `${Math.round(LIVENESS_KILL_BLOCK_MS / 1000)}s or more ${stop.longBlocksAfterReadyMs.length} time(s) after readiness ` +
    `(longest ${longest ?? "?"}ms) ${steps}; ` +
    `the previous lifetime got SIGTERM ${Math.round(stop.uptimeMs / 1000)}s after it started${ready}${after}; ` +
    `${shortLifetimesInWindow} short lifetime(s) in the last ${Math.round(BREAKER_WINDOW_MS / 60_000)} minutes. ` +
    `Look for the last "[event-loop] blocked" lines before the stop.`
  );
}

function emitChange(): void {
  for (const subscriber of sharedState.subscribers) {
    try {
      subscriber({ ...sharedState.status });
    } catch (err) {
      log.warn(`safe-mode subscriber failed: ${String(err)}`);
    }
  }
}

/**
 * Evaluate once at boot, BEFORE initSubagentRegistry (the earliest
 * auto-resume producer) and BEFORE startResourceMonitor (whose first tick
 * overwrites the marker evidence). Never throws.
 */
export function evaluateBootSafeMode(opts?: {
  cfg?: PlayerOneConfig;
  nowMs?: number;
  stateDir?: string;
  /** Where the probable-liveness-kill line goes; tests only. */
  livenessLogger?: Pick<SubsystemLogger, "error">;
}): SafeModeStatus {
  // Every gateway start begins a lifetime (#64): the first at the process's
  // own start, a later one at the in-process restart that runs this again.
  sharedState.lifetimeStartUptimeMs = sharedState.lifetimeStartUptimeMs === null ? 0 : processUptimeMs();
  try {
    const nowMs = opts?.nowMs ?? Date.now();
    const dir = markerDir(opts?.stateDir);
    const resolved = resolveSafeModeConfig(opts?.cfg);
    const sentinelPath = path.join(dir, CLEAN_SHUTDOWN_FILENAME);
    const historyPath = path.join(dir, BOOT_HISTORY_FILENAME);
    sharedState.historyPath = historyPath;

    // Consume the sentinel: this lifetime runs "dirty" until its own
    // deliberate exit writes a fresh one.
    sharedState.stopIntent = null;
    const rawSentinel = readJsonFile<{ v: 1; atMs: number; reason?: unknown; lifetime?: unknown }>(sentinelPath);
    try {
      fs.unlinkSync(sentinelPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
        // A wedged sentinel (EPERM/EROFS) would mark every future crash as
        // clean — make it visible, though we still proceed fail-open.
        log.warn(`clean-shutdown sentinel unlink failed: ${String(err)}`);
      }
    }

    const marker = readJsonFile<ResourceSnapshot>(path.join(dir, PRESSURE_MARKER_FILENAME));
    // A sentinel is only proof of a deliberate exit for THIS death if the
    // marker does not post-date it well beyond a graceful drain window: a
    // fresher pressured marker means the process demonstrably ran again
    // after the "clean" stop without consuming the sentinel.
    const sentinel =
      rawSentinel &&
      marker &&
      typeof rawSentinel.atMs === "number" &&
      marker.atMs > rawSentinel.atMs + SENTINEL_GRACE_MS
        ? null
        : rawSentinel;
    const markerAgeMs = marker ? nowMs - marker.atMs : null;
    const liveMarkerPressured = marker?.v === 1 && (marker.state === "high" || marker.state === "critical");
    const peak = marker?.recentPressurePeak;
    const peakPressured = peak?.state === "high" || peak?.state === "critical";
    const pressureAtMs = liveMarkerPressured ? marker?.atMs : peakPressured ? peak?.atMs : null;
    const pressureAgeMs = typeof pressureAtMs === "number" ? nowMs - pressureAtMs : null;
    const markerFresh = markerAgeMs !== null && markerAgeMs >= 0 && markerAgeMs <= PROBABLE_OOM_WINDOW_MS;
    const pressureFresh = pressureAgeMs !== null && pressureAgeMs >= 0 && pressureAgeMs <= PROBABLE_OOM_WINDOW_MS;
    const markerPressured = liveMarkerPressured || peakPressured;
    // Dev laptops (no cgroup: the reader falls back to process RSS vs total
    // RAM) must never boot into safe mode.
    const inCgroup = marker?.cgroupMode === "v1" || marker?.cgroupMode === "v2";
    // TWO QUESTIONS, NOT ONE (#490). Being in a cgroup does not mean pressure is
    // measurable: a bare-metal install sits in a cgroup whose `memory.max` reads
    // "max", so `limitBytes` is null and a fraction has no denominator. "93% of
    // unlimited" is not a sentence. The old single `realCgroup` gate answered
    // both with one boolean, which is why the bare-metal case was never
    // distinguished. Separating them is the fix; do not merge them again.
    const canMeasurePressure =
      inCgroup && typeof marker?.memory?.limitBytes === "number" && marker.memory.limitBytes > 0;

    // The kernel's own kill counter. A FACT, not an inference: it needs no
    // limit and no denominator, it counts kills the kernel actually performed
    // in this cgroup, and it survives the process that died. Where it is
    // readable and non-zero the cause is attributable in BOTH environments.
    const oomKills = marker?.memory?.oomKillCount;
    const kernelSaysKilled = typeof oomKills === "number" && oomKills > 0;

    // Sampled pressure is only admissible where a limit exists to be a
    // fraction of.
    const sampledPressure = canMeasurePressure && markerFresh && pressureFresh && markerPressured;
    const probableOom = !sentinel && (kernelSaysKilled || Boolean(sampledPressure));

    // Why we could not say, when we could not. "unknown" with no reason is the
    // silence this whole issue is about; naming the counter that was missing is
    // a diagnosis someone can act on.
    const unknownReason = ((): string | null => {
      if (sentinel || probableOom) {
        return null;
      }
      if (!marker) {
        return "no pressure marker from the previous run";
      }
      if (!inCgroup) {
        return `no cgroup (cgroupMode=${marker.cgroupMode ?? "unknown"}), so container memory is not measurable`;
      }
      if (typeof oomKills !== "number" && !canMeasurePressure) {
        return "memory.events oom_kill unreadable and memory.max reported no limit, so neither a kill count nor a usable fraction was available";
      }
      if (typeof oomKills !== "number") {
        return "memory.events oom_kill unreadable";
      }
      if (!canMeasurePressure) {
        return "memory.max reported no limit, so a pressure fraction has no denominator";
      }
      if (!markerFresh) {
        return "the pressure marker was too old to attribute to this boot";
      }
      // A calm-looking fraction from a sampler that had stopped sampling is not
      // evidence of calm (#570). The marker carries both halves; say which one
      // this is rather than reporting the fraction as though it were watched.
      const expected = marker.sampleIntervalMs;
      const observed = marker.observedIntervalMs;
      if (
        typeof expected === "number" &&
        expected > 0 &&
        typeof observed === "number" &&
        observed > expected * STARVED_SAMPLER_FACTOR
      ) {
        return `the sampler had starved: last gap ${Math.round(observed / 1000)}s on a ${Math.round(expected / 1000)}s cadence, so a low reading means unwatched, not calm`;
      }
      return "the kernel reported no kills and sampled pressure never reached high";
    })();

    const responsibleCommands = Array.from(
      new Map(
        (marker?.topProcesses ?? [])
          .filter((process) => process.owner?.sessionKey && process.owner.command)
          .map((process) => [
            process.owner!.sessionKey,
            {
              sessionKey: process.owner!.sessionKey,
              command: process.owner!.command,
              processName: process.name,
              rssBytes: process.rssBytes,
            },
          ]),
      ).values(),
    ).slice(0, 5);

    const history = readJsonFile<BootHistoryFile>(historyPath) ?? { v: 1, boots: [], lock: null };
    const boots = Array.isArray(history.boots) ? history.boots : [];
    const bootId = randomUUID();
    const inWindow = (b: BootHistoryEntry | null | undefined): boolean =>
      typeof b?.atMs === "number" && nowMs - b.atMs >= 0 && nowMs - b.atMs <= BREAKER_WINDOW_MS;

    // #64: a SIGTERM is a deliberate stop to the run loop, which is why it
    // writes the sentinel, but a Kubernetes liveness kill is a SIGTERM too, so
    // the 2026-10-14 loop's restarts read as clean stops. The lifetime the
    // run loop recorded tells them apart: a short one in a pod that ended in
    // a SIGTERM after readiness, with long blocks after readiness that can
    // account for three failed probes. Each condition rules out a stop the
    // probe cannot have sent: off Kubernetes nothing sends a liveness
    // SIGTERM, and before readiness the liveness probe has not started (the
    // startup probe needs `/health` to answer ready first). An older sentinel
    // has no lifetime and stays clean.
    const prevStop = sentinel ? readRecordedStop(rawSentinel) : null;
    const probableLivenessKill =
      prevStop !== null &&
      prevStop.kubernetes &&
      prevStop.reason.endsWith(":SIGTERM") &&
      prevStop.uptimeMs < SHORT_LIFETIME_MS &&
      prevStop.readinessPublished &&
      blocksExplainLivenessKill(prevStop.longBlocksAfterReadyMs);
    const bootCause: BootCause = probableLivenessKill
      ? "probable-liveness-kill"
      : sentinel
        ? "clean"
        : probableOom
          ? "probable-oom"
          : "unknown";
    // How long the previous lifetime lasted: its own uptime when its stop
    // recorded one, otherwise at most the time since the boot before this one
    // was classified, which bounds a crash from above. Unknown when that boot
    // has aged out of the history, which is never a short lifetime.
    const lastBootAtMs = boots
      .filter(inWindow)
      .reduce<number | null>((latest, b) => Math.max(latest ?? 0, b.atMs), null);
    const prevLifetimeMs = prevStop?.uptimeMs ?? (lastBootAtMs !== null ? nowMs - lastBootAtMs : null);
    const shortLived = prevLifetimeMs !== null ? prevLifetimeMs < SHORT_LIFETIME_MS : undefined;
    const shortLifetimesInWindow =
      boots.filter((b) => b?.shortLived === true && inWindow(b)).length + (shortLived ? 1 : 0);
    // Both-side bounded: future-dated entries (clock skew) must not pre-arm
    // the operator-clear-only lock.
    const oomBootsInWindow = boots.filter((b) => b?.probableOom && inWindow(b)).length + (probableOom ? 1 : 0);

    // Breaker: repeated probable-OOM boots lock safe mode until an operator
    // clears it (or the config kill switch does). A corrupt/missing history
    // file reads as no lock — fail open.
    let lock = history.lock && typeof history.lock.atMs === "number" ? history.lock : null;
    if (resolved.enabled && probableOom && !lock && oomBootsInWindow >= BREAKER_BOOTS) {
      lock = {
        atMs: nowMs,
        count: oomBootsInWindow,
        reason: `${oomBootsInWindow} probable-OOM boots within ${Math.round(BREAKER_WINDOW_MS / 60_000)} minutes`,
      };
    }
    if (!resolved.enabled) {
      lock = null;
    }

    const active = resolved.enabled && (probableOom || lock !== null);
    const status: SafeModeStatus = {
      active,
      locked: lock !== null,
      cause: lock !== null ? "breaker-locked" : probableOom ? "probable-oom" : null,
      sinceMs: active ? nowMs : null,
      expiresAtMs: active && lock === null ? nowMs + resolved.holdMinutes * 60_000 : null,
      probableOomBootsInWindow: oomBootsInWindow,
      ...(unknownReason ? { unknownReason } : {}),
      prevMarker: marker
        ? {
            atMs: marker.atMs,
            state: marker.state,
            fraction: marker.memory?.fraction ?? null,
            ...(marker.recentPressurePeak
              ? {
                  recentPeak: {
                    atMs: marker.recentPressurePeak.atMs,
                    state: marker.recentPressurePeak.state,
                    fraction: marker.recentPressurePeak.fraction,
                  },
                }
              : {}),
          }
        : null,
      responsibleCommands,
    };
    sharedState.status = status;

    const entry: BootHistoryEntry = {
      bootId,
      atMs: nowMs,
      probableOom,
      ...(marker ? { markerState: marker.state, markerAtMs: marker.atMs } : {}),
      safeMode: active,
      cause: bootCause,
      ...(shortLived !== undefined ? { shortLived } : {}),
      ...(prevStop ? { prevStop } : {}),
    };
    try {
      // Prune by AGE first (keep everything inside the breaker window), then
      // cap: a burst of interleaved clean restarts must not evict in-window
      // probable-OOM entries and undercount the breaker.
      const kept = boots.filter(inWindow);
      writeJsonFileSync(historyPath, {
        v: 1,
        boots: [...kept, entry].slice(-BOOT_HISTORY_CAP),
        lock,
      } satisfies BootHistoryFile);
    } catch (err) {
      log.warn(`boot-history write failed: ${String(err)}`);
    }

    // Visibility only (the store is fail-open on the very disk incidents
    // this feature handles — never authority).
    try {
      recordResourceEvent("boot-classified", {
        bootId,
        cause: bootCause,
        // What the classification rested on, so a later reader can tell an
        // attributed restart from a guessed one (#490).
        attributedBy: probableLivenessKill
          ? "sigterm-after-block"
          : kernelSaysKilled
            ? "kernel-oom-kill"
            : sampledPressure
              ? "sampled-pressure"
              : null,
        ...(unknownReason ? { unknownReason } : {}),
        safeMode: active,
        locked: status.locked,
        oomBootsInWindow,
        shortLifetimesInWindow,
        ...(prevStop ? { prevStop } : {}),
        prevMarker: status.prevMarker,
      });
      if (active) {
        recordResourceEvent("safe-mode", {
          action: status.locked ? "locked" : "entered",
          cause: status.cause,
          expiresAtMs: status.expiresAtMs,
          oomBootsInWindow,
        });
      }
    } catch (err) {
      log.warn(`safe-mode boot events dropped: ${String(err)}`);
    }

    if (probableLivenessKill && prevStop) {
      (opts?.livenessLogger ?? livenessLog).error(formatLivenessKillLogLine(prevStop, shortLifetimesInWindow));
    }
    if (active) {
      log.warn(
        `SAFE MODE ${status.locked ? "LOCKED" : "engaged"}: ${status.cause} ` +
          `(marker ${status.prevMarker?.state ?? "none"}, ${oomBootsInWindow} OOM boot(s) in window); ` +
          `background auto-resume held${status.expiresAtMs ? ` until ${new Date(status.expiresAtMs).toISOString()}` : " until an operator clears it"}`,
      );
    }
    return { ...status };
  } catch (err) {
    // Fail open: any surprise here must degrade to a normal boot.
    log.warn(`safe-mode evaluation failed (booting normally): ${String(err)}`);
    sharedState.status = { ...INACTIVE };
    return { ...INACTIVE };
  }
}

/** Live check with the expiry applied — a wedged latch decays on its own. */
/**
 * Release a breaker lock once the process has run healthily for the amnesty
 * window. Evidence, not time alone: the process must have been UP that long
 * (a crash loop cannot fake this) and the live pressure marker must be fresh
 * and calm. Persisted like an operator clear so the next boot stays unlocked.
 */
function maybeAmnestyLockedSafeMode(nowMs: number): void {
  if (!sharedState.status.locked) {
    return;
  }
  if (processUptimeMs() < AMNESTY_LOCK_UPTIME_MS) {
    return;
  }
  if (nowMs - sharedState.lastAmnestyCheckMs < AMNESTY_CHECK_INTERVAL_MS) {
    return;
  }
  sharedState.lastAmnestyCheckMs = nowMs;
  if (!sharedState.historyPath) {
    return;
  }

  try {
    const dir = path.dirname(sharedState.historyPath);
    const marker = readJsonFile<ResourceSnapshot>(path.join(dir, PRESSURE_MARKER_FILENAME));
    const markerAge = marker ? nowMs - marker.atMs : null;
    const markerFresh = markerAge !== null && markerAge >= 0 && markerAge <= AMNESTY_MARKER_FRESH_MS;
    const calm = marker?.state === "ok" || marker?.state === "elevated";
    const peak = marker?.recentPressurePeak;
    const recentPeakPressured =
      (peak?.state === "high" || peak?.state === "critical") && nowMs - peak.atMs <= AMNESTY_LOCK_UPTIME_MS;
    if (!markerFresh || !calm || recentPeakPressured) {
      return;
    }

    const history =
      readJsonFile<BootHistoryFile>(sharedState.historyPath) ?? ({ v: 1, boots: [], lock: null } as BootHistoryFile);
    if (history.lock) {
      writeJsonFileSync(sharedState.historyPath, { ...history, lock: null });
    }
    releaseSafeMode("amnesty");
  } catch (err) {
    // Fail closed: an unreadable marker or history keeps the lock.
    log.warn(`safe-mode amnesty check failed (lock retained): ${String(err)}`);
  }
}

export function isSafeModeActive(nowMs = Date.now()): boolean {
  const status = sharedState.status;
  if (!status.active) {
    return false;
  }
  if (!status.locked && status.expiresAtMs !== null && nowMs >= status.expiresAtMs) {
    releaseSafeMode("expired");
    return false;
  }
  if (status.locked) {
    maybeAmnestyLockedSafeMode(nowMs);
    return sharedState.status.active;
  }
  return true;
}

export function getSafeModeStatus(nowMs = Date.now()): SafeModeStatus {
  isSafeModeActive(nowMs); // apply expiry decay
  return { ...sharedState.status };
}

/**
 * The single hook the governor consumes: while safe mode is active every
 * choke behaves as an ENFORCED halt regardless of resources.governor.mode
 * (the dark default must not neuter Phase 4). Null when inactive.
 */
export function getSafeModePostureFloor(nowMs = Date.now()): "halt" | null {
  return isSafeModeActive(nowMs) ? "halt" : null;
}

export function onSafeModeChange(cb: SafeModeSubscriber): () => void {
  sharedState.subscribers.add(cb);
  return () => {
    sharedState.subscribers.delete(cb);
  };
}

function releaseSafeMode(action: "expired" | "cleared" | "disabled" | "amnesty", by?: string): void {
  const was = sharedState.status;
  sharedState.status = {
    ...INACTIVE,
    probableOomBootsInWindow: was.probableOomBootsInWindow,
    prevMarker: was.prevMarker,
  };
  try {
    recordResourceEvent("safe-mode", { action, by, previousCause: was.cause });
  } catch {
    /* visibility only */
  }
  log.info(`safe mode released (${action}${by ? ` by ${by}` : ""})`);
  emitChange();
}

/**
 * Operator release: clears the hold AND the breaker lock (persisted), so the
 * next boot starts with a clean slate. Also the config kill-switch target.
 */
export function clearSafeMode(opts: { by: string }): { cleared: boolean } {
  const wasActive = sharedState.status.active;
  if (sharedState.historyPath) {
    try {
      const history =
        readJsonFile<BootHistoryFile>(sharedState.historyPath) ?? ({ v: 1, boots: [], lock: null } as BootHistoryFile);
      if (history.lock) {
        writeJsonFileSync(sharedState.historyPath, { ...history, lock: null });
      }
    } catch (err) {
      log.warn(`breaker lock clear failed (in-memory release still applies): ${String(err)}`);
    }
  }
  if (wasActive) {
    releaseSafeMode("cleared", opts.by);
  }
  return { cleared: wasActive };
}

/** Hot-reload seam: the kill switch must release even mid-hold. */
export function updateSafeModeConfig(cfg: PlayerOneConfig): void {
  const resolved = resolveSafeModeConfig(cfg);
  if (!resolved.enabled && sharedState.status.active) {
    clearSafeMode({ by: "config" });
  }
}

export function resetSafeModeForTests(): void {
  sharedState.status = { ...INACTIVE };
  sharedState.subscribers.clear();
  sharedState.historyPath = null;
  sharedState.lastAmnestyCheckMs = 0;
  sharedState.uptimeMsForTests = null;
  sharedState.stopIntent = null;
  sharedState.lifetimeStartUptimeMs = null;
}

export function setSafeModeUptimeForTests(uptimeMs: number | null): void {
  sharedState.uptimeMsForTests = uptimeMs;
}

export function setSafeModeForTests(status: Partial<SafeModeStatus> & { active: boolean }): void {
  sharedState.status = { ...INACTIVE, ...status };
}
