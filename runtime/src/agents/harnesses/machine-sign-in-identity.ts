/**
 * Who a machine sign-in is: the identity anchor of a sign-in held on a computer (session-harnesses plan, 02, decision 2:
 * "an account change must not silently give the replacement access").
 *
 * The anchor is the account's own `email`. A status probe on the computer says which email is signed in there now
 * (`metadata.seenEmail`), and this module compares the two:
 *
 * - **Anchored** (`identityAnchored`, set on every account made since this check came): a probe that sees another
 *   email marks the account drifted (`identityDriftAt`), and starts and resumes are refused until the operator confirms
 *   the account now signed in there. A matching probe clears the drift. With no email yet, the first one seen anchors.
 * - **Older accounts**, stored before this check: their email was told and never checked, so the first probe after the
 *   upgrade takes the email it sees as the anchor. Where that differs from the told one, it marks the account "check
 *   this account" (`identityCheck`) for Accounts and logs it, but refuses nothing: today's state is no change.
 * - **After a restore** (`identityRecheckDue`): the account was copied from elsewhere, so a start reads who is signed in
 *   before it runs. One with a stored email is anchored to it (`markIdentityRecheckDue`), so another account is a drift.
 *   One with no email has nothing to compare: its first probe takes the account it finds and starts, but marks it
 *   "check this account" (`identityCheck`), so the change is never silent. A new account with no email yet takes the
 *   first one seen with no mark.
 *
 * Only the operator confirms (`confirmMachineSignInIdentity`): an agent's told email never moves an anchor a probe has
 * checked, and never clears a drift. Pure: no store, no clock.
 */

import { MACHINE_SIGN_IN_METADATA } from "../../canon/machine-sign-in.js";
import type { MachineSignInCredential } from "../auth-profiles/types.js";

/** An email as compared: trimmed and lower case. */
function same(left: string | undefined, right: string | undefined): boolean {
  return (left ?? "").trim().toLowerCase() === (right ?? "").trim().toLowerCase();
}

export type MachineSignInIdentity = {
  /** The anchor: the email the account is expected to be. */
  expected?: string;
  /** The email the last probe on the computer saw. */
  seen?: string;
  /** A probe saw another email than the anchor: refuse until the operator confirms. */
  drifted: boolean;
  /** Restored here and not yet probed: refuse until a probe reads it. */
  recheckDue: boolean;
  /** An older account whose told email a probe corrected: shown on Accounts, never refused. */
  checkAccount: boolean;
};

/** The identity facts the account records. */
export function machineSignInIdentityOf(account: MachineSignInCredential): MachineSignInIdentity {
  const meta = account.metadata ?? {};
  const seen = meta[MACHINE_SIGN_IN_METADATA.seenEmail];
  return {
    ...(account.email ? { expected: account.email } : {}),
    ...(seen ? { seen } : {}),
    drifted: Boolean(meta[MACHINE_SIGN_IN_METADATA.identityDriftAt]),
    recheckDue: meta[MACHINE_SIGN_IN_METADATA.identityRecheckDue] === "1",
    checkAccount: meta[MACHINE_SIGN_IN_METADATA.identityCheck] === "1",
  };
}

/** What a probe did to the identity: for the log line, never for a decision. */
export type ProbedIdentityEvent = "anchored" | "adopted-other" | "matched" | "drifted" | "drift-cleared" | "unchanged";

/**
 * The account after a probe on its computer saw `seen` signed in there, and what that did. Never touches the status,
 * the switch or the time. `now` stamps a new drift.
 */
