/**
 * Re-export only. The header-map reader moved into core with the URL
 * reconstruction that uses it, so the runtime has one of each rather than two.
 * See `player-one/plugin-sdk/forwarded-url`.
 */
export { getHeader, type HttpHeaderMap } from "player-one/plugin-sdk/forwarded-url";
