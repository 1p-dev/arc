import type { PerMessageDeflateOptions } from "ws";
import { logAcceptedEnvOption } from "../infra/env.js";
import { parseBooleanValue } from "../utils/boolean.js";

/**
 * Runtime WebSocket frame compression.
 *
 * `permessage-deflate` (RFC 7692) is the ONLY compression extension the
 * WebSocket protocol defines, and the only one `ws` implements. There is no
 * brotli/gzip for WS frames: those are HTTP `Content-Encoding` schemes and no
 * browser negotiates them on a WS upgrade. So "enable compression" here means
 * permessage-deflate or nothing.
 *
 * `ws` defaults `perMessageDeflate` to `false` because, with context takeover
 * left on, each connection retains a zlib (de)flate context for its lifetime
 * (~tens to a few hundred KB each) and the extension has known
 * compression-DoS shapes. We default it ON in the G1 fork but in a
 * memory-bounded mode that closes that surface.
 *
 * Controlled by env (runtime restart to apply):
 *   PLAYER_ONE_GATEWAY_WS_COMPRESSION
 *     unset / "deflate" / "on" / "1" / "true" / "yes" -> bounded deflate (default)
 *     "max" / "deflate-max"                           -> max-ratio deflate
 *     "off" / "0" / "false" / "no" / "none"           -> disabled (upstream default)
 *   PLAYER_ONE_GATEWAY_WS_COMPRESSION_THRESHOLD
 *     integer bytes; frames below this are sent uncompressed. Overrides the
 *     per-mode default (bounded: 1024, max: 256).
 */
export type GatewayWsCompressionMode = "off" | "deflate" | "deflate-max";

const COMPRESSION_ENV = "PLAYER_ONE_GATEWAY_WS_COMPRESSION";
const THRESHOLD_ENV = "PLAYER_ONE_GATEWAY_WS_COMPRESSION_THRESHOLD";

/** Bound concurrent zlib operations regardless of connection count. */
const CONCURRENCY_LIMIT = 10;
const DEFAULT_THRESHOLD_BOUNDED = 1024;
const DEFAULT_THRESHOLD_MAX = 256;

export function resolveGatewayWsCompressionMode(raw?: string): GatewayWsCompressionMode {
  const normalized = raw?.trim().toLowerCase();
  if (!normalized) {
    // G1 default: enabled, memory-bounded.
    return "deflate";
  }
  if (normalized === "max" || normalized === "deflate-max") {
    return "deflate-max";
  }
  if (normalized === "none" || parseBooleanValue(normalized) === false) {
    return "off";
  }
  // "deflate", "on", "1", "true", "yes", or any unrecognised value -> bounded.
  return "deflate";
}

function resolveThreshold(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const n = Number(raw);
  if (Number.isFinite(n) && n >= 0) {
    return Math.floor(n);
  }
  return fallback;
}

/**
 * Build the `perMessageDeflate` option for the runtime `WebSocketServer`.
 * Returns `false` when compression is disabled.
 *
 * Memory is bounded two ways, independent of how many clients connect:
 *  - `serverNoContextTakeover` + `clientNoContextTakeover` stop `ws` from
 *    retaining a per-connection zlib context between frames (the dominant
 *    cost), so the window/memLevel defaults are kept for good ratio on large
 *    frames rather than shrunk.
 *  - `concurrencyLimit` caps the number of live zlib streams.
 */
export function resolveGatewayWsPerMessageDeflate(
  env: NodeJS.ProcessEnv = process.env,
): false | PerMessageDeflateOptions {
  const mode = resolveGatewayWsCompressionMode(env[COMPRESSION_ENV]);
  if (mode === "off") {
    return false;
  }
  logAcceptedEnvOption({
    key: COMPRESSION_ENV,
    description: "gateway WebSocket frame compression (permessage-deflate)",
  });

  if (mode === "deflate-max") {
    // Context takeover left ON: the deflate dictionary persists across frames,
    // so even small streamed JSON deltas compress well. Costs a retained zlib
    // context per connection (the memory/DoS trade-off).
    return {
      concurrencyLimit: CONCURRENCY_LIMIT,
      threshold: resolveThreshold(env[THRESHOLD_ENV], DEFAULT_THRESHOLD_MAX),
    };
  }

  // Bounded (default): no context takeover, so no per-connection zlib state is
  // retained; big frames (history loads, tool output) still compress well.
  return {
    serverNoContextTakeover: true,
    clientNoContextTakeover: true,
    concurrencyLimit: CONCURRENCY_LIMIT,
    threshold: resolveThreshold(env[THRESHOLD_ENV], DEFAULT_THRESHOLD_BOUNDED),
  };
}
