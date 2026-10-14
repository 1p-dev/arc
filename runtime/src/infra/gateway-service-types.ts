import { NATIVE_APP_GATEWAY_SERVICE_TYPE } from "../canon/legacy-names.js";

/**
 * The DNS-SD service types the gateway is found by, each without its leading
 * `_` and protocol. The one owner: the mDNS advertiser (`bonjour.ts`), the
 * wide-area zone (`widearea-dns.ts`) and discovery (`bonjour-discovery.ts`)
 * all read these, so a build always finds what it advertises.
 */

/** This product's own type, `_player-one-gw._tcp`. */
export const GATEWAY_SERVICE_TYPE = "player-one-gw";

/**
 * The type mDNS advertises: the held one installed native node apps browse.
 * Only one type is advertised, because the responder (ciao) probes each
 * service's host name against its own announced services, and a second
 * service on the same host name is renamed as a conflict (`host (2)`).
 */
export const GATEWAY_ADVERTISED_SERVICE_TYPE = NATIVE_APP_GATEWAY_SERVICE_TYPE;

/**
 * Every type the gateway is published under in a wide-area zone and browsed
 * for, this product's first. A build that advertises either is found.
 */
export const GATEWAY_SERVICE_TYPES: readonly string[] = [GATEWAY_SERVICE_TYPE, NATIVE_APP_GATEWAY_SERVICE_TYPE];

/** The service name a DNS-SD tool takes and prints, `_<type>._tcp`. */
export function gatewayServiceName(type: string): string {
  return `_${type}._tcp`;
}
