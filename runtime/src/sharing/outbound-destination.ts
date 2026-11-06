/**
 * Where a share call may go, and how far a person's vouching reaches there
 * (private-repo/1p/plans/shared-documents/details/build-log.md, the rulings of 2026-10-26 22:50 and 23:20,
 * amending D3).
 *
 * A share's addresses are person-approved: a person pasted the link (the ask)
 * and a person approved the join (every address on a roster this instance
 * holds). Two instances behind one router is the ordinary home and office
 * case, where the other one's public name resolves to its LAN address, so
 * the calls take the guard's local-network reach (`personApprovedReach:
 * "lan"`, `a2a/outbound-fetch.ts`): a private IPv4 literal, or a name whose
 * every answer is public or private IPv4, pinned for the request. Loopback,
 * link-local, unique-local IPv6 and the special-use ranges stay refused. The two-instance test keeps the literal
 * rule it always had, which is how two instances on one box reach 127.0.0.1.
 *
 * One home for the rule: the share client and the share-files transfer both
 * take their destination here. A refusal goes to an address no person vouched
 * for and takes `shareStrangerDestination`.
 */

import type { A2aOutboundDestination } from "../a2a/outbound-fetch.js";
import { isA2aTwoInstanceTestMode } from "../a2a/two-instance-test-mode.js";

export function shareOutboundDestination(origin: string): A2aOutboundDestination {
  return isA2aTwoInstanceTestMode()
    ? { origin, personApprovedOrigin: true }
    : { origin, personApprovedOrigin: true, personApprovedReach: "lan" };
}

/**
 * An address no person vouched for: a refused asker's, which the asker chose
 * and the person said no to. It keeps the rule from before the LAN reach, a
 * public address only, and a literal only in the two-instance test (the
 * coordinator's correction of 2026-10-26 23:55, LOG.md).
 */
export function shareStrangerDestination(origin: string): A2aOutboundDestination {
  return { origin, personApprovedOrigin: isA2aTwoInstanceTestMode() };
}
