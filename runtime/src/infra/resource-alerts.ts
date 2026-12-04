import type { PressureState } from "./resource-pressure.js";

/**
 * Alert decision logic for resource pressure (#138 Phase 2).
 *
 * Pure state machine: feed it every pressure update, it returns the alert
 * actions to fire NOW. All delivery (operator channel, transcript entries,
 * open-chat) happens in the callers; this module only answers "should this
 * alert fire?", enforcing episode semantics so a flapping boundary can never
 * spam anyone:
 *
 * - An EPISODE starts when pressure leaves ok and ends after pressure has
 *   been continuously ok for EPISODE_RESET_MS.
 * - Each alert (kind + level) fires at most once per episode, on first entry
 *   to that level.
 * - A cross-episode cooldown additionally suppresses repeats of the same
 *   alert within cooldownMs, so back-to-back episodes do not double-fire.
 * - open-chat fires on entering critical, or when high has persisted for
 *   HIGH_PERSIST_MS without recovering.
 */

export type AlertTier = "fyi" | "normal" | "critical";
type AlertLevel = Exclude<PressureState, "ok">;

export interface ResourceAlertTrackerOptions {
  cooldownMs?: number;
  /** Ignore notifications and open-chat escalation below this level. */
  minimumLevel?: AlertLevel;
}

export interface AlertAction {
  kind: "notify" | "open-chat" | "recovered";
  level: PressureState;
  tier: AlertTier;
  /** Monotonic per-process episode counter, for logging/dedupe downstream. */
  episodeId: number;
  /** True when this open-chat fired because high persisted, not critical. */
  persistedHigh?: boolean;
}

export const EPISODE_RESET_MS = 10 * 60 * 1000;
export const HIGH_PERSIST_MS = 5 * 60 * 1000;
export const DEFAULT_ALERT_COOLDOWN_MS = 30 * 60 * 1000;

export function tierForLevel(level: PressureState): AlertTier {
  switch (level) {
    case "critical":
      return "critical";
    case "high":
      return "normal";
    default:
      return "fyi";
  }
}

const LEVEL_ORDER: readonly PressureState[] = ["ok", "elevated", "high", "critical"];

function levelIndex(state: PressureState): number {
  return LEVEL_ORDER.indexOf(state);
}

export class ResourceAlertTracker {
  private episodeId = 0;
  private episodeActive = false;
  private okSinceMs: number | null = null;
  private highSinceMs: number | null = null;
  private firedThisEpisode = new Set<string>();
  private deliveredThisEpisode = false;
  private lastFiredMs = new Map<string, number>();
  private belowHighSinceMs: number | null = null;
  private readonly cooldownMs: number;
  private readonly minimumLevelIndex: number;

  constructor(opts: ResourceAlertTrackerOptions = {}) {
    this.cooldownMs = opts.cooldownMs ?? DEFAULT_ALERT_COOLDOWN_MS;
    this.minimumLevelIndex = levelIndex(opts.minimumLevel ?? "elevated");
  }

  get currentEpisodeId(): number {
    return this.episodeActive ? this.episodeId : 0;
  }

