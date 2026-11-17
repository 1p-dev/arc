import type { ProviderRuntimeModel } from "player-one/plugin-sdk/plugin-entry";
import { OPENAI_CODEX_BASE_URL } from "./openai-codex-catalog.js";

/**
 * Which rows the LLM endpoint may carry a ChatGPT sign-in to (`carriesSignIn`,
 * plugins/types.ts): the ChatGPT subscription's own connection and nothing that
 * resembles it. The gateway asks this for rows on the Codex wire only, and
 * carries an API key to any row whatever this says.
 */

const PROVIDER_ID = "openai-codex";
const CODEX_WIRE = "openai-codex-responses";

/**
 * The origin (scheme, host and port) a URL names, or undefined when it does not
 * parse or is not one this rule will vouch for.
 *
 * What is refused is what a URL parser reads as a host the string does not
 * show: anything outside printable ASCII (full-width characters and IDN labels
 * that fold into a host), a backslash (which the WHATWG parser the adapter's
 * `fetch` uses reads as a slash) and user information (`user@host`). Nothing
 * legitimate is configured that way. What is accepted is any other spelling
 * that resolves to the same origin: the origin is the parsed one, so an
 * upper-case host, the default port (`:443`), an empty port (`host:`) and a
 * percent-encoded host (`%63hatgpt.com`) all compare equal to the plain form.
 * That is safe because `fetch` resolves them to the same host.
 */
function originOf(url: string | undefined): string | undefined {
  if (!url || !/^[\x21-\x7e]+$/.test(url) || url.includes("\\")) {
    return undefined;
  }
  try {
    const parsed = new URL(url);
    if (parsed.username || parsed.password) {
      return undefined;
    }
    return parsed.origin;
  } catch {
    return undefined;
  }
}

const CHATGPT_SIGN_IN_ORIGIN = originOf(OPENAI_CODEX_BASE_URL);

/**
 * Whether a row is the ChatGPT subscription's own connection: this provider, on
 * the Codex wire, at the origin it signs in to. All three, because each closes a
 * different road to the wrong upstream. An `openai-codex` row on the plain
 * Responses wire would hand the sign-in to the per-token API as a bearer token;
 * another provider on the Codex wire is somebody else's endpoint; and the
 * adapter posts to the row's own base URL, so a row a config moved off the
 * ChatGPT backend would send the token to that host. The origin is compared
 * whole, so plain http, a lookalike host and another port are all refused.
 *
 * Operator, 2026-11-11: a ChatGPT subscription is served to Codex through the
 * endpoint, on the `openai-codex` rows and nowhere else.
 */
export function isChatGptSignInConnection(model: Pick<ProviderRuntimeModel, "provider" | "api" | "baseUrl">): boolean {
  return (
    model.provider === PROVIDER_ID &&
    model.api === CODEX_WIRE &&
    CHATGPT_SIGN_IN_ORIGIN !== undefined &&
    originOf(model.baseUrl) === CHATGPT_SIGN_IN_ORIGIN
  );
}
