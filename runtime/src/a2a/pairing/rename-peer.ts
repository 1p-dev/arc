/**
 * Naming a connection, on this instance, after the pairing.
 *
 * A connection's name here is `a2a_peers.label`. It is shown beside the other
 * side's name in a shared chat and on the Connections page, and an unlabelled
 * connection is named by the other side's host. Until this, nothing could set
 * it once a pairing had finished: an incoming request never carries a name
 * (nothing the asker sends is a name for itself), so every connection a person
 * approved was an address for ever.
 *
 * ONE FUNCTION FOR THE PAGE AND THE TOOL. `a2a.peer.rename` and the
 * `a2a_connections` tool's `rename` both come here, with the same authorisation
 * every other management mutation has (`authz.ts`).
 *
 * THE LABEL STAYS HERE. It is this instance's name for somebody else and is
 * never sent to them; nothing on the wire reads this column.
 *
 * The text rule is the one other people's names are held to
 * (`../peer-text.ts`): trimmed, bounded, and refused rather than repaired when
 * it carries a control or reordering character, because it is drawn on one
 * line beside a name a peer chose.
 */

import { A2A_PEER_LABEL_MAX_CHARS, readA2aPeerText } from "../peer-text.js";
import { getA2aPeer, setA2aPeerLabel } from "../store/peers.js";
import type { A2aPeer } from "../store/types.js";
import { authorizeA2aPairingManagement, type A2aPairingCaller } from "./authz.js";

export type A2aPeerRenameResult =
  | { ok: true; peer: A2aPeer }
  | { ok: false; reason: "missing_scope" | "unknown_peer" | "invalid_label"; scope?: string };

export async function renameA2aPeerForCaller(input: {
  peerId: string;
  /** The new name. Null, or text that is empty once trimmed, clears it. */
  label: string | null;
  caller: A2aPairingCaller;
  now?: () => number;
}): Promise<A2aPeerRenameResult> {
  const authorized = authorizeA2aPairingManagement(input.caller);
  if (!authorized.ok) {
    return { ok: false, reason: "missing_scope", scope: "scope" in authorized ? authorized.scope : undefined };
  }
  // This instance's own row is not a connection. It has no name on any page,
  // and a label on it would be a name for ourselves that nothing shows.
  const peer = getA2aPeer(input.peerId);
  if (!peer || peer.isSelf) {
    return { ok: false, reason: "unknown_peer" };
  }
  const trimmed = input.label?.trim() ?? "";
  let label: string | null = null;
  if (trimmed) {
    label = readA2aPeerText(trimmed, A2A_PEER_LABEL_MAX_CHARS);
    if (label === null) {
      return { ok: false, reason: "invalid_label" };
    }
  }
  const renamed = await setA2aPeerLabel({ peerId: peer.peerId, label, ...(input.now ? { now: input.now } : {}) });
  return renamed ? { ok: true, peer: renamed } : { ok: false, reason: "unknown_peer" };
}
