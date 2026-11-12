import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { describe, expect, it } from "vitest";
import {
  CACHE_CALL_ESTIMATE_MARGIN,
  CACHE_CALL_LIFETIME_MARGIN,
  CACHE_CALL_MIN_SUMMARIZED_SHARE,
  CACHE_CALL_UNKNOWN_LIFETIME_AGE_MS,
  cacheCallMaxRequestAgeMs,
  initialCacheCallRoom,
  nextCacheCallRoom,
  selectCacheCallCut,
} from "./compaction-cache-cut.js";

const MODEL = { provider: "fixture", id: "flagship" };
const NOW = 1_000_000_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** What a cut made at a reply from the fixtures' default time reports. */
const WARM = { expectedCache: "warm", requestAgeMs: 1_000 } as const;

function user(text = "ask"): AgentMessage {
  return { role: "user", content: text, timestamp: NOW - 60_000 } as AgentMessage;
}

function toolResult(id: string): AgentMessage {
  return {
    role: "toolResult",
    toolCallId: id,
    toolName: "read",
    content: [{ type: "text", text: "out" }],
  } as unknown as AgentMessage;
}

/** A reply whose request, the conversation up to it, the provider counted as `promptTokens`. */
function reply(promptTokens: number, extra: Record<string, unknown> = {}): AgentMessage {
  return {
    role: "assistant",
    provider: MODEL.provider,
    model: MODEL.id,
    stopReason: "toolUse",
    content: [{ type: "toolCall", id: `call_${promptTokens}`, name: "read", arguments: {} }],
    usage: { input: 10, cacheRead: promptTokens - 10, cacheWrite: 0, output: 5 },
    timestamp: NOW - 1_000,
    ...extra,
  } as unknown as AgentMessage;
}

function select(messages: AgentMessage[], extra: Partial<Parameters<typeof selectCacheCallCut>[0]> = {}) {
  return selectCacheCallCut({
    messages,
    model: MODEL,
    contextWindowTokens: 100_000,
    roomTokens: 22_000,
    now: NOW,
    cacheLifetime: "unknown",
    ...extra,
  });
}

/** The long run with no time on any reply. */
function untimedRun(): AgentMessage[] {
  return longRun().map((message) =>
    message.role === "assistant" ? ({ ...message, timestamp: undefined } as unknown as AgentMessage) : message,
  );
}

/** The long run with every reply sent `ageMs` ago. */
function sentAgo(ageMs: number): AgentMessage[] {
  return longRun().map((message) =>
    message.role === "assistant" ? ({ ...message, timestamp: NOW - ageMs } as AgentMessage) : message,
  );
}

/** One long run: a user ask, then replies whose requests grow towards the window. */
function longRun(): AgentMessage[] {
  return [
    user(),
    reply(50_000),
    toolResult("call_50000"),
    reply(70_000),
    toolResult("call_70000"),
    reply(90_000),
    toolResult("call_90000"),
  ];
}

