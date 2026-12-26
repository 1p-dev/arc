/**
 * The sharing service's pure decisions: no I/O, no clock of their own (`now`
 * is a parameter), so each tests with no mocks.
 */

import { normalizeAgentShareUpdate } from "../a2a/open/share-terms.js";
import { classifyAgentShareUpdate, type AgentShareCurrent } from "../a2a/open/update-direction.js";
import type { ShareRecord } from "./store-rows.js";
import {
  SHARE_ASK_LOCAL_EXPIRY_MS,
  SHARE_PUSH_BACKOFF_BASE_MS,
  SHARE_PUSH_BACKOFF_MAX_MS,
  type ShareDocumentState,
  type ShareState,
} from "./types.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/** A share's state at an instant: a live share past its expiry reads as expired before the sweep writes it. */
export function shareStateAt(share: Pick<ShareRecord, "state" | "expiresAt">, now: number): ShareState {
  if (
    (share.state === "active" || share.state === "asked") &&
    share.expiresAt !== null &&
    Number.isFinite(now) &&
    share.expiresAt <= now
  ) {
    return "expired";
  }
  return share.state;
}

/** Whether a share at an instant still lets members in and things move. */
export function isShareLive(share: Pick<ShareRecord, "state" | "expiresAt">, now: number): boolean {
  return shareStateAt(share, now) === "active";
}

/** An expiry from `expiresInDays`: `null` is none, a positive number is days from now. */
export function expiryFromDays(expiresInDays: number | null, now: number): number | null {
  return expiresInDays === null ? null : now + Math.round(expiresInDays * DAY_MS);
}

/** The patch `shares.update` and the tool's `update` carry, before it is applied. */
export type ShareUpdatePatch = {
  documents?: ReadonlyArray<{ filename: string; state: "on" | "off" }>;
  addTabs?: ReadonlyArray<{ tabId: string }>;
  expiresInDays?: number | null;
  name?: string;
  showPresence?: boolean;
  /** Fold's agent-kind arm, read by `normalizeAgentShareUpdate` and classified by `classifyAgentShareUpdate`. */
  agent?: unknown;
};

export type ShareUpdateClass = "widening" | "narrowing" | "none";

/**
 * Whether a patch widens what the share exposes or who it reaches (D8): a
 * document turned on or added, an expiry extended or cleared, a rename (the
 * name is what members see) and presence turned on all widen; a document
 * turned off, an expiry brought forward and presence turned off narrow. A
 * patch with any widening part is widening. An agent-kind arm is classified by
 * fold's `classifyAgentShareUpdate` against the link as it stands
 * (`current.agent`); without it, or when the arm will not read, it is
 * widening, which fails safe.
 */
export function classifyShareUpdate(
  current: {
    expiresAt: number | null;
    name: string;
    showPresence: boolean;
    documents: ReadonlyArray<{ filename: string; state: ShareDocumentState }>;
    /** A public link's current terms, for its arm (fold); absent for every other kind. */
    agent?: AgentShareCurrent | null;
  },
  patch: ShareUpdatePatch,
  now: number,
): ShareUpdateClass {
  let widening = false;
  let narrowing = false;
  const held = new Map(current.documents.map((doc) => [doc.filename, doc.state]));
  for (const doc of patch.documents ?? []) {
    const from = held.get(doc.filename);
    if (from === undefined || from === doc.state) {
      continue;
    }
    if (doc.state === "on") {
      widening = true;
    } else {
      narrowing = true;
    }
  }
  if ((patch.addTabs?.length ?? 0) > 0) {
    widening = true;
  }
  if (patch.expiresInDays !== undefined) {
    const next = expiryFromDays(patch.expiresInDays, now);
    if (next === null) {
      widening ||= current.expiresAt !== null;
    } else if (current.expiresAt === null || next > current.expiresAt) {
      widening = true;
    } else if (next < current.expiresAt) {
      narrowing = true;
    }
  }
  if (patch.name !== undefined && patch.name !== current.name) {
    widening = true;
  }
  if (patch.showPresence !== undefined && patch.showPresence !== current.showPresence) {
    if (patch.showPresence) {
      widening = true;
    } else {
      narrowing = true;
    }
  }
  if (patch.agent !== undefined) {
    const read = current.agent ? normalizeAgentShareUpdate(patch.agent) : null;
    const agentClass = current.agent && read?.ok ? classifyAgentShareUpdate(current.agent, read.update) : "widening";
    widening ||= agentClass === "widening";
    narrowing ||= agentClass === "narrowing";
  }
  return widening ? "widening" : narrowing ? "narrowing" : "none";
}

/**
 * When an owed roster push is next due (findings 3 and 20): ten minutes after
 * the first miss, doubling, capped at one a day, for as long as the share lives.
 */
export function nextPushAt(attempts: number, now: number): number {
  const steps = Math.max(0, Math.min(Math.floor(attempts), 20));
  return now + Math.min(SHARE_PUSH_BACKOFF_BASE_MS * 2 ** steps, SHARE_PUSH_BACKOFF_MAX_MS);
}

export type ExpiryDecision = {
  /** Owner shares whose expiry passed: expire, push the final roster, expire pending requests. */
  expireOwned: string[];
  /** Member rows past their expiry by the clock: mark expired locally. */
  expireMember: string[];
  /** Local asks the owner never answered within the window: drop to expired. */
  expireAsked: string[];
};

/** Which rows the expiry sweep changes at an instant (D14). */
export function decideExpiry(
  rows: ReadonlyArray<Pick<ShareRecord, "localId" | "role" | "state" | "expiresAt" | "updatedAt">>,
  now: number,
): ExpiryDecision {
  const decision: ExpiryDecision = { expireOwned: [], expireMember: [], expireAsked: [] };
  if (!Number.isFinite(now)) {
    return decision;
  }
  for (const row of rows) {
    if (row.state === "asked") {
      // From the ask, not from when the share was first held: asking is all that moves `updatedAt` while it waits.
      if (row.updatedAt + SHARE_ASK_LOCAL_EXPIRY_MS <= now) {
        decision.expireAsked.push(row.localId);
      }
      continue;
    }
    if (row.state !== "active" || row.expiresAt === null || row.expiresAt > now) {
      continue;
    }
    (row.role === "owner" ? decision.expireOwned : decision.expireMember).push(row.localId);
  }
  return decision;
}
