import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../../config/config.js";
import type { SessionEntry, SessionLastRequest } from "../../../config/sessions/types.js";
import {
  CACHE_CALL_LIFETIME_MARGIN,
  CACHE_CALL_UNKNOWN_LIFETIME_AGE_MS,
  requestCacheColdAt,
} from "../../compaction-cache-cut.js";
import { sessionCacheColdAt } from "./session-cache-cold.js";

// When a quiet session's cache goes cold (account placement, part 6): by the
// session's own route, the same sum idle compaction arms by.

const STARTED = 1_800_000_000_000;

function row(request: Partial<SessionLastRequest>): SessionEntry {
  return {
    sessionId: "s",
    updatedAt: STARTED,
    lastTurn: {
      sessionId: "s",
      turn: {},
      request: { startedAt: STARTED, provider: "openai", model: "gpt-test", promptTokens: 1000, ...request },
    },
  } as SessionEntry;
}

function withRetention(retention: "short" | "long"): PlayerOneConfig {
  return {
    agents: { defaults: { models: { "openai/gpt-test": { params: { cacheRetention: retention } } } } },
  } as PlayerOneConfig;
}

describe("sessionCacheColdAt", () => {
  it("reads each session's own cache lifetime: a longer-lived route goes cold later", () => {
    const short = sessionCacheColdAt({ cfg: withRetention("short"), entry: row({ api: "openai-responses" }) });
    const long = sessionCacheColdAt({ cfg: withRetention("long"), entry: row({ api: "openai-responses" }) });
    expect(short).toBeGreaterThan(STARTED);
    expect(long).toBeGreaterThan(short ?? Number.POSITIVE_INFINITY);
  });

  it("counts an unknown route's cache for five minutes, the shortest any known cache lasts", () => {
    expect(sessionCacheColdAt({ cfg: undefined, entry: row({ provider: "mystery", model: "m" }) })).toBe(
      STARTED + CACHE_CALL_UNKNOWN_LIFETIME_AGE_MS,
    );
  });

  it("holds back the margin idle uses on a known lifetime, and a route that caches nothing is cold at once", () => {
    expect(requestCacheColdAt(STARTED, 60 * 60_000)).toBe(STARTED + 60 * 60_000 * (1 - CACHE_CALL_LIFETIME_MARGIN));
    expect(requestCacheColdAt(STARTED, "none")).toBe(Number.NEGATIVE_INFINITY);
  });

  it("is nothing for a row with no last request, or one for another transcript", () => {
    expect(sessionCacheColdAt({ cfg: undefined, entry: { sessionId: "s", updatedAt: 1 } })).toBeUndefined();
    const other = row({});
    other.sessionId = "t";
    expect(sessionCacheColdAt({ cfg: undefined, entry: other })).toBeUndefined();
  });
});
