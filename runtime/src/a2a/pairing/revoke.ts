/**
 * Ending a grant, with the authorization every other mutation has.
 *
 * `a2a.grant.revoke` was the one mutation that reached the store directly:
 * publish, unpublish, pair.request, pair.claim and imported.remove all pass a
 * caller into a function that calls `authorizeA2aPairingManagement`, and revoke
 * called `revokeA2aGrantById` with nothing in front of it. Its only gate was
 * the gateway's scope check, which `authorizeGatewayMethod` skips entirely when
 * a dispatch carries no connect frame. Nothing dispatches that way today; what
 * matters is that a future tightening of management authorization would have
 * applied to five of six mutations, and nobody would have noticed which one it
 * missed. The independent review of chunks B and C counted them.
 *
 * It also puts the card in one place. The RPC handler and the roster removal
 * each wrote their own revoked notice, with the direction worked out
 * separately; the direction is on the grant, so it is read from there.
 */

import { A2A_INCOMING_GRANT_DIRECTION, isA2aGrantUsable } from "../../canon/a2a-grant-state.js";
import { emitAgentsUpdated } from "../../infra/domain-events/publishers.js";
import { a2aGranteeLabel, isA2aOpenGranteePeerId } from "../open/types.js";
import { revokeA2aGrantById } from "../service.js";
import { getA2aGrant, getA2aImportedAgentByGrant } from "../store/grants.js";
import { getA2aPeer } from "../store/peers.js";
import { getA2aPublishedAgent } from "../store/publications.js";
import type { A2aGrant } from "../store/types.js";
import { authorizeA2aPairingManagement, type A2aPairingCaller } from "./authz.js";
import { appendA2aPairingNotice } from "./notices.js";

export type A2aRevokeResult =
  | { ok: true; grant: A2aGrant; alreadyEnded: boolean }
  | { ok: false; reason: "missing_scope" | "unknown_grant"; scope?: string };

export async function revokeA2aGrantForCaller(input: {
  grantId: string;
  caller: A2aPairingCaller;
  now?: () => number;
}): Promise<A2aRevokeResult> {
  const authorized = authorizeA2aPairingManagement(input.caller);
  if (!authorized.ok) {
    return { ok: false, reason: "missing_scope", scope: "scope" in authorized ? authorized.scope : undefined };
  }
  const before = getA2aGrant(input.grantId);
  const grant = await revokeA2aGrantById(input.grantId, input.now);
  if (!grant) {
    return { ok: false, reason: "unknown_grant" };
  }
  // The card is for the transition, not for the state: revoking something
  // already revoked is idempotent and says nothing new.
  const alreadyEnded = !before || !isA2aGrantUsable(before.state);
  if (!alreadyEnded) {
    const publication = getA2aPublishedAgent(grant.publicationId);
    const peer = getA2aPeer(grant.granteePeerId);
    // An open grant has no peer row behind it, so the ordinary fallback would
    // tell an operator that a grant to "a peer" was revoked when what ended is
    // a public address. One owner for both halves of that: `open/types.ts`.
    const isOpen = isA2aOpenGranteePeerId(grant.granteePeerId);
    await appendA2aPairingNotice({
      kind: "revoked",
      grantId: grant.grantId,
      // Only an export's return address is the grantee's; an import's is ours.
      peerLabel: a2aGranteeLabel(
        grant.granteePeerId,
        peer,
        grant.direction === A2A_INCOMING_GRANT_DIRECTION ? grant.returnOrigin : undefined,
      ),
      publication,
      direction: grant.direction,
      ...(isOpen ? { grantee: "open" as const } : {}),
    });
    // An import grant is the only thing that makes a rostered agent usable, so
    // ending one changes what the roster means even though the row stays. The
    // pages that draw that row are told, the same way an import and a removal
    // tell them. Asked of the registration rather than of the direction: a
    // grant we hold for somebody else's agent is the export side and changes no
    // row here, and the store already answers which is which.
    const imported = getA2aImportedAgentByGrant(grant.grantId);
    if (imported) {
      emitAgentsUpdated({ action: "a2a_import_revoked", agentId: imported.localAgentId });
    }
  }
  return { ok: true, grant, alreadyEnded };
}
