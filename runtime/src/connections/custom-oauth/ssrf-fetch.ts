import { fetchWithSsrFGuard, GUARDED_FETCH_MODE } from "../../infra/net/fetch-guard.js";
import { isBlockedHostnameOrIp, SsrFBlockedError, type LookupFn } from "../../infra/net/ssrf.js";

/**
 * Outbound HTTP helper for custom OAuth token, revocation, and API requests.
 *
 * Every outbound request checks:
 * - plain `https:` on port 443, no userinfo, no wildcards;
 * - exact pinned hostname match (`expectedHost`) when supplied;
 * - non-private/non-local hostname & DNS-pinned public IP (`fetchWithSsrFGuard`, STRICT mode);
 * - zero redirects (`maxRedirects: 0` and 3xx refusal on injected test fetchers).
 */

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export type CustomOAuthGuardedFetchResult = {
  response: Response;
  release: () => Promise<void>;
};

export type CustomOAuthFetchGuardOptions = {
  fetch?: typeof globalThis.fetch;
  lookupFn?: LookupFn;
};

function assertPublicHttpsTarget(url: string, expectedHost?: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Target URL is invalid.");
  }
  if (
    parsed.protocol !== "https:" ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password ||
    (parsed.port !== "" && parsed.port !== "443")
  ) {
    throw new Error("Target URL must be HTTPS on port 443 with no credentials.");
  }
  const hostname = parsed.hostname.toLowerCase();
  if (hostname.includes("*")) {
    throw new Error("Target host must not contain wildcards.");
  }
  if (expectedHost && hostname !== expectedHost.toLowerCase()) {
    throw new SsrFBlockedError(`Target host '${hostname}' does not match pinned host '${expectedHost}'.`);
  }
  if (isBlockedHostnameOrIp(hostname)) {
    throw new SsrFBlockedError(`Blocked private or local host: ${hostname}`);
  }
  return parsed;
}

export async function guardedCustomOAuthRequest(input: {
  url: string;
  expectedHost?: string;
  init?: RequestInit;
  timeoutMs: number;
  signal?: AbortSignal;
  deps?: CustomOAuthFetchGuardOptions;
}): Promise<CustomOAuthGuardedFetchResult> {
  const parsed = assertPublicHttpsTarget(input.url, input.expectedHost);
  const customFetch = input.deps?.fetch;
  const lookupFn = input.deps?.lookupFn;

  if (customFetch && !lookupFn) {
    const response = await customFetch(parsed.toString(), {
      ...input.init,
      redirect: "error",
      ...(input.signal ? { signal: input.signal } : {}),
    });
    if (REDIRECT_STATUSES.has(response.status)) {
      void response.body?.cancel();
      throw new Error("Redirects are not allowed.");
    }
    return { response, release: async () => undefined };
  }

  const guarded = await fetchWithSsrFGuard({
    url: parsed.toString(),
    init: input.init,
    maxRedirects: 0,
    timeoutMs: input.timeoutMs,
    signal: input.signal,
    mode: GUARDED_FETCH_MODE.STRICT,
    pinDns: true,
    auditContext: "connections:custom-oauth",
    auditTarget: parsed.origin,
    ...(customFetch ? { fetchImpl: customFetch } : {}),
    ...(lookupFn ? { lookupFn } : {}),
  });
  return {
    response: guarded.response,
    release: guarded.release,
  };
}
