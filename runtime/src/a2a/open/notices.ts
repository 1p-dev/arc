/**
 * Telling the operator their agent is now on the public internet.
 *
 * THE OPERATOR IS TOLD, NOT ASKED. That is the ruling of 2026-09-20 (a sandboxed public share needs no approval) and it moves the whole weight of this feature onto this
 * file: when a person confirmed the link, the confirmation card WAS the consent
 * and the notice was a receipt. Now the notice is the only moment the operator
 * finds out, so it has to carry what the confirmation card was going to carry.
 *
 * Three facts, and no more: which agent, that an address now exists, and which
 * protections are on and which are off. The address itself is NOT here. The
 * transcript is a model path and `docs/access.md` keeps a secret off it, which
 * is the same rule that keeps a pairing code out of the three pairing cards; the
 * opener is handed the address once in its own answer, and that answer already
 * lands in the operator's own chat when the operator's own agent opened the
 * link. An operator who has lost it rotates.
 *
 * NO NEW CARD TYPE. `a2a-pair-approved` already exists, the UI already draws it,
 * and an open link IS an admission that was granted; the grantee discriminator
 * is the same one `revoked` already carries for a closed link. A fourth typed
 * entry belongs to section 02's transcript contract and would buy nothing here.
 */

import { appendA2aPairingNotice } from "../pairing/notices.js";
import { getA2aPublishedAgent } from "../store/publications.js";
import { describeA2aOpenProtections } from "./limits.js";
import type { A2aOpenPublication } from "./types.js";

/**
 * Append the card that says a public link now exists.
 *
 * Never throws: `appendA2aPairingNotice` swallows its own failures for the
 * reason it states, and a notice that fails must not take the open link with
 * it. The row is the record of what happened.
 */
export async function appendA2aOpenedNotice(params: {
  open: A2aOpenPublication;
  grantId: string;
}): Promise<void> {
  const publication = getA2aPublishedAgent(params.open.publicationId);
  await appendA2aPairingNotice({
    kind: "approved",
    grantId: params.grantId,
    grantee: "open",
    openedDetail: describeA2aOpenProtections(params.open.caps),
    // No peer to name: the grantee is the reserved literal and the open arm of
    // `noticeText` does not read this.
    peerLabel: "",
    // The PUBLICATION rather than a rendered label, so the notice module derives
    // the name from it and from the direction. Passing a label here was the
    // older shape and showed an operator the neutral default for their own
    // agent.
    publication,
    direction: "export",
  });
}
