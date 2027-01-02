/**
 * Whether a session of a harness on its own sign-in may start, by the account Arc keeps for that sign-in on the
 * agent's computer (`google-antigravity:<nodeId>`, plan A-1126-42; `~<home>` after it when the agent has a sign-in home
 * of its own there): the computer stays the deciding setting, and the
 * account adds the operator's say (park it, take it out of the harness's list) and what the last read or turn found.
 *
 * - No account yet on that computer: the session starts. Its first read creates the account
 *   (`agents/harnesses/machine-sign-in-account.ts`), so a first session ever is never refused for lacking one.
 * - Parked on Accounts, or expired: refused, with a sentence that says where to fix it.
 * - Taken out of the harness's list: refused the same way, whether Arc has an account for it or not.
 * - The harness's stored settings can't be read: refused, since the sign-in may have been taken out of its list, with
 *   what is wrong and how to end it. The same with no account yet.
 * - Resting (`usageCooldownUntil`, set only when every bucket group is out): refused until the reset.
 * - `needs-verifying` alone does not refuse: Google says so itself at the turn, and a turn that runs clears it.
 */

import type { MachineSignInStatus } from "../../canon/machine-sign-in.js";
import type { HarnessSettingsFaultWords } from "../../gateway/harness-pool/settings-fault.js";

export type OwnSignInAccountFacts = {
  profileId: string;
  /** How a sentence names the account, from the harness's sign-in hook ("Google Antigravity account"). */
  accountWords: string;
  /** How a hook starts an expired sign-in's refusal ("the Google sign-in of"): its "of" is left out here. */
  expiredRefusalPrefix?: string;
  /** The computer's name, as the agent's row names it. */
  computerName: string;
  /**
   * The sign-in by its name and computer (`"Workshop" on work-pc`), where that computer holds several. Said on the
   * operator's own turn only, since the name can be an email; anyone else reads the computer and its folder.
   */
  namedSignIn?: string;
  /** Pre-start quota hold when a fresh on-machine quota read is at or below the harness's hold threshold. */
  quotaHold?: {
    message: string;
    /** The same with the sign-in's name, for the operator's own turn. */
    namedMessage?: string;
  };
  /** The harness's stored settings can't be read, so whether the sign-in was taken out of its list is unknown. */
  settingsFault?: HarnessSettingsFaultWords;
  /** A status read had to say who is signed in there now, for a chat under way, and gave no answer. */
  signInUnread?: true;
  /** Taken out of the harness's own list (Admin, Harnesses), also when Arc has no account for it. */
  takenOut?: true;
  /** The account, when the store holds one for that computer. */
  account?: {
    status: MachineSignInStatus;
    /** Parked (turned off) on Accounts, now. */
    parked: boolean;
    /** Resting until then, for the whole account. */
    restingUntil?: number;
    /** The account's identity anchor: the email it is expected to be (`machine-sign-in-identity.ts`). */
    expectedEmail?: string;
    /** A probe saw another account signed in there than the anchor, and the operator has not confirmed it. */
    identityDrift?: { seen: string };
    /** Restored here or signed in again, and the start's own probe could not read who is signed in there now. */
    identityRecheckFailed?: boolean;
    /** When another account was last seen there, or may have come unseen (`accountMovedAt`), epoch ms. */
    movedAt?: number;
  };
};

/** A chat under way on the sign-in, for its resume's check. */
export type OwnSignInChat = {
  /** When it started; unknown for one started before that was recorded. */
  startedAt?: number;
};

/** Whether the chat started before `at`: one that doesn't say when is taken as older. */
export function chatStartedBefore(chat: OwnSignInChat, at: number): boolean {
  return chat.startedAt === undefined || chat.startedAt <= at;
}

/** What a turn that is not the operator's own is told when the account signed in changed: no address, no id. */
export const IDENTITY_CHANGED_FOR_OTHERS = "The account signed in there changed. The operator must confirm it.";

