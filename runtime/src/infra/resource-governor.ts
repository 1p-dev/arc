import type { PlayerOneConfig } from "../config/config.js";
import { loadConfig } from "../config/config.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { redrainAllLanes, setLaneWidthGovernor } from "../process/command-queue.js";
import { CommandLane } from "../process/lanes.js";
import { oneLimitBackgroundCap } from "../process/turn-budget.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { joinPressureStates } from "./resource-cpu.js";
import {
  getResourceMonitorSnapshot,
  isResourceSnapshotStale,
  onResourcePressureChange,
  type ResourceSnapshot,
} from "./resource-monitor.js";
import type { PressureState } from "./resource-pressure.js";
import { getSafeModePostureFloor, onSafeModeChange } from "./resource-safe-mode.js";
import { recordResourceEvent } from "./resource-store.js";

const log = createSubsystemLogger("resource-governor");

/**
 * The load governor (#138 Phase 3): turns the monitor's pressure state into a
 * POSTURE that mechanically slows background work at existing choke points —
 * lane concurrency, subagent spawn admission, orchestrator claims/resumes,
 * worker spawn pacing and cron deferral. Interactive work is never touched.
 *
 * Non-negotiables, enforced here rather than at the call sites:
 *  - FAIL OPEN: a missing or stale snapshot means posture "normal" and every
 *    decision allows. The staleness check runs inside EVERY decision, so a
 *    dead sampler can never leave the platform latched in a throttled state.
 *  - KILL SWITCH: `resources.governor.enabled: false` returns the governor to
 *    "normal" on the next decision and the next reconcile tick.
 *  - GUARD EXEMPTION: the resource-guard chat (Phase 2's rescue mechanism) is
 *    exempt from admission decisions by idempotency-key and session-key shape.
 *  - VISIBILITY: every posture change is recorded as a history event and
 *    emitted to subscribers (transcript card + UI broadcast are wired
 *    runtime-side); the first restricted decision per choke per posture
 *    stretch is recorded too.
 *
 * Enforces by default. `resources.governor.mode: "dark"` remains available
 * as an explicit observe-only override.
 */

export type GovernorPosture = "normal" | "conserve" | "shed" | "halt";
export type GovernorMode = "dark" | "enforce";

export type GovernorChoke = "subagent-spawn" | "job-claim" | "job-resume" | "worker-pacing" | "cron";

export interface ResolvedGovernorConfig {
  enabled: boolean;
  mode: GovernorMode;
}

export interface GovernorCheckContext {
  /** Target session key (the child being spawned, the job session, ...). */
  sessionKey?: string;
  /** Request idempotency key when one exists at the choke point. */
  idempotencyKey?: string;
  /** The session asking for the work (spawn requester). */
  requesterSessionKey?: string;
}

export interface GovernorGateDecision {
  /** False only in enforce mode with an active restriction. */
  allow: boolean;
  /** True whenever the posture restricts this choke, even in dark mode. */
  wouldDeny: boolean;
  posture: GovernorPosture;
  mode: GovernorMode;
  /**
   * Self-contained human text with current numbers AND the retry hint —
   * several callers only ever see Error.message, so structured fields must
   * not be the only carrier.
   */
  reason?: string;
  retryAfterMs?: number;
}

export interface GovernorPostureChangeEvent {
  atMs: number;
  posture: GovernorPosture;
  previous: GovernorPosture;
  pressureState: PressureState | null;
  mode: GovernorMode;
  /** True when the change came from stale-snapshot decay, not a sample. */
  stale: boolean;
  /** Why the event fired — drives honest card wording. */
  cause: "pressure" | "stale" | "disabled" | "mode-change" | "safe-mode";
  snapshot: ResourceSnapshot | null;
  /** Human-readable summary of what is (or would be) restricted. */
  restrictions: string[];
}

export interface GovernorStatus {
  enabled: boolean;
  mode: GovernorMode;
  posture: GovernorPosture;
  pressureState: PressureState | null;
  stale: boolean;
  sinceMs: number | null;
  restrictions: string[];
  /** Restricted decisions observed since the last posture change. */
  decisions: Record<string, number>;
}

const POSTURE_RANK: Record<GovernorPosture, number> = {
  normal: 0,
  conserve: 1,
  shed: 2,
  halt: 3,
};

