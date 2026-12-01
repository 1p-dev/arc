import { loadConfig } from "../config/config.js";
import { resolveStorePath, SessionStore, type SessionEntry, type SessionPair } from "../config/sessions.js";
import { loadSessionEntry } from "../gateway/session-utils.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { leadKeyOf } from "./session-lineage.js";

/**
 * One-job peer pairing set at `teammate(action="start", pairWith=...)`
 * (T-7425d2168ca9): stored only on the started session's row (`pairedWith`),
 * leaving `leadKeyOf` pointing to the lead that started it and leaving the
 * partner's row untouched.
 */

function sameKey(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = a?.trim().toLowerCase();
  const right = b?.trim().toLowerCase();
  return Boolean(left && right && left === right);
}

function storePathOf(sessionKey: string): string {
  return resolveStorePath(loadConfig().session?.store, { agentId: parseAgentSessionKey(sessionKey)?.agentId });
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

/** Write `pairedWith` onto a newly created session's row under the store lock. False if no row exists. */
export async function writePairedWith(params: {
  sessionKey: string;
  partnerSessionKey: string;
  pairedBy: string;
}): Promise<boolean> {
  const partnerSessionKey = params.partnerSessionKey.trim();
  const pairedBy = params.pairedBy.trim();
  if (!partnerSessionKey || !pairedBy) {
    return false;
  }
  const written = await SessionStore.update(storePathOf(params.sessionKey), params.sessionKey, async () => ({
    pairedWith: { sessionKey: partnerSessionKey, pairedBy },
  }));
  return written !== null;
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
 *   `pairedBy` matches the recipient's current lead (`leadKeyOf`).
 * - Author -> Reviewer: `recipientEntry.pairedWith` targets `senderKey` and
 *   `pairedBy` matches the recipient's current lead (`leadKeyOf`).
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

/** Read a session's stored row by point lookup (mirrors `arc-team-store.ts`). */
export function readPairedSessionEntryFromStore(sessionKey: string): SessionEntry | undefined {
  return loadSessionEntry(sessionKey).entry;
}
