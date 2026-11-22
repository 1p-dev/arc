import { harnessDefinitionOf } from "../canon/harnesses/index.js";
import { harnessOfSeat } from "../seat-keys/harness-session-seat.js";
import { readSeatKeyRow } from "../seat-keys/store.js";
import type { SeatKeyRow } from "../seat-keys/types.js";
import type { ProtocolProxyEndpoint } from "./protocol-proxy-endpoints.js";

/**
 * Whether an authenticated key may call an endpoint: any key with the scope, unless the endpoint names its callers.
 * One whose callers are `own-harness` (the Gemini surface) takes only a live harness session's key whose harness speaks
 * that surface, read from the key's own seat (`harness:<name>`, fixed when the key was made), never from anything in the
 * request: an ordinary API key, a key of a harness that speaks another surface and an ended seat's key are all refused.
 * Run inside the key check (`acceptApiKey`), so a refusal counts as a failed authentication and is not metered. Fails
 * closed on a storage fault.
 */
export function keyMayCallSurface(
  endpoint: Pick<ProtocolProxyEndpoint, "id" | "callers">,
  apiKeyId: string,
  readSeat: (keyId: string) => SeatKeyRow | undefined = readSeatKeyRow,
): boolean {
  if (endpoint.callers !== "own-harness") {
    return true;
  }
  try {
    const seat = readSeat(apiKeyId);
    const harness = seat && seat.endedAt === undefined ? harnessOfSeat(seat) : undefined;
    return harness !== undefined && harnessDefinitionOf(harness)?.endpoint?.surface === endpoint.id;
  } catch {
    return false;
  }
}
