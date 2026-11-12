import { JudgementError } from "./types.js";

/**
 * One decisions request, following a redirect only on the host it was sent to
 * (operator, 2026-11-12). Every wire posts its key in a header, and a fetch
 * that follows a redirect itself drops `Authorization` on a cross-origin hop
 * but not every vendor's header (Google's `x-goog-api-key`), so redirects are
 * taken by hand: one on the same origin is sent again, the same request with
 * the same key, and one to another origin is refused with an error that names
 * the host, before anything is sent there. The key never reaches a host the
 * connection did not name (decisions-url.ts holds the first request to it).
 *
 * A refused redirect is `bad_response`: the endpoint answered with something
 * the judge will not follow, and another decision model can cover the call.
 */

/** Same-origin hops one request may take; past them the endpoint is going round in circles. */
const MAX_REDIRECTS = 5;

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

export async function fetchDecisions(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  vendor: string,
): Promise<Response> {
  let target = url;
  for (let hop = 0; ; hop++) {
    const response = await fetchFn(target, { ...init, redirect: "manual" });
    const location = REDIRECTS.has(response.status) ? response.headers.get("location") : null;
    if (!location) {
      return response;
    }
    // The redirect's own body is never read: let its connection go.
    await response.body?.cancel().catch(() => undefined);
    let next: URL;
    try {
      next = new URL(location, target);
    } catch {
      throw new JudgementError(
        "bad_response",
        `${vendor}: the decisions endpoint redirected to an address that is not one`,
        response.status,
      );
    }
    const from = new URL(target).origin;
    if (next.origin !== from) {
      throw new JudgementError(
        "bad_response",
        `${vendor}: the decisions endpoint redirected to another host (${next.origin}); the key is sent only to ${from}, so the redirect was not followed`,
        response.status,
      );
    }
    if (hop >= MAX_REDIRECTS) {
      throw new JudgementError(
        "bad_response",
        `${vendor}: the decisions endpoint redirected more than ${MAX_REDIRECTS} times`,
        response.status,
      );
    }
    target = next.href;
  }
}
