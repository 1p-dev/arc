import { describe, expect, it, vi } from "vitest";
import { JUDGEMENT_APIS } from "../catalog/catalogue-format.js";
import { JudgementError } from "./types.js";
import { wireAdapter } from "./wires.js";

/**
 * A decisions endpoint's redirect is followed on its own host and refused to
 * any other, so the key in the request's header never reaches a host the
 * connection did not name (operator, 2026-11-12), on every wire.
 */

const KEY = "k-redirect-test-key"; // secret-scan-ok: inert fixture
const BASE = "https://decide.example/v1";

type Call = { url: string; init: RequestInit };

/** A server that answers each address from `routes` in turn, and records what reached it. */
function serving(routes: Array<(url: string) => Response>): { fetchFn: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchFn = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const route = routes[Math.min(calls.length - 1, routes.length - 1)];
    return route(url);
  }) as unknown as typeof fetch;
  return { fetchFn, calls };
}

const redirect = (status: number, location: string) => () => new Response(null, { status, headers: { location } });
const broken = () => new Response("{}", { status: 500 });

function ask(api: (typeof JUDGEMENT_APIS)[number], fetchFn: typeof fetch) {
  return wireAdapter(api, { provider: "acme-decide", vendor: "Acme" }).judge({
    model: "decider-1",
    apiKey: KEY,
    baseUrl: BASE,
    state: "s",
    questions: { ok: { type: "noul", instructions: "Fine?" } },
    signal: new AbortController().signal,
    fetchFn,
  });
}

/** Every header value a request carried, whatever form its headers took. */
const headerValues = (init: RequestInit): string[] => Object.values((init.headers ?? {}) as Record<string, string>);

describe.each(JUDGEMENT_APIS)("a redirect on the %s wire", (api) => {
  it("is refused to another host, naming it, and nothing reaches that host", async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      const { fetchFn, calls } = serving([redirect(status, "https://elsewhere.example/v1/decisions"), broken]);
      const failure = await ask(api, fetchFn).catch((error: unknown) => error);
      expect(failure, String(status)).toBeInstanceOf(JudgementError);
      expect(failure).toMatchObject({ kind: "bad_response", status });
      expect((failure as Error).message).toContain("https://elsewhere.example");
      expect((failure as Error).message).not.toContain(KEY);
      expect(calls.map((call) => new URL(call.url).origin)).toEqual(["https://decide.example"]);
      // The first request was made without the fetch's own redirect handling.
      expect(calls[0]?.init.redirect).toBe("manual");
    }
  });

  it("is refused for a scheme change or another port on the same name, which is another origin", async () => {
    for (const location of ["http://decide.example/v1/decisions", "https://decide.example:8443/v1/decisions"]) {
      const { fetchFn, calls } = serving([redirect(307, location), broken]);
      await expect(ask(api, fetchFn), location).rejects.toMatchObject({ kind: "bad_response" });
      expect(calls).toHaveLength(1);
    }
  });

  it("is followed on the same host, with the same request and key", async () => {
    const { fetchFn, calls } = serving([redirect(308, "/v2/decide"), broken]);
    await ask(api, fetchFn).catch(() => undefined);
    expect(calls.map((call) => call.url)).toEqual([calls[0]?.url, "https://decide.example/v2/decide"]);
    expect(calls[1]?.init.method).toBe("POST");
    expect(calls[1]?.init.body).toBe(calls[0]?.init.body);
    expect(headerValues(calls[1]?.init ?? {}).some((value) => value.includes(KEY))).toBe(true);
  });

  it("stops after five hops on the same host", async () => {
    const { fetchFn, calls } = serving([redirect(307, "/v1/again")]);
    await expect(ask(api, fetchFn)).rejects.toMatchObject({ kind: "bad_response" });
    expect(calls).toHaveLength(6);
  });
});
