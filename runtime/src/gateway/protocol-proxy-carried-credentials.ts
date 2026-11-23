import type { Api, Model } from "@earendil-works/pi-ai";
import { providerNeedsDispatchSeam } from "../agents/providers/provider-dispatch.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveProviderCarriesSignIn } from "../plugins/provider-runtime.js";
import { errorClass, logProxyEventOnce, PROXY_LOG_EVENTS } from "./protocol-proxy-log-events.js";

/**
 * Which credential kinds the LLM endpoint may carry to a model's upstream: the
 * one owner of that rule, for every endpoint. The strict Anthropic path, the
 * translating path and the OpenAI one all read it through
 * `protocol-proxy-inference.ts`.
 *
 * The rule is the wire's and the provider's together, and this file knows no
 * provider: the wire says whether its built-in adapter can carry a sign-in at
 * all, and on the Codex wire the row's own provider says whether the row is its
 * sign-in's connection (`carriesSignIn`, plugins/types.ts).
 */

/** pi-ai's Codex client: one process-wide socket cache, shared by every row on the wire. */
const CODEX_WIRE: Api = "openai-codex-responses";

/**
 * Whether a row speaks the Codex wire. The protections that belong to pi-ai's
 * Codex client (its process-wide socket cache) follow the wire, not the
 * connection: every row on it shares that client.
 */
export function usesCodexWire(model: Pick<Model<Api>, "api">): boolean {
  return model.api === CODEX_WIRE;
}

/**
 * Whether the row's own provider vouches for carrying its sign-in there. A hook
 * that cannot be resolved or answered is no hook: the row takes a key.
 */
function providerCarriesSignIn(model: Model<Api>, cfg: PlayerOneConfig | undefined): boolean {
  try {
    return resolveProviderCarriesSignIn({ provider: model.provider, config: cfg, model });
  } catch (error) {
    const failure = errorClass(error);
    logProxyEventOnce(PROXY_LOG_EVENTS.signInHookFailed, `${model.provider}|${failure}`, {
      provider: model.provider,
      error: failure,
    });
    return false;
  }
}

/**
 * Whether a credential kind other than a plain API key can be carried to this
 * model's upstream.
 *
 * Two wires, and not as a preference: on each, a built-in adapter sends the sign-in itself.
 *
 * - `anthropic-messages`, every row: the provider's own adapter shapes the request.
 * - The Codex wire, on a row its provider vouches for (`carriesSignIn`). pi-ai's
 *   Codex client sends the sign-in as a bearer token, takes the account header
 *   from the token's own claim, sets its `originator` and user agent over any
 *   header a call carries, and builds the body the backend requires itself, so
 *   no proxied request can leave one out. It posts to the row's own base URL,
 *   which is why the provider, which knows where it signs in, has to say so.
 *
 * - Any wire of a provider whose requests pass the dispatch seam (GitHub
 *   Copilot): the seam sends every request to the account's own host at
 *   GitHub, with Copilot's integration header, over the bearer header the
 *   adapters send a key in, and the sign-in guard holds the API to the
 *   provider's own (`agents/providers/sign-in-destination.ts`). So a Copilot
 *   sign-in serves Copilot CLI its account's GPT rows as a pasted token does
 *   (security review of lane O3, finding 6).
 *
 * Every other adapter would put an OAuth token in `x-api-key`, or in a bearer
 * header bound for a per-token API, so for those the credential must still be
 * a key.
 *
 * Any connected Anthropic account serves Anthropic models. Widened by the operator on 2026-11-11
 * for one more account kind: a ChatGPT subscription is served to Codex through
 * the endpoint, on the `openai-codex` rows and nowhere else (the OpenAI plugin's
 * `chatgpt-sign-in.ts`). This is where "any type" lives, once, for every endpoint.
 */
export function carriesNonApiKeyCredential(model: Model<Api>, cfg?: PlayerOneConfig): boolean {
  if (model.api === "anthropic-messages" || providerNeedsDispatchSeam(model.provider)) {
    return true;
  }
  return usesCodexWire(model) && providerCarriesSignIn(model, cfg);
}