export function applyProbedIdentity(
  existing: MachineSignInCredential,
  seen: string,
  now: number,
): { account: MachineSignInCredential; event: ProbedIdentityEvent } {
  const K = MACHINE_SIGN_IN_METADATA;
  const meta: Record<string, string> = { ...existing.metadata, [K.seenEmail]: seen };
  const restored = meta[K.identityRecheckDue] === "1";
  delete meta[K.identityRecheckDue];
  delete meta[K.signInUnreadSince];
  const seenBefore = existing.metadata?.[K.seenEmail];
  if (seenBefore && !same(seenBefore, seen)) {
    meta[K.accountMovedAt] = String(Math.trunc(now));
  }
  let email = existing.email;
  let event: ProbedIdentityEvent;
  if (meta[K.identityAnchored] !== "1") {
    // Stored before the identity check: what the computer shows is the anchor, whatever was told.
    meta[K.identityAnchored] = "1";
    if ((email && !same(email, seen)) || (!email && restored)) {
      // Another account than the one told, or (after a restore) one nothing can be compared with: shown, not refused.
      meta[K.identityCheck] = "1";
      event = "adopted-other";
    } else {
      event = "anchored";
    }
    email = seen;
    delete meta[K.emailTold];
  } else if (!email) {
    email = seen;
    delete meta[K.emailTold];
    if (restored) {
      meta[K.identityCheck] = "1";
      event = "adopted-other";
    } else {
      event = "anchored";
    }
  } else if (same(email, seen)) {
    event = meta[K.identityDriftAt] ? "drift-cleared" : "matched";
    delete meta[K.identityDriftAt];
    // The computer shows the told email: it is checked now.
    delete meta[K.emailTold];
  } else {
    meta[K.identityDriftAt] ??= String(Math.trunc(now));
    event = "drifted";
  }
  const account: MachineSignInCredential = {
    ...existing,
    ...(email ? { email } : {}),
    metadata: meta,
  };
  return { account, event: JSON.stringify(account) === JSON.stringify(existing) ? "unchanged" : event };
}

/**
 * Whether a told email may set the anchor: only while no probe has checked it, and never on a restored account before
 * its first probe here. Once a probe has seen who is signed in,
 * the anchor moves only by the operator's confirmation, so neither an agent's word nor a typo can let a replacement in.
 */
export function toldEmailMayAnchor(existing: MachineSignInCredential | undefined): boolean {
  if (!existing) {
    return true;
  }
  const meta = existing.metadata ?? {};
  // Restored and not yet read here: the stored email (or the lack of one) is what the probe is checked against, so a
  // told email waits for the probe rather than becoming the thing it is compared with.
  return (
    !meta[MACHINE_SIGN_IN_METADATA.seenEmail] &&
    !meta[MACHINE_SIGN_IN_METADATA.identityDriftAt] &&
    meta[MACHINE_SIGN_IN_METADATA.identityRecheckDue] !== "1"
  );
}

/**
 * The account after the operator confirmed the sign-in now on the computer: the email the last probe saw becomes the
 * anchor, and the drift and the check mark go. Undefined when no probe has seen one, since there is nothing to confirm.
 */
export function confirmMachineSignInIdentity(existing: MachineSignInCredential): MachineSignInCredential | undefined {
  const K = MACHINE_SIGN_IN_METADATA;
  const seen = existing.metadata?.[K.seenEmail];
  if (!seen) {
    return undefined;
  }
  const meta: Record<string, string> = { ...existing.metadata, [K.identityAnchored]: "1" };
  delete meta[K.identityDriftAt];
  delete meta[K.identityCheck];
  delete meta[K.emailTold];
  return { ...existing, email: seen, metadata: meta };
}

/**
 * A restored account: marked so its next start waits for a probe on this installation. One with a stored email is
 * anchored to it as well, whatever build wrote the backup: after a restore, another account found signed in there is a
 * drift to confirm, never adopted. One with no email has nothing to compare: its first probe anchors it and marks it
 * "check this account" (`applyProbedIdentity`).
 */
export function markIdentityRecheckDue(account: MachineSignInCredential): MachineSignInCredential {
  return {
    ...account,
    metadata: {
      ...account.metadata,
      [MACHINE_SIGN_IN_METADATA.identityRecheckDue]: "1",
      ...(account.email ? { [MACHINE_SIGN_IN_METADATA.identityAnchored]: "1" } : {}),
    },
  };
}
