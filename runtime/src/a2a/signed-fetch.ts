/**
 * The client half of the request-auth profile: a `fetch` that signs.
 *
 * WHY A FETCH AND NOT THE SDK'S AUTH HANDLER. `@a2a-js/sdk` 1.1.0 offers
 * `AuthenticationHandler.headers()`, and it takes no arguments: it cannot see
 * the method, the URL or the body, so it cannot produce a signature that binds
 * any of them. The client's `fetchImpl` does see the whole request, so a
 * body-binding profile has to ship there. Anyone reaching for the auth handler
 * to carry an RFC 9421 signature will produce something that verifies nothing;
 * this module exists so that does not happen.
 *
 * REVOCATION REACHES IN-FLIGHT WORK. `assertGrantUsable` runs before every
 * request, so a grant a human revoked stops the next call of an ongoing
 * exchange rather than only the next conversation. `docs/access.md` requires
 * every operation to recheck the current grant scope, resumed downloads
 * included, and a fetch built once at the start of a task would not.
 */

import { resolveProxyFetchFromEnv } from "../infra/net/proxy-fetch.js";
import { type A2aInstanceIdentity } from "./identity.js";
import { signA2aRequest } from "./request-auth.js";

/** Thrown in place of a request when the grant behind it is no longer usable. */
export class A2aGrantRevokedError extends Error {
  constructor(message = "a2a_grant_not_usable") {
    super(message);
    this.name = "A2aGrantRevokedError";
  }
}

export type A2aSignedFetchParams = {
  identity: Pick<A2aInstanceIdentity, "keyId" | "privateKeyPem">;
  /**
   * Checked before every request. False aborts with `A2aGrantRevokedError`.
   * Bind it to `lookupA2aGrantForTarget` for the grant this client serves.
   */
  assertGrantUsable?: () => boolean | Promise<boolean>;
  /**
   * Defaults to the runtime's proxy-aware fetch. An Easy instance may sit
   * behind HTTPS_PROXY, and a peer call that ignored it would be the one
   * outbound request on the box that cannot leave. Only for a test or a
   * transport 02 wires deliberately.
   */
  fetchImpl?: typeof fetch;
  now?: () => number;
};

/**
 * A `fetch` that adds `Content-Digest`, `Signature` and `Signature-Input` to
 * every request. Pass it to the A2A client as `fetchImpl`.
 *
 * The body is read once into bytes and re-sent, because the digest has to cover
 * exactly the bytes that go on the wire: signing a stream and then sending a
 * second read of it is how a digest and a body come apart.
 */
export function createA2aSignedFetch(params: A2aSignedFetchParams): typeof fetch {
  const underlying = params.fetchImpl ?? resolveProxyFetchFromEnv() ?? fetch;
  return async function signedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    if (params.assertGrantUsable && !(await params.assertGrantUsable())) {
      throw new A2aGrantRevokedError();
    }
    const request = new Request(input as RequestInfo, init);
    const body = new Uint8Array(await request.arrayBuffer());
    const headers: Record<string, string> = {};
    request.headers.forEach((value, name) => {
      headers[name.toLowerCase()] = value;
    });
    const signedHeaders = await signA2aRequest({
      method: request.method,
      url: request.url,
      body,
      contentType: headers["content-type"],
      keyId: params.identity.keyId,
      privateKeyPem: params.identity.privateKeyPem,
      headers,
      now: params.now,
    });
    return await underlying(request.url, {
      method: request.method,
      headers: signedHeaders,
      body: request.method === "GET" || request.method === "HEAD" ? undefined : body,
      redirect: "manual",
      signal: request.signal,
    });
  };
}
