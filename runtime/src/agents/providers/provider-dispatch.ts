import { GITHUB_COPILOT_PROVIDER_ID } from "./github-copilot-api.js";
import { copilotDispatchModel } from "./github-copilot-request.js";

/**
 * The model a provider's request is sent with, at the one seam every provider stream passes
 * (`agents/pi-api-registry.ts`, both the agent's streams and Arc's endpoint's fixed ones): the facts of a provider's
 * API that hold whatever path sends the request, so no path can send it without them. Only GitHub Copilot has any
 * (`github-copilot-request.ts`); every other provider's model is returned as it is.
 */
export function providerDispatchModel<M extends { provider: string; api: string; baseUrl: string }>(
  model: M,
  apiKey?: string,
): M {
  return copilotDispatchModel(model, apiKey);
}

/**
 * Whether a provider's requests must pass that seam: its host and headers are set at dispatch. A path that sends a
 * caller's body and headers as they came (the strict Anthropic forwarder) never serves such a provider.
 */
export function providerNeedsDispatchSeam(provider: string): boolean {
  return provider === GITHUB_COPILOT_PROVIDER_ID;
}
