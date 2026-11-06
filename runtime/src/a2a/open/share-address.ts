/**
 * The address a share of the fold's kinds is reached at, for a token core's
 * link derivation hands it (private-repo/1p/plans/shared-documents/ D1, Q12, lanes/fold.md
 * F3 and F12): a public link keeps the open route, `/__a2a__/open/<token>`, so
 * the web SDK and stock A2A clients keep working; a chat invite is core's
 * `/__a2a__/join/<token>` carrying its host agent, `?agent=<hostAgentId>`, which
 * the joiner routes by. Files shares use core's link as it is, so they have no
 * entry here.
 */

import type { ShareRecord } from "../../sharing/store-rows.js";
import { a2aChatShareUrl } from "../invites/link.js";
import { a2aOpenUrl } from "./types.js";

export type ShareAddress = (origin: string, token: string) => string;

/** The kind's address builder, or undefined for a kind that uses core's join link. */
export function foldedShareAddress(share: Pick<ShareRecord, "kind" | "agentId">): ShareAddress | undefined {
  if (share.kind === "agent") {
    return (origin, token) => a2aOpenUrl({ origin, token });
  }
  if (share.kind === "chat") {
    // The invite's row names the published agent by its host id (`invites.ts`).
    return (origin, token) => a2aChatShareUrl({ origin, token, hostAgentId: share.agentId });
  }
  return undefined;
}
