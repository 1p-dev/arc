/**
 * A public link as the Sharing page sees it: the `agent` slot of a share view
 * (private-repo/1p/plans/shared-documents/ A16, lanes/fold.md "Data shapes"). The old
 * `a2a.open.list` row, keyed now by the share it is.
 *
 * NO TOKEN AND NO HASH: `hasLink` is the whole of what a page needs; the
 * address is re-derived only for a person's own connection on `shares.get`.
 * `eligible` is resolved on every read rather than stored, because an operator
 * can take an agent out of the jail at any moment.
 */

import { getA2aPublishedAgent } from "../store/publications.js";
import { isA2aOpenEligible } from "./eligibility.js";
import { getA2aOpenPublicationByShareId } from "./store.js";
import type { A2aOpenCaps, A2aOpenPublicationState, A2aOpenSuspensionReason } from "./types.js";

export type AgentShareView = {
  publicationId: string;
  /** The local agent behind it, by the name the page's other rows use. */
  hostAgentId: string;
  /** `pending` is a link that never finished opening: it admits nobody, and the next open finishes it. */
  state: A2aOpenPublicationState;
  hasLink: boolean;
  caps: A2aOpenCaps;
  counters: {
    conversations: number;
    turnsUsed: number;
    refusals: number;
    lastRefusalReason?: string;
    lastRefusalAtMs?: number;
  };
  originAllowlist: string[];
  /** A list that will not read is not an empty one: admission refuses outright. */
  originAllowlistUnreadable: boolean;
  visitorNotice?: string;
  restoreWithheldTools: boolean;
  suspensionReason?: A2aOpenSuspensionReason;
  suspendedAtMs?: number;
  allowanceWindowStartedAtMs?: number;
  openedAtMs?: number;
  eligible: boolean;
  createdAtMs: number;
  updatedAtMs: number;
};

/** The link a share of kind `agent` is, or null when the share is not one or its publication is gone. */
export function agentShareView(shareId: string): AgentShareView | null {
  const open = getA2aOpenPublicationByShareId(shareId);
  const publication = open ? getA2aPublishedAgent(open.publicationId) : null;
  if (!open || !publication) {
    return null;
  }
  return {
    publicationId: open.publicationId,
    hostAgentId: publication.hostAgentId,
    state: open.state,
    hasLink: !!open.tokenHash,
    caps: open.caps,
    counters: {
      conversations: open.counters.conversations,
      turnsUsed: open.counters.turnsUsed,
      refusals: open.counters.refusals,
      ...(open.counters.lastRefusalReason ? { lastRefusalReason: open.counters.lastRefusalReason } : {}),
      ...(open.counters.lastRefusalAtMs === undefined ? {} : { lastRefusalAtMs: open.counters.lastRefusalAtMs }),
    },
    originAllowlist: open.originAllowlist,
    originAllowlistUnreadable: open.originAllowlistUnreadable,
    ...(open.visitorNotice ? { visitorNotice: open.visitorNotice } : {}),
    restoreWithheldTools: open.restoreWithheldTools,
    ...(open.suspensionReason ? { suspensionReason: open.suspensionReason } : {}),
    ...(open.suspendedAtMs === undefined ? {} : { suspendedAtMs: open.suspendedAtMs }),
    ...(open.allowanceWindowStartedAtMs === undefined
      ? {}
      : { allowanceWindowStartedAtMs: open.allowanceWindowStartedAtMs }),
    ...(open.openedAtMs === undefined ? {} : { openedAtMs: open.openedAtMs }),
    eligible: isA2aOpenEligible(publication.hostAgentId),
    createdAtMs: open.createdAtMs,
    updatedAtMs: open.updatedAtMs,
  };
}
