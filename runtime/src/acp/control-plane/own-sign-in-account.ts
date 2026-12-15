/**
 * Whether a session of a harness on its own sign-in may start, by the account Arc keeps for that sign-in on the
 * agent's computer (`google-antigravity:<nodeId>`, plan A-1126-42; `~<home>` after it when the agent has a sign-in home
 * of its own there, T-1215): the computer stays the deciding setting, and the
 * account adds the operator's say (park it, take it out of the harness's list) and what the last read or turn found.
 *
 * - No account yet on that computer: the session starts. Its first read creates the account
 *   (`agents/harnesses/machine-sign-in-account.ts`), so a first session ever is never refused for lacking one.
 * - Parked on Accounts, taken out of the harness's list, or expired: refused, with a sentence that says where to fix it.
 * - Resting (`usageCooldownUntil`, set only when every bucket group is out): refused until the reset.
 * - `needs-verifying` alone does not refuse: Google says so itself at the turn, and a turn that runs clears it.
 */

import type { MachineSignInStatus } from "../../canon/machine-sign-in.js";

export type OwnSignInAccountFacts = {
  profileId: string;
  /** How a sentence names the account, from the harness's sign-in hook ("Google Antigravity account"). */
  accountWords: string;
  /** Optional wording for an expired sign-in refusal ("the Google sign-in of"); defaults to "the sign-in of". */
  expiredRefusalPrefix?: string;
  /** The harness's setup skill, which signs it in again. */
  setupSkill: string;
  /** The computer's name, as the agent's row names it. */
  computerName: string;
  /** Pre-start quota hold when a fresh on-machine quota read is at or below the harness's hold threshold. */
  quotaHold?: {
    message: string;
  };
  /** The account, when the store holds one for that computer. */
  account?: {
    status: MachineSignInStatus;
    /** Parked (turned off) on Accounts, now. */
    parked: boolean;
    /** Taken out of the harness's own list (Admin, Harnesses). */
    removed: boolean;
    /** Resting until then, for the whole account. */
    restingUntil?: number;
  };
};

/** The sentence a start is refused with, or none when it may start. */
export function ownSignInAccountRefusal(params: {
  harness: string;
  facts: OwnSignInAccountFacts;
  now: number;
}): string | undefined {
  const { harness, facts, now } = params;
  const account = facts.account;
  if (account) {
    const its = `its ${facts.accountWords} on ${facts.computerName} (${facts.profileId})`;
    if (account.parked) {
      return `${harness} was not started: ${its} is turned off on Accounts. Turn it back on there to use it.`;
    }
    if (account.removed) {
      return `${harness} was not started: ${its} was taken out of ${harness}'s account list (Admin, Harnesses). Put it back in the list there to use it; its sign-in is on Accounts.`;
    }
    if (account.status === "expired") {
      const expiredPrefix = facts.expiredRefusalPrefix ?? "the sign-in of";
      return `${harness} was not started: ${expiredPrefix} ${its} has expired. Sign in again from that account on Accounts (Sign in again), which runs the ${facts.setupSkill} skill with your assistant.`;
    }
    if (account.restingUntil !== undefined && account.restingUntil > now) {
      return `${harness} was not started: ${its} is at its limit until ${new Date(account.restingUntil).toISOString()}, as Accounts shows. It can run again after that time.`;
    }
  }
  if (facts.quotaHold?.message) {
    return facts.quotaHold.message;
  }
  return undefined;
}
