/**
 * What a `chat.send` caller that says it is the ACP bridge may state of its turn's provenance. The bridge is known
 * only by its own connect frame (`isAcpBridgeClient`, `chat.ts`), which any connection can send, so the claim is held
 * to the bridge's own shape: nothing in it can make a turn inside or reach a coding harness or the paired computer.
 */

import { clientStatedProvenanceRefusal } from "../../sessions/input-provenance.js";

/** The channel the bridge files its turns under (`acp/translator.ts`). */
const ACP_BRIDGE_SOURCE_CHANNEL = "acp";

/**
 * Pure. Why a provenance the bridge states is refused, or undefined when it is the bridge's own shape: an external
 * user's, on the bridge's channel, with its session id and tool name. Any other kind (another session's, the
 * runtime's own entry, a peer's) or any other field (an origin, a driver, makers, an author) is the runtime's to
 * stamp, so a connection claiming the bridge can state none of them.
 */
export function acpBridgeProvenanceRefusal(provenance: unknown): string | undefined {
  const refusal = clientStatedProvenanceRefusal(provenance);
  if (refusal || provenance === undefined) {
    return refusal;
  }
  const record = provenance as Record<string, unknown>;
  if (record.sourceChannel !== undefined && record.sourceChannel !== ACP_BRIDGE_SOURCE_CHANNEL) {
    return `the bridge's provenance is filed under the ${ACP_BRIDGE_SOURCE_CHANNEL} channel`;
  }
  return undefined;
}
