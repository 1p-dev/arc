import type { RouterAccountRoute } from "./router-provider.types.js";

type PayloadHook = (payload: unknown, model: { id: string }) => unknown;

/**
 * Stream options that send a derived router account's prefix (full-integration S5): the request names
 * `<prefix>/<model>`, which CLIProxyAPI serves from the one account carrying that prefix and strips before the upstream
 * call. Only the payload's `model` changes, and only when it is the call's own id, so nothing is prefixed twice and an
 * outer hook's own model choice is left alone. The same field names the model on every wire: the Anthropic and OpenAI
 * bodies, and the Gemini SDK's params, which put it in the request path. An outer hook that returns a new payload has
 * that object prefixed.
 *
 * One rule for every path that calls a derived account: the agent's own turns (cliproxy's stream wrapper), compaction
 * and one-shot completions. Imports nothing, so plugin code takes it through `plugin-sdk/router-provider`.
 */
export function withRouterAccountPrefix<T extends { onPayload?: unknown }>(
  options: T | undefined,
  route: RouterAccountRoute,
): T {
  const outer = options?.onPayload as PayloadHook | undefined;
  return {
    ...(options as T),
    onPayload: async (payload: unknown, model: { id: string }) => {
      const returned = await outer?.(payload, model);
      const target = returned !== undefined ? returned : payload;
      if (target && typeof target === "object" && !Array.isArray(target)) {
        const body = target as { model?: unknown };
        if (typeof body.model === "string" && body.model === model.id) {
          body.model = `${route.prefix}/${model.id}`;
        }
      }
      return returned;
    },
  };
}

/** Formats a model id with a derived router account's prefix (`a6/gpt-image-2`), idempotent when already prefixed. */
export function prefixRouterModelId(modelId: string, route: RouterAccountRoute): string {
  const prefix = `${route.prefix}/`;
  return modelId.startsWith(prefix) ? modelId : `${prefix}${modelId}`;
}

/** A router's echo of the prefixed id, as the call's own: `a1/gpt-6` on a route for `a1` reads `gpt-6`. */
export function stripRouterAccountPrefix(modelId: string, route: RouterAccountRoute): string {
  const prefix = `${route.prefix}/`;
  return modelId.startsWith(prefix) ? modelId.slice(prefix.length) : modelId;
}
