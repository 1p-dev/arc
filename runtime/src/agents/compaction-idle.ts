import type { CompactionSettingSource } from "./compaction-settings.js";
import type { PromptCacheLifetime } from "./pi-embedded-runner/prompt-cache-lifetime.js";

// Whether idle compaction applies to a session, and why not
// (private-repo/1p/plans/session-compaction-strategies/sections/06-idle.md#when-idle-is-on).
// The chat settings modal and the agent's tool show it through the one read of
// a session's settings (compaction-settings-read.ts). The idle timer arms only
// where it applies (compaction-idle-timer.ts, gateway/idle-compaction.ts), and
// fills the next and last check.

/**
 * The shortest prompt-cache lifetime idle is on for: thirty minutes, as the
 * plan recommends, until Frank decides
 * (decisions/2026-nov/06-idle.md, "What is the shortest cache lifetime idle is on for?").
 */
export const IDLE_MINIMUM_CACHE_LIFETIME_MS = 30 * 60_000;

export type IdleNotApplicableReason =
  /** The provider compacts on its own server, so no setting here applies. */
  | "server_compaction"
  /**
   * Off by the built-in default for this kind of chat: any but the operator's
   * own (compaction-settings.ts, isCompactionIdleOnByDefault), such as a
   * sub-agent's, a scheduled task's, an app's on the HTTP API, a hook's,
   * another instance's, or a contact's DM or a group on a channel.
   */
  | "chat_kind"
  /** Turned off by the session's own setting or by the configuration's default. */
  | "off"
  /** The route caches nothing. */
  | "cache_none"
  /** The route caches, with no published lifetime. */
  | "cache_unknown"
  /** The route's cache lasts less than the minimum. */
  | "cache_too_short";

export type IdleApplicability = { applies: true } | { applies: false; reason: IdleNotApplicableReason };

/**
 * Pure. Whether idle compaction can run for the session, and the first reason
 * it cannot: the provider's own compaction, then the setting, then the route's
 * cache. A setting turned on does not help on a route whose cache is too
 * short, so the caller shows the cache's lifetime beside the reason.
 */
export function resolveIdleApplicability(params: {
  enabled: boolean;
  enabledSource: CompactionSettingSource;
  serverCompaction: boolean;
  /** The lifetime of the cache on the route idle would compact on: the last request's. */
  cacheLifetime: PromptCacheLifetime;
}): IdleApplicability {
  if (params.serverCompaction) {
    return { applies: false, reason: "server_compaction" };
  }
  if (!params.enabled) {
    return { applies: false, reason: params.enabledSource === "default" ? "chat_kind" : "off" };
  }
  if (params.cacheLifetime === "none") {
    return { applies: false, reason: "cache_none" };
  }
  if (params.cacheLifetime === "unknown") {
    return { applies: false, reason: "cache_unknown" };
  }
  return params.cacheLifetime < IDLE_MINIMUM_CACHE_LIFETIME_MS
    ? { applies: false, reason: "cache_too_short" }
    : { applies: true };
}

/** When the idle timer will next check the session; absent whenever it has none armed for it. */
export type IdleNextCheck = {
  /** Epoch milliseconds. */
  at: number;
  /** The start of the request the check was armed for, epoch milliseconds. */
  lastRequestStartedAt: number;
};

/**
 * The last idle check of the session and what became of it, kept in the
 * gateway's memory: absent before the first check since it started.
 */
export type IdleLastCheck = {
  /** Epoch milliseconds. */
  at: number;
  outcome: "compacted" | "skipped";
  /** Why it skipped, as the timer logs it. */
  reason?: string;
};
