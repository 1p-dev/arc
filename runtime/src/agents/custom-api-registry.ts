import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, StreamOptions } from "@earendil-works/pi-ai";
import { recordCustomApiWire } from "./custom-api-wire.js";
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
 *
 * `handsOnTo` names the stock wire a stream that only shapes the request then
 * sends it on through the registry's own stream for (custom-api-wire.ts), so a
 * router account's transport is prepared for that wire.
 */
export function ensureCustomApiRegistered(api: Api, streamFn: StreamFn, options?: { handsOnTo?: Api }): boolean {
  if (options?.handsOnTo) {
    recordCustomApiWire(api, options.handsOnTo);
  }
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
