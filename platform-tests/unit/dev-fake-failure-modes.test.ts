import { describe, expect, it, vi } from "vitest";
import {
  FAKE_FAIL_MODES,
  MID_STREAM_FAIL_MODES,
  decideFailure,
  failureResponseFor,
  isFakeFailMode,
  isMidStreamFailMode,
  parseFailDirective,
  pickRandomFailMode,
  readFailEveryConfig,
  resolveFailMode,
  shouldFailEvery,
} from "../../runtime/src/dev-fake/failure-modes.js";

/**
 * `failure-modes.ts` is the fixture every provider-failure drill runs through,
 * so a change here silently changes what those drills exercise -- the failure a
 * tester thinks they provoked is not the failure the runtime classified.
 *
 * **Read `runtime/src/dev-fake/mid-stream-failure.test.ts` first.** It
 * is the colocated suite and it already owns the mid-stream half: that only the
 * two `stream-*` modes classify as mid-stream, that they stay out of the random
 * pool, that they are reachable by name, the frame-count override, and the
 * degrade to a pre-output error on a non-streaming request. Nothing here
 * repeats it.
 *
 * What was NOT held anywhere, and is held here: the mode vocabulary itself, the
 * response contract (each body embeds the keywords Player One's failover matchers
 * key on, which is the whole point of the fixture), and the entire trigger
 * layer -- `resolveFailMode`, `readFailEveryConfig`, `shouldFailEvery` and the
 * `decideFailure` precedence that decides, per request, whether a turn fails at
 * all.
 */

describe("the mode vocabulary", () => {
  it("lists nine modes, of which two are mid-stream", () => {
    expect([...FAKE_FAIL_MODES]).toEqual([
      "rate-limit",
      "overloaded",
      "auth",
      "billing",
      "timeout",
      "transport",
      "server",
      "stream-error",
      "stream-drop",
    ]);
    expect([...MID_STREAM_FAIL_MODES]).toEqual(["stream-error", "stream-drop"]);
  });

  it("every mid-stream mode is also an ordinary mode, and a non-string is neither", () => {
    // Which modes are mid-stream is the colocated suite's; the containment
    // relation and the non-string guard are not.
    for (const mode of MID_STREAM_FAIL_MODES) {
      expect(isFakeFailMode(mode)).toBe(true);
    }
    expect(isFakeFailMode("nonsense")).toBe(false);
    expect(isFakeFailMode(42)).toBe(false);
    expect(isMidStreamFailMode(42)).toBe(false);
  });

  it("resolveFailMode falls back to rate-limit for anything unrecognised", () => {
    expect(resolveFailMode("billing")).toBe("billing");
    expect(resolveFailMode("nonsense")).toBe("rate-limit");
    expect(resolveFailMode(undefined)).toBe("rate-limit");
    expect(resolveFailMode(null)).toBe("rate-limit");
  });
});

describe("failureResponseFor", () => {
  it("gives every mode a response", () => {
    for (const mode of FAKE_FAIL_MODES) {
      const response = failureResponseFor(mode);
      expect(response, mode).toBeDefined();
      expect(response.status, mode).toBeGreaterThanOrEqual(400);
      expect(["json", "html"]).toContain(response.contentType);
    }
  });

  it.each([
    ["rate-limit", 429, "rate_limit_error"],
    ["overloaded", 529, "overloaded_error"],
    ["auth", 401, "authentication_error"],
    ["billing", 402, "billing_error"],
  ] as const)(
    "%s carries the status and error type the runtime's matcher keys on",
    (mode, status, type) => {
      const response = failureResponseFor(mode);
      expect(response.status).toBe(status);
      expect(response.contentType).toBe("json");
      expect((response.body as { error: { type: string } }).error.type).toBe(type);
    },
  );
});

describe("pickRandomFailMode", () => {
  // That the pool excludes the mid-stream modes is the colocated suite's claim.
  // These two are the other half of the same function: that it reaches
  // everything else, and what it does at the edge of the range.
  it("reaches every non-mid-stream mode across the range", () => {
    const pool = FAKE_FAIL_MODES.filter((m) => !isMidStreamFailMode(m));
    const seen = new Set(pool.map((_, i) => pickRandomFailMode(() => i / pool.length)));
    expect([...seen].sort()).toEqual([...pool].sort());
  });

  it("falls back to rate-limit rather than undefined if the rng leaves the range", () => {
    expect(pickRandomFailMode(() => 1)).toBe("rate-limit");
  });
});

