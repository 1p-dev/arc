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
  resolveStreamFailAfterChunks,
  shouldFailEvery,
} from "../../plugin/src/dev-fake-provider/failure-modes.js";

/**
 * `failure-modes.ts` is 261 lines with no test of its own. It is the fixture
 * every provider-failure drill runs through, so a change here silently changes
 * what those drills exercise -- the failure a tester thinks they provoked is
 * not the failure the gateway classified.
 *
 * Two things beyond the plumbing are pinned because the module's header argues
 * for them and nothing else holds them:
 *
 *  - `error random` must NEVER pick a mid-stream mode. Mid-stream failure is a
 *    targeted instrument (partial content, then death, no usage block); making
 *    `random` sometimes do that would change every existing drill without
 *    anyone noticing.
 *  - each response body embeds the keywords openclaw's failover matchers key
 *    on, which is the whole point of the fixture. The status codes and the
 *    error `type` strings are that contract.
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

  it("every mid-stream mode is also an ordinary mode", () => {
    for (const mode of MID_STREAM_FAIL_MODES) {
      expect(isFakeFailMode(mode)).toBe(true);
      expect(isMidStreamFailMode(mode)).toBe(true);
    }
    expect(isMidStreamFailMode("rate-limit")).toBe(false);
    expect(isFakeFailMode("nonsense")).toBe(false);
    expect(isFakeFailMode(42)).toBe(false);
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
    "%s carries the status and error type openclaw's matcher keys on",
    (mode, status, type) => {
      const response = failureResponseFor(mode);
      expect(response.status).toBe(status);
      expect(response.contentType).toBe("json");
      expect((response.body as { error: { type: string } }).error.type).toBe(type);
    },
  );
});

describe("pickRandomFailMode", () => {
  it("never picks a mid-stream mode, at either end of the range", () => {
    // The rule the header argues for: `error random` means "some provider
    // error", and a mid-stream failure has to be asked for by name.
    for (const value of [0, 0.25, 0.5, 0.75, 0.999999]) {
      const mode = pickRandomFailMode(() => value);
      expect(isMidStreamFailMode(mode), `${value} -> ${mode}`).toBe(false);
      expect(isFakeFailMode(mode)).toBe(true);
    }
  });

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
        raw === undefined ? {} : { EASY_DEV_FAKE_PROVIDER_FAIL_EVERY: raw },
      );
      expect(config.failEvery, String(raw)).toBe(0);
      expect(config.mode).toBe("rate-limit");
    }
  });

  it("reads the count and the mode, defaulting the mode to rate-limit", () => {
    expect(
      readFailEveryConfig({
        EASY_DEV_FAKE_PROVIDER_FAIL_EVERY: "3",
        EASY_DEV_FAKE_PROVIDER_FAIL_MODE: "billing",
      }),
    ).toEqual({ failEvery: 3, mode: "billing" });
    expect(
      readFailEveryConfig({
        EASY_DEV_FAKE_PROVIDER_FAIL_EVERY: "3",
        EASY_DEV_FAKE_PROVIDER_FAIL_MODE: "nonsense",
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

  it("resolveStreamFailAfterChunks defaults to 2 so there is always real partial output", () => {
    expect(resolveStreamFailAfterChunks({})).toBe(2);
    expect(resolveStreamFailAfterChunks({ EASY_DEV_FAKE_PROVIDER_STREAM_FAIL_AFTER: "5" })).toBe(5);
    for (const raw of ["0", "-1", "abc", ""]) {
      expect(
        resolveStreamFailAfterChunks({ EASY_DEV_FAKE_PROVIDER_STREAM_FAIL_AFTER: raw }),
        raw,
      ).toBe(2);
    }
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
