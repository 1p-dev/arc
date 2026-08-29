import { describe, expect, it } from "vitest";

import { FoldApiError } from "../../easyclaw/src/knowledge/fold-client.js";
import {
  aggregateFoldRuntimeUsage,
  emptyFoldUsageTotals,
  mapFoldRuntimeWithConcurrency,
  sanitiseFoldRuntimeError,
} from "../../easyclaw/src/knowledge/fold-runtime/service.js";
import { classifyFoldError } from "../../easyclaw/src/knowledge/fold-runtime/resolve-candidate.js";

/**
 * The Fold runtime's pure helpers, pinned before they move.
 *
 * Three of these decide what an operator is TOLD about a search index they
 * cannot reach, and the fourth decides how hard the instance hits a Fold
 * container while finding out. Between them they turn a pile of HTTP failures
 * into the two sentences an operator acts on, so each one fails in a way that
 * is quiet at the code and loud in the product: a misclassified 403 sends
 * someone to fix a credential that is fine, a leaked error body puts an
 * endpoint URL or a token fragment in front of a tenant, and an unbounded fan
 * out re-creates the 2026-07-03 context_search pile-up on a container with a
 * fifth of a CPU.
 */

describe("sanitiseFoldRuntimeError", () => {
  function apiError(status: number, message: string): FoldApiError {
    return new FoldApiError({ status, method: "GET", path: "/projects/secret-slug", message });
  }

  it("maps each Fold status to the code and sentence the operator surface shows", () => {
    for (const [status, code, fragment] of [
      [401, "connection_problem", "could not authenticate"],
      [403, "read_only", "read-only access"],
      [404, "unavailable", "unavailable"],
      [400, "invalid_request", "not valid"],
    ] as const) {
      const sanitised = sanitiseFoldRuntimeError(apiError(status, "internal detail"));

      expect(sanitised.code, String(status)).toBe(code);
      expect(sanitised.message, String(status)).toContain(fragment);
    }
  });

  it("never passes the server's own words through, whatever they contain", () => {
    // The reason this function exists: a Fold error body carries the request
    // path and can carry an endpoint URL or a token fragment. What reaches the
    // operator is a fixed sentence per code, never the upstream text.
    const leaky = apiError(
      401,
      "bad token sk-live-abcdef at https://fold.internal.example/projects/private",
    );

    const sanitised = sanitiseFoldRuntimeError(leaky);

    expect(sanitised.message).not.toContain("sk-live-abcdef");
    expect(sanitised.message).not.toContain("fold.internal.example");
    expect(sanitised.message).not.toContain("secret-slug");
  });

  it("falls back to a generic failure for a status it does not know, and for a plain throw", () => {
    for (const error of [
      apiError(500, "boom"),
      apiError(418, "teapot"),
      new Error("socket hang up at https://fold.internal.example"),
      "a string nobody should surface",
      undefined,
    ]) {
      const sanitised = sanitiseFoldRuntimeError(error);

      expect(sanitised.code).toBe("failed");
      expect(sanitised.message).toBe("Fold could not complete this request.");
    }
  });
});

describe("classifyFoldError", () => {
  it("separates a missing project from a dead endpoint from a refused credential", () => {
    // These three lead an operator to three different actions, so conflating
    // any pair of them wastes the one thing the classification buys.
    const api = (status: number) =>
      new FoldApiError({ status, method: "GET", path: "/projects/x" });

    expect(classifyFoldError(api(404))).toBe("project_missing");
    expect(classifyFoldError(api(401))).toBe("auth_failed");
    expect(classifyFoldError(api(403))).toBe("auth_failed");
    expect(classifyFoldError(api(500))).toBe("endpoint_unavailable");
    expect(classifyFoldError(api(503))).toBe("endpoint_unavailable");
  });

  it("reads a transport failure as an unreachable endpoint, not as an unknown", () => {
    // No status at all is the shape of DNS failure, a refused connection or a
    // timeout: the endpoint, not the project or the credential.
    expect(classifyFoldError(new Error("ECONNREFUSED"))).toBe("endpoint_unavailable");
    expect(classifyFoldError(undefined)).toBe("endpoint_unavailable");
  });

  it("keeps an unrecognised 4xx as unknown rather than guessing at it", () => {
    const api = (status: number) =>
      new FoldApiError({ status, method: "GET", path: "/projects/x" });

    expect(classifyFoldError(api(400))).toBe("unknown");
    expect(classifyFoldError(api(429))).toBe("unknown");
  });
});

