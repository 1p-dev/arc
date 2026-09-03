/**
 * The Fold endpoints this instance registers as its own, named once.
 *
 * An instance is configured with a Fold of its own (`FOLD_URL`, or `fold.url`
 * in the config) and may register further ones in `FOLD_ENDPOINTS`. It holds a
 * token for each of them (`fold-endpoint-credentials.ts`), which is what makes
 * "on this instance" a useful fact about a Fold source: a project on one of
 * these endpoints can be opened with a credential the instance already has,
 * with nothing captured from a browser and nothing to enter.
 *
 * The descriptor list was derived inside `resolveFoldEndpoints`. It is here
 * because three callers now need it -- the catalogue sync, the source-policy
 * classification and the credential fallback -- and a second derivation of
 * "which endpoints are ours" is exactly the shape of defect issue #688 was.
 *
 * Not to be confused with the credential migration's own `parseExtraEndpoints`
 * (`fold-endpoint-credentials.ts`), which enumerates endpoints in order to move
 * their tokens into the vault, config-sourced ones included. This list is the
 * routing question: which endpoints does this instance speak to.
 */

import { getFoldBaseUrl } from "./fold-endpoint-url.js";

export type FoldEndpointDescriptor = {
  url: string;
  /** Name of the env var holding the token (e.g. "FOLD_TOKEN"). */
  tokenVar: string;
  label?: string;
};

/**
 * The comparable form of an endpoint URL.
 *
 * Sources store `endpoint_url` through `normalizeFoldEndpointUrl`
 * (context-sources/store.ts), which lowercases the protocol and host, drops any
 * query and fragment and strips the trailing slash. Configured endpoints are
 * raw strings. Both sides go through this before they are compared, so a
 * configured `https://Fold.example.test/` matches a stored
 * `https://fold.example.test`. A value that is not a URL at all is compared as
 * trimmed text rather than thrown away: an unparseable endpoint belongs to
 * nobody and must simply not match.
 */
export function foldEndpointKey(value: string | null | undefined): string {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) {
    return "";
  }
  try {
    const parsed = new URL(raw);
    parsed.hash = "";
    parsed.search = "";
    parsed.protocol = parsed.protocol.toLowerCase();
    parsed.hostname = parsed.hostname.toLowerCase();
    parsed.pathname = parsed.pathname.replace(/\/+$/, "") || "/";
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return raw.toLowerCase();
  }
}

/**
 * Every Fold endpoint this instance is configured to speak to.
 *
 * Synchronous and credential-free on purpose: it answers "is this endpoint
 * ours", which the source listing needs on every management call, while
 * resolving the token is an async vault read the caller does only when it is
 * about to open a connection. `resolveFoldEndpoints` keeps the credential
 * filter for the catalogue sync, which must not try an endpoint it cannot
 * authenticate.
 */
export function listInstanceFoldEndpoints(): FoldEndpointDescriptor[] {
  const descriptors: FoldEndpointDescriptor[] = [];

  const url = getFoldBaseUrl();
  if (url) {
    descriptors.push({ url, tokenVar: "FOLD_TOKEN", label: "local" });
  }

  const extra = process.env.FOLD_ENDPOINTS?.trim();
  if (extra) {
    try {
      const parsed = JSON.parse(extra);
      if (Array.isArray(parsed)) {
        for (const ep of parsed) {
          if (ep.url && ep.tokenVar) {
            descriptors.push({
              url: ep.url,
              tokenVar: ep.tokenVar,
              label: ep.label ?? new URL(ep.url).hostname,
            });
          }
        }
      }
    } catch {
      // Malformed JSON -- skip
    }
  }

  return descriptors;
}

/** The instance's descriptor for one endpoint URL, or null when it is a Fold
 *  belonging to somebody else. */
export function findInstanceFoldEndpoint(url: string | null | undefined): FoldEndpointDescriptor | null {
  const key = foldEndpointKey(url);
  if (!key) {
    return null;
  }
  return listInstanceFoldEndpoints().find((endpoint) => foldEndpointKey(endpoint.url) === key) ?? null;
}

/** Whether a Fold source's endpoint is one this instance registers. */
export function isInstanceFoldEndpoint(url: string | null | undefined): boolean {
  return findInstanceFoldEndpoint(url) !== null;
}