describe("selectCacheCallCut", () => {
  it("cuts just before the latest reply whose request leaves the room", () => {
    // 90,000 leaves 10,000 of a 100,000 window; 70,000 leaves 30,000.
    expect(select(longRun())).toEqual({ ok: true, cutIndex: 3, prefixTokens: 70_000, ...WARM });
  });

  it("cuts in the middle of a turn, at one of the model's replies and never at a tool result", () => {
    const messages = longRun();
    const cut = select(messages);
    expect(cut.ok && messages[cut.cutIndex].role).toBe("assistant");
    expect(cut.ok && messages[cut.cutIndex - 1].role).toBe("toolResult");
  });

  it("takes the newest reply when even its request leaves the room", () => {
    expect(select(longRun(), { contextWindowTokens: 200_000 })).toEqual({
      ok: true,
      cutIndex: 5,
      prefixTokens: 90_000,
      ...WARM,
    });
  });

  it("goes further back when a retry asks for a cut before the last one", () => {
    expect(select(longRun(), { beforeIndex: 3 })).toEqual({ ok: true, cutIndex: 1, prefixTokens: 50_000, ...WARM });
  });

  it.each([
    { name: "another model's reply", extra: { model: "other" } },
    { name: "another provider's reply", extra: { provider: "elsewhere" } },
    { name: "a failed call", extra: { stopReason: "error" } },
    { name: "an aborted call", extra: { stopReason: "aborted" } },
    { name: "a reply with no usage", extra: { usage: undefined } },
    { name: "a reply with zero usage", extra: { usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 } } },
  ])("does not cut at $name", ({ extra }) => {
    const messages = [user(), reply(40_000), toolResult("a"), reply(60_000, extra), toolResult("b")];
    expect(select(messages)).toEqual({ ok: true, cutIndex: 1, prefixTokens: 40_000, ...WARM });
  });

  it("ignores sizes measured before the latest compaction summary", () => {
    const messages = [
      user(),
      reply(40_000),
      { role: "compactionSummary", summary: "earlier", timestamp: NOW - 30_000 } as unknown as AgentMessage,
      reply(20_000),
      toolResult("kept"),
      reply(60_000),
      toolResult("x"),
    ];
    // The reply right after the summary would leave nothing before the cut but the summary's own kept part.
    expect(select(messages, { beforeIndex: 5 })).toEqual({ ok: false, reason: "no_request_leaves_room" });
    expect(select(messages)).toEqual({ ok: true, cutIndex: 5, prefixTokens: 60_000, ...WARM });
  });

  it("does not cut at a reply kept from before the compaction, whose size is the old conversation's", () => {
    const messages = [
      { role: "compactionSummary", summary: "earlier", timestamp: NOW - 30_000 } as unknown as AgentMessage,
      reply(70_000, { timestamp: NOW - 50_000 }),
      toolResult("kept-1"),
      reply(90_000, { timestamp: NOW - 40_000 }),
      toolResult("kept-2"),
      reply(30_000),
      toolResult("new"),
    ];
    expect(select(messages)).toEqual({ ok: true, cutIndex: 5, prefixTokens: 30_000, ...WARM });
    expect(select(messages, { beforeIndex: 5 })).toEqual({ ok: false, reason: "no_request_leaves_room" });
  });

  it("declines when no request was measured on this model", () => {
    expect(select([user(), toolResult("a")])).toEqual({ ok: false, reason: "no_measured_request" });
  });

  it("counts on a request for five minutes where the route's lifetime is unknown", () => {
    expect(CACHE_CALL_UNKNOWN_LIFETIME_AGE_MS).toBe(5 * MINUTE);
    expect(select(sentAgo(5 * MINUTE))).toMatchObject({ ok: true, expectedCache: "warm" });
    expect(select(sentAgo(5 * MINUTE + 1))).toEqual({ ok: false, reason: "cache_cold" });
  });

  it("on a one-hour route, counts on a request sent twenty minutes ago", () => {
    expect(select(sentAgo(20 * MINUTE), { cacheLifetime: HOUR })).toEqual({
      ok: true,
      cutIndex: 3,
      prefixTokens: 70_000,
      expectedCache: "warm",
      requestAgeMs: 20 * MINUTE,
    });
  });

  it("on a one-hour route, declines a request older than the hour less its margin", () => {
    const limit = HOUR * (1 - CACHE_CALL_LIFETIME_MARGIN);
    expect(select(sentAgo(limit), { cacheLifetime: HOUR })).toMatchObject({ ok: true, expectedCache: "warm" });
    expect(select(sentAgo(limit + 1), { cacheLifetime: HOUR })).toEqual({ ok: false, reason: "cache_cold" });
  });

  it("does not test the age on a route with no cache, and expects no read", () => {
    expect(select(sentAgo(3 * HOUR), { cacheLifetime: "none" })).toEqual({
      ok: true,
      cutIndex: 3,
      prefixTokens: 70_000,
      expectedCache: "none",
      requestAgeMs: 3 * HOUR,
    });
    expect(select(untimedRun(), { cacheLifetime: "none" })).toMatchObject({ ok: true, expectedCache: "none" });
  });

  it("declines a request whose time is unknown on a route with a cache", () => {
    expect(select(untimedRun(), { cacheLifetime: HOUR })).toEqual({ ok: false, reason: "cache_cold" });
  });

  it("judges the cache by the age of the request it cuts at, not of the newest one", () => {
    // The newest request is fresh but leaves no room; the one that does was sent too long ago.
    const messages = longRun().map((message, index) =>
      index === 3 ? ({ ...message, timestamp: NOW - CACHE_CALL_UNKNOWN_LIFETIME_AGE_MS - 1 } as AgentMessage) : message,
    );
    expect(select(messages)).toEqual({ ok: false, reason: "cache_cold" });
  });

  it("declines a cut that would keep most of the conversation word for word", () => {
    // Only the 30,000-token request leaves room, under half of the newest request's 90,000.
    const messages = [user(), reply(30_000), toolResult("a"), reply(90_000), toolResult("b")];
    expect(select(messages)).toEqual({ ok: false, reason: "cut_keeps_too_much" });
    expect(CACHE_CALL_MIN_SUMMARIZED_SHARE).toBe(0.5);
  });

  it("declines when no earlier request leaves the room", () => {
    expect(select(longRun(), { contextWindowTokens: 50_000 })).toEqual({ ok: false, reason: "no_request_leaves_room" });
  });

  it("never cuts at the first message of the generation, which would leave nothing to summarize", () => {
    expect(select([reply(10_000), toolResult("a")])).toEqual({ ok: false, reason: "no_measured_request" });
  });
});