describe("aggregateFoldRuntimeUsage", () => {
  function usageItem(
    id: string,
    ok: boolean,
    usage?: { from: string; until: string; totals: Record<string, number>; daily: Array<Record<string, unknown>> },
  ) {
    return { id, ok, ...(usage ? { usage } : {}) } as never;
  }

  const totals = (n: number) => ({ ...emptyFoldUsageTotals(), total_tokens: n, requests: n });

  it("sums the counters, widens the window and counts what it could not read", () => {
    const aggregate = aggregateFoldRuntimeUsage([
      usageItem("a", true, {
        from: "2026-08-02",
        until: "2026-08-05",
        totals: totals(10),
        daily: [{ date: "2026-08-02", ...totals(10) }],
      }),
      usageItem("b", true, {
        from: "2026-08-01",
        until: "2026-08-04",
        totals: totals(5),
        daily: [{ date: "2026-08-02", ...totals(5) }, { date: "2026-08-04", ...totals(1) }],
      }),
      usageItem("c", false),
    ]);

    expect(aggregate.included).toBe(2);
    expect(aggregate.unavailable).toBe(1);
    // The window is the union, not the first item's: an operator reading a
    // narrower range than the numbers cover would misattribute the spend.
    expect(aggregate.from).toBe("2026-08-01");
    expect(aggregate.until).toBe("2026-08-05");
    expect(aggregate.totals.total_tokens).toBe(15);
    expect(aggregate.daily.map((day) => day.date)).toEqual(["2026-08-02", "2026-08-04"]);
    expect(aggregate.daily[0].total_tokens).toBe(15);
  });

  it("reports zeros and a null window when nothing could be read at all", () => {
    // Not an error: some endpoints are simply unreachable. Zeros with a null
    // window say "nothing measured"; zeros with a window would say "no spend".
    const aggregate = aggregateFoldRuntimeUsage([usageItem("a", false), usageItem("b", false)]);

    expect(aggregate).toMatchObject({
      from: null,
      until: null,
      included: 0,
      unavailable: 2,
      daily: [],
    });
    expect(aggregate.totals).toEqual(emptyFoldUsageTotals());
  });

  it("treats an ok item with no usage payload as unavailable rather than as zero spend", () => {
    const aggregate = aggregateFoldRuntimeUsage([usageItem("a", true)]);

    expect(aggregate.included).toBe(0);
    expect(aggregate.unavailable).toBe(1);
  });
});

describe("mapFoldRuntimeWithConcurrency", () => {
  it("bounds how many run at once, which is what protects the Fold container", async () => {
    let inFlight = 0;
    let peak = 0;

    const results = await mapFoldRuntimeWithConcurrency([1, 2, 3, 4, 5, 6, 7, 8], 3, async (n) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight -= 1;
      return n * 2;
    });

    expect(peak).toBeLessThanOrEqual(3);
    expect(peak).toBeGreaterThan(1);
    // Results stay in INPUT order however the workers interleaved: the caller
    // zips them back against its own list of endpoints.
    expect(results).toEqual([2, 4, 6, 8, 10, 12, 14, 16]);
  });

  it("clamps a zero or negative concurrency to one worker rather than to none", async () => {
    // Zero workers would resolve an array of HOLES with no error at all, so the
    // clamp is the difference between "slow" and "silently did nothing".
    //
    // NaN is deliberately not asserted here: `Math.max(1, NaN)` is NaN, so it
    // WOULD produce that hole array -- but the only caller passes the literal
    // `FAN_OUT_CONCURRENCY = 4`, so the input is unreachable, and a move is not
    // the commit that adds a guard for it. Recorded rather than asserted, so
    // nobody reads this suite as proof the case is handled.
    for (const concurrency of [0, -5]) {
      await expect(
        mapFoldRuntimeWithConcurrency([1, 2, 3], concurrency, async (n) => n),
        String(concurrency),
      ).resolves.toEqual([1, 2, 3]);
    }
  });

  it("returns an empty array for no work instead of hanging on a worker", async () => {
    await expect(mapFoldRuntimeWithConcurrency([], 4, async (n) => n)).resolves.toEqual([]);
  });
});