/** Global lanes the governor may narrow. Everything else is exempt:
 *  "main" is interactive, "nested" holds inner ops of already-running work
 *  (narrowing it wedges running cron jobs), session/probe lanes are width-1
 *  serialization lanes. */
const GOVERNED_LANES = new Set<string>([CommandLane.Subagent, CommandLane.Cron, CommandLane.Engram, CommandLane.Open]);

/** The subagent lane by name, for comparing with a lane string. */
const SUBAGENT_LANE: string = CommandLane.Subagent;

/** Minimum spacing between worker spawns while conserving. */
const WORKER_PACING_INTERVAL_MS = 15_000;

/** Retry hint for hard denials at shed/halt. */
const DENIAL_RETRY_MS = 30_000;

/** Reconcile cadence: catches stale-snapshot decay and missed edges. */
const RECONCILE_INTERVAL_MS = 20_000;

export function resolveGovernorConfig(cfg?: PlayerOneConfig): ResolvedGovernorConfig {
  const resources = (cfg as { resources?: Record<string, unknown> } | undefined)?.resources ?? {};
  const raw = (resources.governor ?? {}) as Record<string, unknown>;
  return {
    enabled: raw.enabled !== false,
    mode: raw.mode === "dark" ? "dark" : "enforce",
  };
}

// ── Shared module state ─────────────────────────────────────────────────────
// Decision functions are called from RPC handlers, the command queue, the
// agent method handler, cron wiring and the plugin-sdk seam; all of them read
// through this globalThis singleton (resource-monitor pattern) so every
// bundled entry/chunk shares one posture.

const RESOURCE_GOVERNOR_STATE_KEY = Symbol.for("player-one.resourceGovernorState");

type PostureSubscriber = (event: GovernorPostureChangeEvent) => void;

const sharedState = resolveGlobalSingleton(RESOURCE_GOVERNOR_STATE_KEY, () => ({
  resolved: null as ResolvedGovernorConfig | null,
  lastPosture: "normal" as GovernorPosture,
  lastMode: "dark" as GovernorMode,
  /** Whether the last-seen stretch was driven by the safe-mode floor, so the
   *  RELEASE transition can be labelled honestly (not "pressure cleared"). */
  lastFloor: false,
  postureSinceMs: null as number | null,
  postureSubscribers: new Set<PostureSubscriber>(),
  /** choke (or "lane:<name>") -> restricted decisions this posture stretch. */
  decisionCounts: new Map<string, number>(),
  /** chokes already recorded as a history event this posture stretch. */
  notedDecisions: new Set<string>(),
  /**
   * Last ALLOWED worker-pacing check, updated in both modes: enforce
   * consumes it as the pacing slot; dark mode reads it so would-pace
   * decisions are observable during a soak.
   */
  lastWorkerSpawnCheckMs: 0,
  /** Cleanup for a previously started governor (in-process restarts). */
  activeCleanup: null as (() => void) | null,
}));

function activeConfig(): ResolvedGovernorConfig {
  // Never started (tests, older callers): behave as disabled — fail open.
  return sharedState.resolved ?? { enabled: false, mode: "dark" };
}

function postureForPressure(state: PressureState): GovernorPosture {
  switch (state) {
    case "critical":
      return "halt";
    case "high":
      return "shed";
    case "elevated":
      return "conserve";
    default:
      return "normal";
  }
}

/**
 * Compute the current posture from the live snapshot. The staleness check is
 * deliberately inside this function so it runs on EVERY decision: a wedged
 * or disabled sampler decays to "normal" (fail open), never latches.
 *
 * The safe-mode floor (#138 Phase 4) is evaluated FIRST and independently of
 * the governor config and the snapshot: it engages during early boot when
 * the snapshot is null (which would otherwise fail open to normal), and it
 * must hold even when the governor is disabled or in dark mode. Its own
 * wall-clock expiry keeps it fail-open.
 */
