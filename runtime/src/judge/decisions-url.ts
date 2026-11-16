import { isJudgementPath } from "../catalog/catalogue-format.js";

/**
 * Where a decisions request goes: the provider's decisions path (its catalogue
 * file's `judgementPath`, else its wire's own) resolved against the base URL
 * its connection names, as a relative URL reference. A path that starts with
 * `/` hangs off the base's origin (OpenRouter's `/api/alpha/decisions`, beside
 * its `/api/v1`); one that does not hangs off the base itself (TypeSafe's
 * `systemone` under `/v1`). The base's own query and fragment are dropped.
 *
 * Undefined when there is no base, the base is not an http(s) address, or the
 * path is not one that stays on the base's host. The key goes with the request,
 * so the answer is never a host the connection did not name: the catalogue's
 * check refuses such a path, and this refuses it again for a path from
 * anywhere else.
 */
export function decisionsUrl(baseUrl: string | undefined, path: string): string | undefined {
  const raw = baseUrl?.trim();
  if (!raw || !isJudgementPath(path)) {
    return undefined;
  }
  let base: URL;
  try {
    base = new URL(raw);
  } catch {
    return undefined;
  }
  if (base.protocol !== "https:" && base.protocol !== "http:") {
    return undefined;
  }
  base.search = "";
  base.hash = "";
  base.pathname = `${base.pathname.replace(/\/+$/, "")}/`;
  const url = new URL(path, base);
  return url.origin === base.origin ? url.href : undefined;
}
