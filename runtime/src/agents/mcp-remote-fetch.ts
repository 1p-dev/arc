/**
 * The transport under every remote MCP server: the outbound guard
 * (`a2a/outbound-fetch.ts`), pinned to the server's own origin, public
 * addresses only, no redirects, capped like a signed request. A server bound
 * to a signed-request destination signs on top of the same guard
 * (`signed-requests/signed-fetch.ts`); this is the unsigned case.
 *
 * Reached through `mcp-client.runtime.ts`, so the guard stays out of the
 * gateway's eager graph.
 */

import { createA2aGuardedFetch } from "../a2a/outbound-fetch.js";
import type { LookupFn } from "../infra/net/ssrf.js";
import { SIGNED_REQUEST_CAPS } from "../signed-requests/signed-fetch.js";

export function createRemoteMcpFetch(params: {
  origin: string;
  fetchImpl?: typeof fetch;
  lookupFn?: LookupFn;
}): typeof fetch {
  return createA2aGuardedFetch({
    destination: { origin: params.origin, personApprovedOrigin: false },
    caps: SIGNED_REQUEST_CAPS,
    auditContext: "remote-mcp",
    ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
    ...(params.lookupFn ? { lookupFn: params.lookupFn } : {}),
  });
}
