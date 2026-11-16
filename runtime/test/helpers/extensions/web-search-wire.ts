import { vi } from "vitest";
import { withFetchPreconnect } from "./fetch-mock.js";

/**
 * Wire helpers for web-search and web-tool tests: a fetch that records each
 * call and answers with a JSON body, and readers for what was sent. A test that
 * calls a made-up host also mocks `node:dns/promises` (see `PUBLIC_TEST_ADDRESS`),
 * since the fetch guard resolves the host before it fetches.
 */

export type WireCall = { url: string; init: RequestInit };

/** The address a mocked resolver answers with for any host: public, so the fetch guard lets it through. */
export const PUBLIC_TEST_ADDRESS = [{ address: "93.184.216.34", family: 4 }];

const originalFetch = globalThis.fetch;

/** Replaces the global fetch with one that records each call and answers `body` as JSON. */
export function installWireFetch(body: unknown, status = 200): WireCall[] {
  const calls: WireCall[] = [];
  const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: input instanceof Request ? input.url : String(input), init: init ?? {} });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  });
  globalThis.fetch = withFetchPreconnect(mock);
  return calls;
}

/** Puts back the fetch the test file started with. */
export function restoreWireFetch(): void {
  globalThis.fetch = originalFetch;
}

/** The headers a call sent, lower-cased. */
export function wireHeaders(call: WireCall | undefined): Record<string, string> {
  return Object.fromEntries(new Headers(call?.init.headers).entries());
}

/** The JSON body a call sent. */
export function wireBody(call: WireCall | undefined): Record<string, unknown> {
  const body = call?.init.body;
  return JSON.parse(typeof body === "string" ? body : "{}") as Record<string, unknown>;
}
