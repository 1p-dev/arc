/**
 * oc_context_usage -- agent self-check for "how full is my context window".
 *
 * No parameters. Reads the session's current prompt size + active model
 * window from in-process state (no WebSocket, no API call). Throttled to
 * one real read per 60s per session: subsequent calls inside that window
 * return the cached value with `cached:true` so an agent calling it on
 * every turn doesn't thrash the SQLite reads.
 *
 * Schema kept minimal so the tool registers tiny in the system prompt --
 * empty `properties`, no descriptive bloat beyond the short name + one
 * line of description.
 */

import {
  getSessionContextUsage,
  type SessionContextUsage,
} from "../session-context-usage.js";

interface CachedEntry {
  at: number;
  value: SessionContextUsage;
}

const CACHE_TTL_MS = 60_000;
const cache = new Map<string, CachedEntry>();

/** Make the next tool call observe a completed turn/session/compaction write. */
export function invalidateContextUsageCache(sessionKey: string): void {
  if (sessionKey) cache.delete(sessionKey);
}

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}
function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

function toAgentVisibleUsage(value: SessionContextUsage) {
  const {
    sessionKey: _sessionKey,
    authProfileId: _authProfileId,
    ...usage
  } = value;
  return usage;
}

export function createContextUsageTool(registrationCtx?: { sessionKey?: string }) {
  const registrationSessionKey =
    typeof registrationCtx?.sessionKey === "string" ? registrationCtx.sessionKey : "";

  return {
    name: "oc_context_usage",
    label: "Context usage",
    description:
      "Current prompt/window plus provider token use for the last reply and since compaction (`tokenUsage`; legacy sessions are unsupported). Throttled to 60s per session.",
    parameters: {
      type: "object",
      properties: {},
    },
    async execute(_id: string, _params: Record<string, unknown>, ctx?: any) {
      const sessionKey =
        (typeof ctx?.sessionKey === "string" && ctx.sessionKey) || registrationSessionKey;
      if (!sessionKey) return err("no_session", "no session key available");

      // 60s throttle: return cached value when fresh.
      const now = Date.now();
      const hit = cache.get(sessionKey);
      if (hit && now - hit.at < CACHE_TTL_MS) {
        return ok({ ...toAgentVisibleUsage(hit.value), cached: true, cacheAgeMs: now - hit.at });
      }

      try {
        const value = await getSessionContextUsage(sessionKey);
        if (!value) return err("not_found", "no session_index row for this session");
        cache.set(sessionKey, { at: now, value });
        return ok({ ...toAgentVisibleUsage(value), cached: false });
      } catch (e) {
        return err("usage_lookup_failed", e instanceof Error ? e.message : String(e));
      }
    },
  };
}