/** An email as compared: trimmed and lower case. */
function sameEmail(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

/**
 * The sentence a start or a resume is refused with, or none when it may go on. A resume (`resuming`) is refused for
 * everything a start is but the account's limits: the quota hold is for new starts only, and a resting account's turns
 * are the harness runtime's to refuse (`harness-client/runtime.ts`). It is refused, too, when the account its chat was
 * started on (`startedAs`, the email its target recorded) is no longer the one signed in there: a chat never moves to
 * another account (D-1220), it is started anew.
 */
export function ownSignInAccountRefusal(params: {
  harness: string;
  facts: OwnSignInAccountFacts;
  now: number;
  resuming?: boolean;
  startedAs?: string;
  /** The chat, when it has run there before: with no `startedAs`, it is refused once another account came since. */
  chat?: OwnSignInChat;
  /**
   * The turn is the operator's own: only then does an identity refusal name the addresses, and any refusal the name of
   * the sign-in. Anyone else (another agent's turn, work passed on) is told only that the account changed and the
   * operator must confirm it.
   */
  forOperator?: boolean;
  /** Called with the failover code when the matched refusal is a retryable model/account outage. */
  onFailoverReason?: (reason: string) => void;
}): string | undefined {
  const { harness, facts, now, onFailoverReason } = params;
  const account = facts.account;
  if (facts.settingsFault) {
    onFailoverReason?.("unknown");
    const { why, fix } = facts.settingsFault;
    return `${harness} was not started: ${why}, so Arc can't tell whether this sign-in was taken out of its account list. ${fix}`;
  }
  const which = (params.forOperator && facts.namedSignIn) || `on ${facts.computerName}`;
  const its = `its ${facts.accountWords} ${which}`;
  if (facts.takenOut) {
    onFailoverReason?.("no_usable_account");
    return `${harness} was not started: ${its} was taken out of ${harness}'s account list (Admin, Harnesses). To use it, ask your assistant to put it back in that list.`;
  }
  if (facts.signInUnread) {
    onFailoverReason?.("unknown");
    const detail = params.forOperator ? ` ${its} was signed in again, and the computer did not say as whom.` : "";
    return `${harness} was not resumed: Arc couldn't check which account is signed in there now.${detail} Try again in a moment. If it keeps failing, start a new session.`;
  }
  if (account) {
    if (account.identityDrift && !params.forOperator) {
      return `${harness} was not started: ${IDENTITY_CHANGED_FOR_OTHERS}`;
    }
    if (account.identityDrift) {
      return `${harness} was not started: ${its} is expected to be ${account.expectedEmail ?? "the account it was set up with"}, but ${account.identityDrift.seen} is signed in there now. Arc gives no access to a different account without the operator: they confirm the account now signed in on Accounts & Pools (or sign the expected one in again there).`;
    }
    if (account.identityRecheckFailed && !params.forOperator) {
      onFailoverReason?.("unknown");
      return `${harness} was not started: Arc couldn't check this account's sign-in. Try again in a moment.`;
    }
    if (account.identityRecheckFailed) {
      onFailoverReason?.("unknown");
      return `${harness} was not started: Arc couldn't check this account's sign-in (${its} was restored from a backup or signed in again, and the computer did not say who is signed in there now). Try again in a moment; if it keeps failing, check the computer is online and signed in.`;
    }
    if (
      params.resuming &&
      params.startedAs &&
      account.expectedEmail &&
      !sameEmail(params.startedAs, account.expectedEmail)
    ) {
      if (!params.forOperator) {
        return `${harness} was not resumed: ${IDENTITY_CHANGED_FOR_OTHERS} This chat cannot move to it: start a new session.`;
      }
      return `${harness} was not resumed: this chat was started on ${params.startedAs}, and ${its} is now ${account.expectedEmail}. A chat never moves to another account: start a new session to work on it.`;
    }
    if (
      params.chat &&
      !params.startedAs &&
      account.movedAt !== undefined &&
      chatStartedBefore(params.chat, account.movedAt)
    ) {
      return `${harness} was not resumed: another account may have been signed in there since this chat started, and the chat has no record of the one it ran on. A chat never moves to another account: start a new session.`;
    }
    if (account.parked) {
      onFailoverReason?.("no_usable_account");
      return `${harness} was not started: ${its} is turned off on Accounts & Pools. Turn it back on there to use it.`;
    }
    if (account.status === "expired") {
      onFailoverReason?.("auth");
      const signIn = facts.expiredRefusalPrefix?.replace(/\s+of$/u, "") ?? "the sign-in";
      return `${harness} was not started: ${signIn} ${which} has expired. On Accounts & Pools, press Sign in again beside it.`;
    }
    if (!params.resuming && account.restingUntil !== undefined && account.restingUntil > now) {
      onFailoverReason?.("rate_limit");
      return `${harness} was not started: ${its} is at its limit until ${new Date(account.restingUntil).toISOString()}, as Accounts & Pools shows. It can run again after that time.`;
    }
  }
  if (facts.quotaHold?.message && !params.resuming) {
    onFailoverReason?.("rate_limit");
    return (params.forOperator && facts.quotaHold.namedMessage) || facts.quotaHold.message;
  }
  return undefined;
}
