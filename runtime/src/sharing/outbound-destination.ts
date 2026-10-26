/**
 * Where a share call may go, and how far a person's vouching reaches there
 * (planning/shared-documents/LOG.md, the rulings of 2026-10-26 22:50 and 23:20,
 * amending D3).
 *
 * A share's addresses are person-approved: a person pasted the link (the ask)
 * and a person approved the join (every address on a roster this instance
 * holds). Two instances behind one router is the ordinary home and office
 * case, where the other one's public name resolves to its LAN address, so
 * the calls take the guard's local-network reach (`personApprovedReach:
 * "lan"`, `a2a/outbound-fetch.ts`): a LAN literal, or a name whose every answer
 * is public or on the LAN, pinned for the request. Loopback, link-local and
 * the special-use ranges stay refused. The two-instance test keeps the literal
 * rule it always had, which is how two instances on one box reach 127.0.0.1.
 *
 * One home for the rule: the share client and the share-files transfer both
 * take their destination here.
 */

import type { A2aOutboundDestination } from "../a2a/outbound-fetch.js";
import { isA2aTwoInstanceTestMode } from "../a2a/two-instance-test-mode.js";

export function shareOutboundDestination(origin: string): A2aOutboundDestination {
  return isA2aTwoInstanceTestMode()
    ? { origin, personApprovedOrigin: true }
    : { origin, personApprovedOrigin: true, personApprovedReach: "lan" };
}