export function getGovernorPosture(nowMs = Date.now()): {
  posture: GovernorPosture;
  pressureState: PressureState | null;
  stale: boolean;
  snapshot: ResourceSnapshot | null;
} {
  const snapshot = getResourceMonitorSnapshot();
  const stale = isResourceSnapshotStale(snapshot, nowMs);
  const floor = getSafeModePostureFloor(nowMs);
  if (floor) {
    return { posture: floor, pressureState: snapshot?.state ?? null, stale, snapshot };
  }
  const cfg = activeConfig();
  if (!cfg.enabled || !snapshot || stale) {
    return { posture: "normal", pressureState: snapshot?.state ?? null, stale, snapshot };
  }
  // Posture rides the worst of memory and CPU (#223). Memory alone drove
  // this before, which is how a 94%-CPU/72%-throttled storm classified as
  // "ok" for its whole duration.
  const joined = joinPressureStates(snapshot.state, snapshot.cpu?.state);
  return {
    posture: postureForPressure(joined),
    pressureState: joined,
    stale: false,
    snapshot,
  };
}

function mib(bytes: number | null | undefined): string {
  return typeof bytes === "number" && Number.isFinite(bytes) ? `${Math.round(bytes / (1024 * 1024))} MiB` : "unknown";
}

function pressureLine(snapshot: ResourceSnapshot | null): string {
  if (!snapshot) {
    return "memory pressure";
  }
  // Denials must state the true cause (#223): when CPU pressure outranks
  // memory, a memory-worded line would name numbers that look healthy.
  const cpuState = snapshot.cpu?.state;
  if (cpuState && cpuState !== "ok" && joinPressureStates(snapshot.state, cpuState) === cpuState) {
    const throttled =
      typeof snapshot.cpu.throttledPercent === "number" ? ` ${Math.round(snapshot.cpu.throttledPercent)}%` : "";
    return `cpu ${cpuState}: throttled${throttled} of the last minute`;
  }
  const pct = typeof snapshot.memory.fraction === "number" ? `, ${Math.round(snapshot.memory.fraction * 100)}%` : "";
  return `memory ${snapshot.state}: ${mib(snapshot.memory.workingSetBytes)} of ${mib(
    snapshot.memory.limitBytes,
  )}${pct}`;
}

function restrictionsForPosture(posture: GovernorPosture): string[] {
  switch (posture) {
    case "conserve":
      return ["background lanes halved", "worker spawns paced"];
    case "shed":
    case "halt":
      return [
        "background lanes narrowed to 1",
        "new background spawns paused",
        "job claims and resumes held",
        "recurring cron runs deferred",
      ];
    default:
      return [];
  }
}

/** The Phase 2 rescue chat must never be throttled by the governor. */
function isResourceGuardWork(ctx?: GovernorCheckContext): boolean {
  if (!ctx) {
    return false;
  }
  if (ctx.idempotencyKey?.startsWith("resource-pressure-guard-")) {
    return true;
  }
  const guardKey = /:aa:pressure-[a-z0-9]+$/;
  return Boolean(
    (ctx.sessionKey && guardKey.test(ctx.sessionKey)) ||
    (ctx.requesterSessionKey && guardKey.test(ctx.requesterSessionKey)),
  );
}

function noteRestrictedDecision(
  key: string,
  posture: GovernorPosture,
  mode: GovernorMode,
  detail: Record<string, unknown>,
): void {
  sharedState.decisionCounts.set(key, (sharedState.decisionCounts.get(key) ?? 0) + 1);
  if (sharedState.notedDecisions.has(key)) {
    return;
  }
  sharedState.notedDecisions.add(key);
  try {
    recordResourceEvent("governor-decision", {
      choke: key,
      posture,
      mode,
      action: mode === "enforce" ? "restricted" : "would-restrict",
      ...detail,
    });
  } catch (err) {
    // Fail open: a store write error (disk full during the very incident
    // this feature handles) must never escape into a decision — the spawn
    // gate call sites have no catch of their own by design.
    log.warn(`governor decision event dropped: ${String(err)}`);
  }
}

/**
 * Lane-width hook for the command queue's pump loop. Must stay cheap and
 * allocation-free on the "no restriction" path — it runs per dispatch
 * iteration. Returns the configured width unless the posture narrows this
 * lane in enforce mode. Decisions are counted only when the narrowed width
 * actually withholds queued work (stats provided by the pump) — an idle
 * lane being narrower on paper restricts nothing.
 */
