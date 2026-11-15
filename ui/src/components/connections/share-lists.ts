import { useMemo } from "react";

import type { ShareRequestView, ShareView } from "@/components/sharing/share-types";
import { isSharedPublication, type A2aPublicationRow } from "@/lib/a2a-connections";
import { useAgentList } from "@/monitors/hooks";

import { openLinkEligibility } from "./openLinkEligibility";

/** This installation's files shares with somebody waiting to join, in the order `shares.list` answers. */
export function sharesWithJoinRequests(shares: ShareView[], requests: ShareRequestView[]): ShareView[] {
  const waitingOn = new Set(requests.filter((request) => request.state === "pending").map((request) => request.shareId));
  return shares.filter(
    (share) => share.role === "owner" && share.kind === "files" && (waitingOn.has(share.shareId) || share.pendingRequests > 0),
  );
}

/**
 * The sandboxed agents published here that can still be opened to anyone: a
 * published agent the roster says runs here and is in the jail, with no public
 * link yet. One that cannot be opened is not offered at all (operator,
 * 2026-09-23: "no point showing agents there that cant be shared").
 */
export function usePublicLinkCandidates(
  publications: A2aPublicationRow[],
  /** Publications that already have a public link: not offered again. */
  linkedPublicationIds: ReadonlySet<string>,
): A2aPublicationRow[] {
  const roster = useAgentList();
  return useMemo(
    () =>
      publications
        .filter((row) => isSharedPublication(row) && !linkedPublicationIds.has(row.publicationId))
        .filter((row) => openLinkEligibility(roster, row.hostAgentId).allowed),
    [publications, linkedPublicationIds, roster],
  );
}