describe("parseFailDirective", () => {
  // The colocated suite proves ONE directive reaches a mid-stream mode by name.
  // The grammar -- which spellings mean random, and what must fall through to an
  // ordinary echo -- is here, because a typo turning into an injected failure is
  // the way a drill lies to the person running it.

  it.each(["error", "error random", "fail random", "  ERROR  ", "Error Random"])(
    "reads %s as random",
    (text) => {
      expect(parseFailDirective(text)).toBe("random");
    },
  );

  it.each([
    ["error billing", "billing"],
    ["fail stream-drop", "stream-drop"],
    ["ERROR Timeout", "timeout"],
  ] as const)("reads %s as %s", (text, mode) => {
    expect(parseFailDirective(text)).toBe(mode);
  });

  it.each([
    ["error nonsense", "an unrecognised type"],
    ["please error billing", "a directive that is not the whole message"],
    ["error billing now", "trailing words"],
    ["errorbilling", "no separator"],
    ["hello", "an ordinary message"],
    ["", "an empty message"],
  ])("mirrors normally for %s (%s)", (text) => {
    expect(parseFailDirective(text)).toBeUndefined();
  });
});

describe("the fail-every cadence", () => {
  it("is disabled by default and by any non-positive value", () => {
    for (const raw of [undefined, "", "0", "-3", "abc"]) {
      const config = readFailEveryConfig(
        raw === undefined ? {} : { PLAYER_ONE_DEV_FAKE_PROVIDER_FAIL_EVERY: raw },
      );
      expect(config.failEvery, String(raw)).toBe(0);
      expect(config.mode).toBe("rate-limit");
    }
  });

  it("reads the count and the mode, defaulting the mode to rate-limit", () => {
    expect(
      readFailEveryConfig({
        PLAYER_ONE_DEV_FAKE_PROVIDER_FAIL_EVERY: "3",
        PLAYER_ONE_DEV_FAKE_PROVIDER_FAIL_MODE: "billing",
      }),
    ).toEqual({ failEvery: 3, mode: "billing" });
    expect(
      readFailEveryConfig({
        PLAYER_ONE_DEV_FAKE_PROVIDER_FAIL_EVERY: "3",
        PLAYER_ONE_DEV_FAKE_PROVIDER_FAIL_MODE: "nonsense",
      }),
    ).toEqual({ failEvery: 3, mode: "rate-limit" });
  });

  it("fires on every Nth request and never when disabled", () => {
    expect([1, 2, 3, 4, 5, 6].map((n) => shouldFailEvery(n, 3))).toEqual([
      false,
      false,
      true,
      false,
      false,
      true,
    ]);
    expect(shouldFailEvery(3, 0)).toBe(false);
    expect(shouldFailEvery(0, 3)).toBe(false);
  });
});

describe("decideFailure precedence", () => {
  const config = { failEvery: 3, mode: "billing" } as const;

  it("a per-request override wins over both the message directive and the cadence", () => {
    expect(decideFailure({ override: "timeout", messageDirective: "auth", count: 1, config })).toBe(
      "timeout",
    );
    expect(decideFailure({ override: "  auth  ", count: 3, config })).toBe("auth");
  });

  it("an unrecognised override still fails, as rate-limit, rather than passing the request", () => {
    // An override is an explicit instruction to fail this request; a typo must
    // not turn it into a normal turn.
    expect(decideFailure({ override: "nonsense", count: 1, config })).toBe("rate-limit");
  });

  it("an override of 'random' never resolves to a mid-stream mode", () => {
    const spy = vi.spyOn(Math, "random").mockReturnValue(0.99);
    try {
      const mode = decideFailure({ override: "random", count: 1, config });
      expect(isMidStreamFailMode(mode as string)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it("the message directive wins over the cadence", () => {
    expect(decideFailure({ messageDirective: "server", count: 1, config })).toBe("server");
  });

  it("falls through to the cadence, and passes the request when it is not due", () => {
    expect(decideFailure({ count: 3, config })).toBe("billing");
    expect(decideFailure({ count: 2, config })).toBeUndefined();
    expect(decideFailure({ count: 3, config: { failEvery: 0, mode: "billing" } })).toBeUndefined();
  });

  it("an empty or whitespace override is not an override", () => {
    expect(decideFailure({ override: "   ", count: 2, config })).toBeUndefined();
    expect(decideFailure({ override: null, count: 3, config })).toBe("billing");
  });
});
