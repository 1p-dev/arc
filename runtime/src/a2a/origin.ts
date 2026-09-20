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
    return `${url.protocol}//${url.hostname.toLowerCase()}${port}`;
  } catch {
    return null;
  }
}