describe("how old a request may be and still be counted on", () => {
  it("is the route's lifetime less a twentieth, five minutes where it is unknown, and untested where nothing is cached", () => {
    expect(CACHE_CALL_LIFETIME_MARGIN).toBe(0.05);
    expect(cacheCallMaxRequestAgeMs(HOUR)).toBe(57 * MINUTE);
    expect(cacheCallMaxRequestAgeMs(30 * MINUTE)).toBe(28.5 * MINUTE);
    expect(cacheCallMaxRequestAgeMs("unknown")).toBe(5 * MINUTE);
    expect(cacheCallMaxRequestAgeMs("none")).toBeUndefined();
  });

  it.each([5 * MINUTE, 30 * MINUTE, HOUR, 2 * HOUR])(
    "still counts on the request when idle compacts a %d ms cache at its lead",
    (lifetime) => {
      // Idle compacts a tenth of the lifetime before its end, and at least two
      // minutes before it (session-compaction-strategies/sections/06-idle.md).
      const idleFiresAt = lifetime - Math.max(lifetime / 10, 2 * MINUTE);
      expect(cacheCallMaxRequestAgeMs(lifetime)).toBeGreaterThan(idleFiresAt);
    },
  );
});

describe("the room a compaction call leaves", () => {
  it("is the instruction, taken as up to 40% larger than estimated, plus the reply room the summary size gives", () => {
    expect(CACHE_CALL_ESTIMATE_MARGIN).toBe(1.4);
    expect(initialCacheCallRoom(1_000, 20_000)).toBe(1_400 + 20_000);
    expect(initialCacheCallRoom(1_000, 70_000)).toBe(1_400 + 70_000);
  });

  it("grows by what the provider said was over, when a refusal states its figures", () => {
    expect(nextCacheCallRoom({ roomTokens: 22_000, refusal: { observedTokens: 105_000, limitTokens: 100_000 } })).toBe(
      22_000 + 5_000 + 1_000,
    );
  });

  it.each([
    { name: "a refusal with no figures", refusal: {} },
    { name: "a reply that was cut off", refusal: undefined },
    { name: "figures that are not over", refusal: { observedTokens: 90_000, limitTokens: 100_000 } },
  ])("doubles after $name", ({ refusal }) => {
    expect(nextCacheCallRoom({ roomTokens: 22_000, refusal })).toBe(44_000);
  });
});
