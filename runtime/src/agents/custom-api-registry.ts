import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, StreamOptions } from "@earendil-works/pi-ai";
import { getApiProvider, registerApiProvider } from "./pi-api-registry.js";

const CUSTOM_API_SOURCE_PREFIX = "player-one-custom-api:";

export function getCustomApiRegistrySourceId(api: Api): string {
  return `${CUSTOM_API_SOURCE_PREFIX}${api}`;
}

/**
 * Registers `streamFn` as the stream for `api`, once. The compaction call is
 * sent on every API (compaction-cache-call-transport.ts), so a stream that
 * keeps state between requests and sends only what is new must say how it is
 * asked for a whole request, where the attempt installs it, as the OpenAI
 * WebSocket stream does.
 */
export function ensureCustomApiRegistered(api: Api, streamFn: StreamFn): boolean {
  if (getApiProvider(api)) {
    return false;
  }

  registerApiProvider(
    {
      api,
      stream: (model, context, options) =>
        streamFn(model, context, options) as unknown as ReturnType<
          NonNullable<ReturnType<typeof getApiProvider>>["stream"]
        >,
      streamSimple: (model, context, options) =>
        streamFn(model, context, options as StreamOptions) as unknown as ReturnType<
          NonNullable<ReturnType<typeof getApiProvider>>["stream"]
        >,
    },
    getCustomApiRegistrySourceId(api),
  );
  return true;
}