  update(state: PressureState, atMs: number): AlertAction[] {
    const actions: AlertAction[] = [];

    if (state === "ok") {
      if (this.okSinceMs === null) {
        this.okSinceMs = atMs;
      }
      // ok time also counts towards the below-high re-arm window (an episode
      // alternating ok/elevated must still re-arm the serious alerts).
      if (this.belowHighSinceMs === null) {
        this.belowHighSinceMs = atMs;
      }
      this.rearmSeriousAlertsIfDue(atMs);
      if (this.episodeActive && atMs - this.okSinceMs >= EPISODE_RESET_MS) {
        this.episodeActive = false;
        this.firedThisEpisode.clear();
        this.belowHighSinceMs = null;
        // One "all clear" per episode, and only if the episode actually said
        // something (a cooldown-suppressed episode ends silently too).
        if (this.deliveredThisEpisode) {
          actions.push({ kind: "recovered", level: "ok", tier: "fyi", episodeId: this.episodeId });
        }
        this.deliveredThisEpisode = false;
      }
      this.highSinceMs = null;
      return actions;
    }

    this.okSinceMs = null;
    if (!this.episodeActive) {
      this.episodeActive = true;
      this.episodeId += 1;
      this.firedThisEpisode.clear();
    }

    // Notify once per level per episode. Entering a level also covers the
    // levels below it (a straight jump to critical should not later fire an
    // elevated notify on the way down); covered levels are marked for the
    // episode but do not start a cross-episode cooldown, since nothing was
    // actually delivered for them.
    for (const level of ["elevated", "high", "critical"] as const) {
      if (levelIndex(level) < this.minimumLevelIndex) {
        continue;
      }
      if (levelIndex(state) >= levelIndex(level)) {
        if (level === state) {
          if (this.fire(`notify:${level}`, atMs)) {
            actions.push({
              kind: "notify",
              level,
              tier: tierForLevel(level),
              episodeId: this.episodeId,
            });
          }
        } else {
          this.firedThisEpisode.add(`notify:${level}`);
        }
      }
    }

    // Track persistence of high for the delayed open-chat, and RE-ARM the
    // serious alerts once the state has stayed below the serious threshold for
    // the reset window while the episode is still alive. Without this, a
    // tenant whose baseline sits above the elevated threshold (or at high for
    // critical-only disk alerts) lives in one endless episode and a second
    // critical spike would be silenced forever.
    const rearmThresholdIndex = Math.max(levelIndex("high"), this.minimumLevelIndex);
    if (levelIndex(state) >= levelIndex("high")) {
      if (this.highSinceMs === null) {
        this.highSinceMs = atMs;
      }
    } else {
      this.highSinceMs = null;
    }
    if (levelIndex(state) >= rearmThresholdIndex) {
      this.belowHighSinceMs = null;
    } else {
      if (this.belowHighSinceMs === null) {
        this.belowHighSinceMs = atMs;
      }
      this.rearmSeriousAlertsIfDue(atMs);
    }

    const criticalNow = state === "critical";
    const persistedHigh =
      levelIndex("high") >= this.minimumLevelIndex &&
      state === "high" &&
      this.highSinceMs !== null &&
      atMs - this.highSinceMs >= HIGH_PERSIST_MS;
    if (criticalNow || persistedHigh) {
      // The open-chat reaction is the OOM safety mechanism: it is exempt
      // from the cross-episode cooldown (once per episode still applies).
      // An OOM loop re-enters critical fast; a deaf 30-minute window there
      // is exactly the failure this feature exists to prevent.
      if (this.fire("open-chat", atMs, { ignoreCooldown: true })) {
        // The open-chat delivery path carries its own critical notification,
        // so a generic critical notify from the same tick would be a
        // duplicate; drop it. (When open-chat is cooldown-suppressed the
        // notify stays -- it is then the only critical signal.)
        const duplicateNotify = actions.findIndex((a) => a.kind === "notify" && a.level === "critical");
        if (duplicateNotify !== -1) {
          actions.splice(duplicateNotify, 1);
        }
        actions.push({
          kind: "open-chat",
          level: state,
          tier: "critical",
          episodeId: this.episodeId,
          persistedHigh: !criticalNow,
        });
      }
    }

    if (actions.length > 0) {
      this.deliveredThisEpisode = true;
    }
    return actions;
  }

  private rearmSeriousAlertsIfDue(atMs: number): void {
    if (this.belowHighSinceMs !== null && atMs - this.belowHighSinceMs >= EPISODE_RESET_MS) {
      this.firedThisEpisode.delete("notify:high");
      this.firedThisEpisode.delete("notify:critical");
      this.firedThisEpisode.delete("open-chat");
    }
  }

  /** Marks the alert fired if allowed; returns whether it fired. */
  private fire(key: string, atMs: number, opts?: { ignoreCooldown?: boolean }): boolean {
    if (this.firedThisEpisode.has(key)) {
      return false;
    }
    const last = this.lastFiredMs.get(key);
    if (!opts?.ignoreCooldown && last !== undefined && atMs - last < this.cooldownMs) {
      // Cooldown across episodes: emit nothing, but do NOT mark the episode.
      // The check re-runs each sample, so an episode that outlives the
      // cooldown alerts as soon as the cooldown expires instead of staying
      // silent for its whole lifetime.
      return false;
    }
    this.firedThisEpisode.add(key);
    this.lastFiredMs.set(key, atMs);
    return true;
  }
}
