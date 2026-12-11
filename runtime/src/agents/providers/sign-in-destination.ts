import { curatedRowsForProvider } from "../../catalog/curated-models.js";
import { customApiWire } from "../custom-api-wire.js";
import { normalizeProviderId } from "../provider-id.js";
import { getKnownProvider, officialProviderEndpoints } from "./known-providers.js";
import { providerNeedsDispatchSeam } from "./provider-dispatch.js";

/**
 * Where a sign-in may be sent: the one rule, read where a model and its credential meet (`getApiKeyForModel` in
 * `model-auth.ts`), which an agent's turn and Arc's endpoint both pass (#165 review, the orchestrator's decision on
 * the 2026-11-11 review's containment).
 *
 * A sign-in (an OAuth or token credential: a Claude or ChatGPT subscription, an xAI or MiniMax sign-in, a setup
 * token) goes only to its provider's own service: an address of `officialProviderEndpoints` (its default base URL,
 * the path of each wire it serves apart, a region its card offers), over one of its own APIs (its entry's, its
 * `otherApis` and its catalogue rows'). A base URL or an API the config names otherwise (`models.providers.<id>` in 1p.json, which an
 * agent can write, or a stored connection) never carries one: the model is refused with a plain sentence, and the
 * run moves to another account. An API key follows such a base URL, as an operator's proxy needs. A provider with no
 * known entry has no address of its own Arc knows, so its sign-in is refused.
 */

/** Where a credential would be sent: the model's provider, API and base URL. */
export type SignInTarget = { provider: string; api: string; baseUrl?: string };

/** The credential kinds that are a sign-in rather than an API key. */
const SIGN_IN_MODES: ReadonlySet<string> = new Set(["oauth", "token"]);

/** A model refused a sign-in, with the sentence that says why. Not a failover of the account: the next is tried. */
export class SignInDestinationRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SignInDestinationRefusedError";
  }
}

/**
 * The origin (scheme, host and port) a URL names, or undefined where this rule will not vouch for it: anything
 * outside printable ASCII (full-width characters, IDN labels that fold into a host), a backslash (the WHATWG parser
 * the adapters' `fetch` uses reads it as a slash) and user information (`user@host`), each of which a parser can
 * read as a host the string does not show. Any other spelling of the same origin (an upper-case host, `:443`) is
 * the same origin, since `fetch` goes to the same host.
 */
export function signInOrigin(url: string | undefined): string | undefined {
  if (!url || !/^[\x21-\x7e]+$/.test(url) || url.includes("\\")) {
    return undefined;
  }
  try {
    const parsed = new URL(url);
    return parsed.username || parsed.password ? undefined : parsed.origin;
  } catch {
    return undefined;
  }
}

const FIXED_ORIGIN_HTTPS_RE = /^https:\/\/([^/]+)(\/.*)?$/i;
const FIXED_ORIGIN_AUTHORITY_RE = /^[A-Za-z0-9.-]+(?::443)?$/;

/**
 * Normalized canonical key (`https://<origin><path-without-trailing-slash>`)
 * for a fixed-origin hosted provider URL, or undefined when the URL is not
 * strictly HTTPS on default port 443, carries userinfo/query/hash/backslashes/
 * percent-encoding/dot-segments/non-ASCII, or fails to parse.
 */
