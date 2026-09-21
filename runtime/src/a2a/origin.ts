/**
 * The one spelling of an A2A origin.
 *
 * Its own leaf module because three layers need it and one of them is the
 * store. It began in `service.ts`, beside the authorization that compares the
 * origin a request arrived at against the one this instance answers for; when
 * the grant gained a RETURN ORIGIN the store had to normalise too, and a store
 * importing the service is a cycle. `service.ts` re-exports it, so the public
 * contract section 01's handoff names is unchanged and there is still one
 * owner of the fact.
 *
 * Nothing here reaches a database, a config file or the network.
 */

/**
 * An origin in the one form both sides compare.
 *
 * Lower-cased host, default port dropped, no path, no trailing slash. Returns
 * null for anything that is not an absolute http(s) URL, and a null on either
 * side denies rather than matching.
 */
export function normalizeA2aOrigin(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }
  try {
    const url = new URL(value.includes("://") ? value : `https://${value}`);
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      return null;
    }
    const defaultPort = url.protocol === "https:" ? "443" : "80";
    const port = url.port && url.port !== defaultPort ? `:${url.port}` : "";
    // A TRAILING DOT IS THE SAME HOST, and the one owner of the spelling is
    // where it has to go. `new URL` keeps `peer.example.` while
    // `normalizeHostname` (the outbound guard's) strips it, so a link pasted
    // with the root label passed the guard pinned to one spelling and then
    // failed at the peer with `wrong_origin`, because the host answers for the
    // other. Not a hole -- the pin compares the two strings raw, so one
    // spelling can never reach an origin approved as the other -- but a
    // confusing failure with no way for either person to see why. Found by the
    // independent review of the outbound guard.
    const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
    return `${url.protocol}//${hostname}${port}`;
  } catch {
    return null;
  }
}