export function governLaneWidth(lane: string, configured: number, stats?: { queued: number; active: number }): number {
  const nowMs = Date.now();
  const floor = getSafeModePostureFloor(nowMs);
  const cfg = activeConfig();
  if ((!cfg.enabled && !floor) || !GOVERNED_LANES.has(lane)) {
    return configured;
  }
  const { posture, snapshot } = getGovernorPosture(nowMs);
  if (posture === "normal") {
    return configured;
  }
  const mode: GovernorMode = floor ? "enforce" : cfg.mode;
  // Under the one turn limit `subagent` is opened up and never binds, so it
  // is narrowed from the most background turns the limit lets run instead:
  // half of those at conserve, as half its old width was.
  const base = lane === SUBAGENT_LANE ? Math.min(configured, oneLimitBackgroundCap() ?? configured) : configured;
  const narrowed = posture === "conserve" ? Math.max(1, Math.ceil(base / 2)) : Math.min(base, 1);
  if (narrowed >= configured) {
    return configured;
  }
  if (stats && stats.queued > 0 && stats.active >= narrowed) {
    noteRestrictedDecision(`lane:${lane}`, posture, mode, {
      lane,
      configured,
      narrowed,
      memoryFraction: snapshot?.memory.fraction ?? null,
    });
  }
  return mode === "enforce" ? narrowed : configured;
}

/**
 * Admission decision for one choke point. Fail-open by construction: any
 * missing prerequisite (not started, disabled, stale snapshot) allows.
 */
export function checkGovernor(choke: GovernorChoke, ctx?: GovernorCheckContext): GovernorGateDecision {
  const cfg = activeConfig();
  const nowMs = Date.now();
  const floor = getSafeModePostureFloor(nowMs);
  const { posture, snapshot } = getGovernorPosture(nowMs);
  // Safe mode enforces regardless of the governor's own config: the dark
  // default (and even the governor kill switch) must not neuter Phase 4.
  const mode: GovernorMode = floor ? "enforce" : cfg.mode;
  const base: GovernorGateDecision = {
    allow: true,
    wouldDeny: false,
    posture,
    mode,
  };
  if (posture === "normal" || (!floor && !cfg.enabled)) {
    return base;
  }
  if (isResourceGuardWork(ctx)) {
    return base;
  }

  let restricted = false;
  let reason: string | undefined;
  let retryAfterMs: number | undefined;
  const line = floor
    ? "safe mode: this instance is recovering from a probable out-of-memory crash"
    : pressureLine(snapshot);

  switch (choke) {
    case "subagent-spawn":
      if (POSTURE_RANK[posture] >= POSTURE_RANK.shed) {
        restricted = true;
        retryAfterMs = DENIAL_RETRY_MS;
        reason =
          `${line}: the load governor is pausing new background spawns; ` +
          `retry in ~${Math.round(DENIAL_RETRY_MS / 1000)}s or wait for pressure to clear`;
      }
      break;
    case "job-claim":
      if (POSTURE_RANK[posture] >= POSTURE_RANK.shed) {
        restricted = true;
        retryAfterMs = DENIAL_RETRY_MS;
        reason =
          `${line}: the load governor is pausing new task claims; ` +
          `retry in ~${Math.round(DENIAL_RETRY_MS / 1000)}s or wait for pressure to clear`;
      }
      break;
    case "job-resume":
      if (POSTURE_RANK[posture] >= POSTURE_RANK.shed) {
        restricted = true;
        retryAfterMs = DENIAL_RETRY_MS;
        reason = `${line}: the load governor is holding job resumes until pressure clears`;
      }
      break;
    case "cron":
      if (POSTURE_RANK[posture] >= POSTURE_RANK.shed) {
        restricted = true;
        reason = `${line}: the load governor is deferring recurring cron runs`;
      }
      break;
    case "worker-pacing":
      if (POSTURE_RANK[posture] >= POSTURE_RANK.shed) {
        // At shed/halt the claim gate refuses every spawn anyway — deny hard
        // here instead of burning the pacing slot on doomed attempts.
        restricted = true;
        retryAfterMs = DENIAL_RETRY_MS;
        reason =
          `${line}: the load governor is pausing new worker spawns; ` +
          `retry in ~${Math.round(DENIAL_RETRY_MS / 1000)}s or wait for pressure to clear`;
      } else if (posture === "conserve") {
        const sinceLast = nowMs - sharedState.lastWorkerSpawnCheckMs;
        if (sinceLast < WORKER_PACING_INTERVAL_MS) {
          restricted = true;
          retryAfterMs = WORKER_PACING_INTERVAL_MS - sinceLast;
          reason =
            `${line}: the load governor is pacing worker spawns ` +
            `(min ${Math.round(WORKER_PACING_INTERVAL_MS / 1000)}s apart); ` +
            `retry in ~${Math.max(1, Math.round(retryAfterMs / 1000))}s`;
        } else {
          // Allowed check stamps the slot in BOTH modes: enforce consumes it
          // as the pace, dark mode needs it so would-pace decisions are
          // observable during a soak (behaviour is still identical — dark
          // always allows).
          sharedState.lastWorkerSpawnCheckMs = nowMs;
        }
      }
      break;
  }

  if (!restricted) {
    return base;
  }
  noteRestrictedDecision(choke, posture, mode, {
    sessionKey: ctx?.sessionKey,
    memoryFraction: snapshot?.memory.fraction ?? null,
    ...(floor ? { safeMode: true } : {}),
  });
  return {
    allow: mode !== "enforce",
    wouldDeny: true,
    posture,
    mode,
    reason,
    retryAfterMs,
  };
}

