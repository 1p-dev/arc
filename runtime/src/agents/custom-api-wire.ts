import type { Api } from "@earendil-works/pi-ai";

/**
 * The stock wire behind a custom api that only shapes a request and hands it
 * on, unchanged in kind, to the registry's own stream for that wire (the
 * simple-completion shapers in simple-completion-transport.ts). A router
 * account's transport is chosen by wire, so outbound-transport.ts asks the
 * adapter for this wire, not for the custom name, which no adapter knows.
 *
 * Leaf module: custom-api-registry.ts writes it and outbound-transport.ts
 * reads it, without either importing the other (pi-api-registry.ts imports
 * outbound-transport.ts).
 */
const wireByCustomApi = new Map<string, Api>();

/** Record that `api` hands its request on to `wire`. Idempotent. */
export function recordCustomApiWire(api: Api, wire: Api): void {
  wireByCustomApi.set(api, wire);
}

/** The stock wire `api` hands its request on to, or undefined when it is not such a custom api. */
export function customApiWire(api: Api): Api | undefined {
  return wireByCustomApi.get(api);
}