export function fixedOriginUrlKey(url: string | undefined): string | undefined {
  const origin = signInOrigin(url);
  if (
    !origin ||
    !origin.startsWith("https://") ||
    !url ||
    url.includes("@") ||
    url.includes("?") ||
    url.includes("#") ||
    url.includes("%")
  ) {
    return undefined;
  }
  const structure = FIXED_ORIGIN_HTTPS_RE.exec(url);
  if (!structure || !FIXED_ORIGIN_AUTHORITY_RE.test(structure[1])) {
    return undefined;
  }
  const rawPath = structure[2] ?? "";
  if (rawPath && rawPath.split("/").some((segment) => segment === "." || segment === "..")) {
    return undefined;
  }
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || parsed.port !== "" || parsed.search || parsed.hash) {
      return undefined;
    }
    const pathname = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${pathname}`;
  } catch {
    return undefined;
  }
}

/** The host a URL names, for the sentence: never its user information, and never an unreadable string as it is. */
function hostOf(url: string): string {
  try {
    return new URL(url).host || "an address Arc cannot read";
  } catch {
    return "an address Arc cannot read";
  }
}

/** The APIs a known provider's own service is reached over: its entry's, its per-wire paths', its others' and its rows'. */
function ownApis(provider: string): Set<string> {
  const known = getKnownProvider(provider);
  return new Set(
    [
      known?.api,
      ...Object.keys(known?.baseUrlByApi ?? {}),
      ...(known?.otherApis ?? []),
      ...curatedRowsForProvider(provider).map((row) => row.api),
    ].filter((api): api is string => Boolean(api)),
  );
}

/**
 * Why a credential of `mode` may not be sent for `model`, as a sentence for the operator, or undefined when it may.
 * A model with no base URL goes to its adapter's own default, the provider's, and passes.
 */
export function signInDestinationRefusal(model: SignInTarget, mode: string): string | undefined {
  const provider = normalizeProviderId(model.provider);
  const known = getKnownProvider(provider);
  const fixedOrigin = known?.fixedOrigin === true;
  if (!SIGN_IN_MODES.has(mode) && !fixedOrigin) {
    return undefined;
  }
  if (!known) {
    return `A sign-in for ${model.provider} is sent only to that provider's own service, and Arc knows no address of its own for it. Connect an API key to use it.`;
  }
  const name = known.displayName;
  const apis = ownApis(provider);
  // A one-shot call's shaping api is judged by the stock wire it hands its request on to (custom-api-wire.ts);
  // the address below is still checked as for any other call.
  if (apis.size > 0 && !apis.has(customApiWire(model.api) ?? model.api)) {
    if (fixedOrigin) {
      return `${name}'s credentials are sent only over ${name}'s own APIs, and this model is set to use ${model.api}.`;
    }
    return `${name}'s sign-in is sent only over ${name}'s own API, and this model is set to use ${model.api}. Connect an API key to use it that way, or remove the API from the provider's settings.`;
  }
  if (fixedOrigin) {
    if (!model.baseUrl) {
      return `${name}'s credentials require an approved HTTPS endpoint on ${name}'s service, and this model has no baseUrl.`;
    }
    const key = fixedOriginUrlKey(model.baseUrl);
    const officialFixed = new Set(
      officialProviderEndpoints(provider)
        .map((url) => fixedOriginUrlKey(url))
        .filter((entry): entry is string => entry !== undefined),
    );
    if (key && officialFixed.has(key)) {
      return undefined;
    }
    return `${name}'s credentials are sent only over HTTPS to ${name}'s approved service endpoints, and this model is set to go to ${hostOf(model.baseUrl)}.`;
  }
  // A provider whose host is set at dispatch (GitHub Copilot: the host GitHub names for the account) is sent to its own
  // hosts and no other by that seam, on every path (`provider-dispatch.ts`), so the address here is not where it goes.
  if (!model.baseUrl || providerNeedsDispatchSeam(provider)) {
    return undefined;
  }
  const origin = signInOrigin(model.baseUrl);
  const official = new Set(officialProviderEndpoints(provider).map((url) => signInOrigin(url)));
  if (origin && official.has(origin)) {
    return undefined;
  }
  return `${name}'s sign-in is sent only to ${name}'s own service, and this model is set to go to ${hostOf(model.baseUrl)}. Connect an API key to use that address, or remove it from the provider's settings.`;
}

/** Throws the refusal, as `SignInDestinationRefusedError`, when a credential of `mode` may not be sent for `model`. */
export function assertSignInDestination(model: SignInTarget, mode: string): void {
  const refusal = signInDestinationRefusal(model, mode);
  if (refusal) {
    throw new SignInDestinationRefusedError(refusal);
  }
}