export function onGovernorPostureChange(cb: PostureSubscriber): () => void {
  sharedState.postureSubscribers.add(cb);
  return () => {
    sharedState.postureSubscribers.delete(cb);
  };
}

export function getResourceGovernorStatus(): GovernorStatus {
  const cfg = activeConfig();
  const nowMs = Date.now();
  const floor = getSafeModePostureFloor(nowMs);
  const { posture, pressureState, stale } = getGovernorPosture(nowMs);
  // Under the safe-mode floor the status reports enforce semantics so
  // consumers keyed on mode (the plugin recovery hold) engage too.
  return {
    enabled: floor ? true : cfg.enabled && sharedState.resolved !== null,
    mode: floor ? "enforce" : cfg.mode,
    posture,
    pressureState,
    stale,
    sinceMs: sharedState.postureSinceMs,
    restrictions: restrictionsForPosture(posture),
    decisions: Object.fromEntries(sharedState.decisionCounts),
  };
}

export function resetResourceGovernorForTests(): void {
  sharedState.activeCleanup?.();
  sharedState.resolved = null;
  sharedState.lastPosture = "normal";
  sharedState.lastMode = "dark";
  sharedState.lastFloor = false;
  sharedState.postureSinceMs = null;
  sharedState.postureSubscribers.clear();
  sharedState.decisionCounts.clear();
  sharedState.notedDecisions.clear();
  sharedState.lastWorkerSpawnCheckMs = 0;
}

// ── The runner ──────────────────────────────────────────────────────────────

export type ResourceGovernor = {
  stop: () => void;
  updateConfig: (cfg: PlayerOneConfig) => void;
};

