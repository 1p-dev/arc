import type { SessionEntry, SessionPair } from "../config/sessions/types.js";
import { leadKeyOf } from "./session-lineage.js";

/**
 * Pure one-job peer pairing helpers for `teammate(action="start", pairWith=...)`
 * (T-7425d2168ca9). Persistence lives in `sessions/paired-session-store.ts` so
 * lightweight callers (`harness-manager.ts`, `hand-over-session.ts`,
 * `session-report-stamp.ts`) pull in no store or gateway modules.
 */

function sameKey(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = a?.trim().toLowerCase();
  const right = b?.trim().toLowerCase();
  return Boolean(left && right && left === right);
}

/** Read a session's stored `pairedWith` link when it is well-formed. */
export function readSessionPair(entry: SessionEntry | undefined): SessionPair | undefined {
  const pair = entry?.pairedWith;
  if (!pair || typeof pair !== "object") {
    return undefined;
  }
  const sessionKey = typeof pair.sessionKey === "string" ? pair.sessionKey.trim() : "";
  const pairedBy = typeof pair.pairedBy === "string" ? pair.pairedBy.trim() : "";
  return sessionKey && pairedBy ? { sessionKey, pairedBy } : undefined;
}

/**
 * True when `senderEntry` is paired with `recipientKey` by its own current lead
 * (used by `stampReportToLead` so a paired worker handing findings to its
 * partner does not wake the lead with an unreported `session-end` notice).
 */
export function isPairedPartnerOf(senderEntry: SessionEntry | undefined, recipientKey: string): boolean {
  const pair = readSessionPair(senderEntry);
  if (!pair) {
    return false;
  }
  const lead = leadKeyOf(senderEntry);
  return sameKey(pair.sessionKey, recipientKey) && sameKey(pair.pairedBy, lead);
}

/**
 * Resolve an active paired-peer relationship between `senderKey` and
 * `recipientKey` from their stored rows (never from message text).
 *
 * Checks both directions:
 * - Reviewer -> Author: `senderEntry.pairedWith` targets `recipientKey` and
 *   `pairedBy` matches both workers' current lead (`leadKeyOf`).
 * - Author -> Reviewer: `recipientEntry.pairedWith` targets `senderKey` and
 *   `pairedBy` matches both workers' current lead (`leadKeyOf`).
 *
 * Moving either worker under a different lead (`teammate action=move`) changes
 * `leadKeyOf` so paired trust automatically drops without a sweep.
 */
export function resolvePairedPeer(params: {
  senderKey: string;
  senderEntry: SessionEntry | undefined;
  recipientKey: string;
  recipientEntry: SessionEntry | undefined;
}): { pairedBy: string } | undefined {
  const recipientLead = leadKeyOf(params.recipientEntry);
  if (!recipientLead) {
    return undefined;
  }
  const senderPair = readSessionPair(params.senderEntry);
  if (
    senderPair &&
    sameKey(senderPair.sessionKey, params.recipientKey) &&
    sameKey(senderPair.pairedBy, recipientLead) &&
    sameKey(senderPair.pairedBy, leadKeyOf(params.senderEntry))
  ) {
    return { pairedBy: senderPair.pairedBy };
  }
  const recipientPair = readSessionPair(params.recipientEntry);
  if (
    recipientPair &&
    sameKey(recipientPair.sessionKey, params.senderKey) &&
    sameKey(recipientPair.pairedBy, recipientLead) &&
    sameKey(recipientPair.pairedBy, leadKeyOf(params.senderEntry))
  ) {
    return { pairedBy: recipientPair.pairedBy };
  }
  return undefined;
}
