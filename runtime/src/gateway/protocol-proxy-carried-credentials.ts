import type { Api, Model } from "@earendil-works/pi-ai";
import { OPENAI_CODEX_REGISTRY_PROVIDER } from "../catalog/register-curated-providers.js";

/**
 * Which credential kinds the LLM endpoint may carry to a model's upstream: the
 * one owner of that rule, for every endpoint. The strict Anthropic path, the
 * translating path and the OpenAI one all read it through
 * `protocol-proxy-inference.ts`.
 */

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

const CHATGPT_SUBSCRIPTION_ORIGIN = originOf(OPENAI_CODEX_REGISTRY_PROVIDER.baseUrl);

/**
 * Whether a row is the ChatGPT subscription's own connection: the `openai-codex`
 * provider, on the Codex wire, at the origin the runtime registers it on
 * (`OPENAI_CODEX_REGISTRY_PROVIDER`). All three, because each closes a different
 * road to the wrong upstream. An `openai-codex` row on the plain Responses wire
 * would hand the sign-in to the per-token API as a bearer token; another
 * provider on the Codex wire is somebody else's endpoint; and the adapter posts
 * to the row's own base URL, so a row a config moved off the ChatGPT backend
 * would send the token to that host. The origin is compared whole, so plain
 * http, a lookalike host and another port are all refused.
 */
export function isChatGptSubscriptionConnection(model: Pick<Model<Api>, "provider" | "api" | "baseUrl">): boolean {
  return (
    model.provider === OPENAI_CODEX_REGISTRY_PROVIDER.id &&
    model.api === OPENAI_CODEX_REGISTRY_PROVIDER.api &&
    CHATGPT_SUBSCRIPTION_ORIGIN !== undefined &&
    originOf(model.baseUrl) === CHATGPT_SUBSCRIPTION_ORIGIN
  );
}

/**
 * Whether a row speaks the Codex wire. The protections that belong to pi-ai's
 * Codex client (its process-wide socket cache) follow the wire, not the
 * connection: every row on it shares that client.
 */
export function usesCodexWire(model: Pick<Model<Api>, "api">): boolean {
  return model.api === OPENAI_CODEX_REGISTRY_PROVIDER.api;
}

/**
 * Whether a credential kind other than a plain API key can be carried to this
 * model's upstream.
 *
 * Two wires, and not as a preference: on each, a built-in adapter sends the sign-in itself.
 *
 * - `anthropic-messages`: the provider's own adapter shapes the request.
 * - The ChatGPT subscription's own connection (`isChatGptSubscriptionConnection`).
 *   pi-ai's Codex client sends the sign-in as a bearer token, takes the
 *   `chatgpt-account-id` header from the token's own claim, sets its
 *   `originator` and user agent over any header a call carries, and builds the
 *   body the backend requires itself (`store: false`, `stream: true`,
 *   `instructions`), so no proxied request can leave one out.
 *
 * Every other adapter would put an OAuth token in `x-api-key`, or in a bearer
 * header bound for a per-token API, so for those the credential must still be
 * a key.
 *
 * Any connected Anthropic account serves Anthropic models. Widened by the operator on 2026-11-11
 * for one more account kind: a ChatGPT subscription is served to Codex through
 * the endpoint, on the `openai-codex` rows and nowhere else. This is where
 * "any type" lives, once, for every endpoint.
 */
export function carriesNonApiKeyCredential(model: Pick<Model<Api>, "provider" | "api" | "baseUrl">): boolean {
  return model.api === "anthropic-messages" || isChatGptSubscriptionConnection(model);
}
