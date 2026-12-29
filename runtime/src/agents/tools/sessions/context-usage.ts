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

import { splitTrailingThinkingLevel } from "../../../canon/chain-entry.js";
import { getSessionContextUsage, type SessionContextUsage } from "../../../sessions/context-usage.js";
import { harnessContextWords } from "../../../sessions/harness-context-report.js";
import { resolveGlobalSingleton } from "../../../shared/global-singleton.js";
import { splitTrailingAuthProfile } from "../../model-ref-profile.js";

interface CachedEntry {
  at: number;
  value: SessionContextUsage;
}

const CACHE_TTL_MS = 60_000;
// Invalidated by the llm_output hook in this graph and read by the tool the
// plugin registers through the seam, which outside a dist runtime is a second
// evaluation of this module: one cache per process, not per graph.
const cache = resolveGlobalSingleton(
  Symbol.for("player-one.sessions.context-usage-tool-cache"),
  () => new Map<string, CachedEntry>(),
);

/** Make the next tool call observe a completed turn/session/compaction write. */
export function invalidateContextUsageCache(sessionKey: string): void {
  if (sessionKey) {
    cache.delete(sessionKey);
  }
}

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}
function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

function stripProfileSuffix(value: string): string {
  const bare = splitTrailingAuthProfile(value).model.trim();
  if (!bare.includes("@")) {
    return bare;
  }
  let cursor = bare.startsWith("@") ? 1 : 0;
  while (cursor < bare.length) {
    const at = bare.indexOf("@", cursor);
    if (at <= 0 || at >= bare.length - 1) {
      break;
    }
    if (bare[at - 1] === "/") {
      const nextSlash = bare.indexOf("/", at + 1);
      if (nextSlash > at + 1 && !bare.slice(at + 1, nextSlash).includes(":")) {
        cursor = nextSlash + 1;
        continue;
      }
    }
    if (/^\d{8}(?:@|$)/.test(bare.slice(at + 1))) {
      cursor = at + 9;
      continue;
    }
    const before = bare.slice(0, at).trim();
    if (before && !before.endsWith("/")) {
      return before;
    }
    break;
  }
  return bare;
}

function stripContextModelProfile(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || !trimmed.includes("@")) {
    return trimmed;
  }
  const parsed = splitTrailingThinkingLevel(trimmed);
  const bracket = parsed.ref !== trimmed ? trimmed.slice(parsed.ref.length).trim() : "";
  if (
    bracket.slice(1, -1).trim().length > 0 &&
    parsed.invalidThinking === undefined &&
    parsed.invalidHarness === undefined
  ) {
    const strippedBase = stripProfileSuffix(parsed.ref);
    if (strippedBase !== parsed.ref) {
      return `${strippedBase}${bracket}`;
    }
  }
  return stripProfileSuffix(trimmed);
}

function toAgentVisibleUsage(value: SessionContextUsage) {
  const { sessionKey: _sessionKey, authProfileId: _authProfileId, ...usage } = value;
  const sanitized = {
    ...usage,
    ...(typeof usage.model === "string" ? { model: stripContextModelProfile(usage.model) } : {}),
    ...(typeof usage.modelOverride === "string"
      ? { modelOverride: stripContextModelProfile(usage.modelOverride) }
      : {}),
    ...(typeof usage.usageModel === "string" ? { usageModel: stripContextModelProfile(usage.usageModel) } : {}),
  };
  return sanitized.harnessContext ? { ...sanitized, note: harnessContextWords(sanitized.harnessContext) } : sanitized;
}

export function createContextUsageTool(registrationCtx?: { sessionKey?: string }) {
  const registrationSessionKey = typeof registrationCtx?.sessionKey === "string" ? registrationCtx.sessionKey : "";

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
      const sessionKey = (typeof ctx?.sessionKey === "string" && ctx.sessionKey) || registrationSessionKey;
      if (!sessionKey) {
        return err("no_session", "no session key available");
      }

      // 60s throttle: return cached value when fresh.
      const now = Date.now();
      const hit = cache.get(sessionKey);
      if (hit && now - hit.at < CACHE_TTL_MS) {
        return ok({ ...toAgentVisibleUsage(hit.value), cached: true, cacheAgeMs: now - hit.at });
      }

      try {
        const value = await getSessionContextUsage(sessionKey);
        if (!value) {
          return err(
            "not_found",
            "No usage recorded for this session yet. On a brand-new session this is normal, " +
              "not a fault: model and token figures populate once the first reply completes. " +
              "Continue with the task and retry later if you still need the numbers.",
          );
        }
        cache.set(sessionKey, { at: now, value });
        const firstTurnNote =
          value.model == null && value.source === "none" && !value.harnessContext
            ? {
                note:
                  "This session has no completed turns yet; model and token figures populate " +
                  "after the first reply. This is normal for a fresh session, not an error.",
              }
            : {};
        return ok({ ...toAgentVisibleUsage(value), ...firstTurnNote, cached: false });
      } catch (e) {
        return err("usage_lookup_failed", e instanceof Error ? e.message : String(e));
      }
    },
  };
}