export function startResourceGovernor(opts: { cfg?: PlayerOneConfig }): ResourceGovernor {
  // An in-process restart may start a second governor before the first one's
  // close handler ran; tear the old one down so timers and subscriptions
  // never double up.
  sharedState.activeCleanup?.();

  sharedState.resolved = resolveGovernorConfig(opts.cfg ?? safeLoadConfig());
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;

  const reconcile = (trigger: "pressure-change" | "timer" | "config") => {
    let event: GovernorPostureChangeEvent;
    let previousStretchDecisions: Record<string, number>;
    try {
      const nowMs = Date.now();
      const floor = getSafeModePostureFloor(nowMs);
      const { posture, pressureState, stale, snapshot } = getGovernorPosture(nowMs);
      const cfg = activeConfig();
      const effectiveMode: GovernorMode = floor ? "enforce" : cfg.mode;
      const previous = sharedState.lastPosture;
      const previousMode = sharedState.lastMode;
      // Keyed on (posture, mode): a dark<->enforce flip mid-stretch changes
      // what every decision means, so it must reset the counters and be
      // visible like any other transition. At normal posture the mode is
      // irrelevant (nothing restricted or observed) — track it silently so
      // boots and idle-time config edits stay quiet.
      if (posture === previous && (effectiveMode === previousMode || posture === "normal")) {
        sharedState.lastMode = effectiveMode;
        sharedState.lastFloor = Boolean(floor);
        return;
      }
      const floorReleased = sharedState.lastFloor && !floor && posture === "normal";
      const cause: GovernorPostureChangeEvent["cause"] =
        floor || floorReleased
          ? "safe-mode"
          : !cfg.enabled
            ? "disabled"
            : posture === previous
              ? "mode-change"
              : stale
                ? "stale"
                : "pressure";
      previousStretchDecisions = Object.fromEntries(sharedState.decisionCounts);
      sharedState.lastPosture = posture;
      sharedState.lastMode = effectiveMode;
      sharedState.lastFloor = Boolean(floor);
      sharedState.postureSinceMs = nowMs;
      sharedState.decisionCounts.clear();
      sharedState.notedDecisions.clear();
      log.info(
        `posture ${previous} -> ${posture} (${previousMode} -> ${effectiveMode}, cause ${cause}, trigger ${trigger})`,
      );
      event = {
        atMs: nowMs,
        posture,
        previous,
        pressureState,
        mode: effectiveMode,
        stale,
        cause,
        snapshot,
        restrictions: restrictionsForPosture(posture),
      };
    } catch (err) {
      // Fail open: a governor bug must never take the reconcile loop down.
      log.warn(`governor reconcile failed: ${String(err)}`);
      return;
    }
    // Side effects AFTER the state commit, each individually guarded: a
    // throwing store write must not swallow the lane re-drain or the
    // visibility fan-out (the next tick early-returns on unchanged state, so
    // a skipped effect would never re-run for this transition).
    try {
      recordResourceEvent("governor", {
        from: event.previous,
        to: event.posture,
        pressureState: event.pressureState,
        mode: event.mode,
        stale: event.stale,
        cause: event.cause,
        trigger,
        restrictions: event.restrictions,
        previousStretchDecisions,
        memoryFraction: event.snapshot?.memory.fraction ?? null,
      });
    } catch (err) {
      log.warn(`governor posture event dropped: ${String(err)}`);
    }
    for (const subscriber of sharedState.postureSubscribers) {
      try {
        subscriber(event);
      } catch (err) {
        log.warn(`posture subscriber failed: ${String(err)}`);
      }
    }
    try {
      // Loosening never self-propagates: the pump only runs on
      // enqueue/completion, so kick every lane. Harmless on tightening (the
      // pump re-checks the width per dispatch iteration).
      redrainAllLanes();
    } catch (err) {
      log.warn(`governor redrain failed: ${String(err)}`);
    }
  };

  const unsubscribePressure = onResourcePressureChange(() => reconcile("pressure-change"));
  // Safe-mode engage/release must reflect in posture immediately (its expiry
  // decay is otherwise only noticed by the slow timer below).
  const unsubscribeSafeMode = onSafeModeChange(() => reconcile("config"));
  setLaneWidthGovernor(governLaneWidth);

  // Slow safety loop: a dead sampler emits no pressure-change events, so
  // stale-snapshot decay back to "normal" (and its lane re-drain) needs a
  // heartbeat that does not depend on the monitor.
  timer = setInterval(() => reconcile("timer"), RECONCILE_INTERVAL_MS);
  timer.unref?.();

  const cleanup = () => {
    if (stopped) {
      return;
    }
    stopped = true;
    unsubscribePressure();
    unsubscribeSafeMode();
    setLaneWidthGovernor(null);
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (sharedState.activeCleanup === cleanup) {
      sharedState.activeCleanup = null;
    }
    // Release any narrowed lanes immediately rather than on the next enqueue.
    redrainAllLanes();
  };
  sharedState.activeCleanup = cleanup;

  // Surface a non-normal posture that already exists at start (e.g. governor
  // enabled by hot-reload while pressure is high).
  reconcile("config");

  return {
    stop: cleanup,
    updateConfig: (cfg: PlayerOneConfig) => {
      if (stopped) {
        return;
      }
      sharedState.resolved = resolveGovernorConfig(cfg);
      reconcile("config");
    },
  };
}

function safeLoadConfig(): PlayerOneConfig | undefined {
  try {
    return loadConfig();
  } catch {
    return undefined;
  }
}
