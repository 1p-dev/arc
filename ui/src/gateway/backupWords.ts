// The backup refusal and blocker codes in plain words, for the Backups page
// and its reducer. Each table is exhaustive over its contract type, so a new
// code does not compile until it has words. Pure: the reducer imports it.

import { formatBytes } from "@/lib/bytes";
import {
  MAX_BACKUP_PASSPHRASE_LENGTH,
  MIN_BACKUP_PASSPHRASE_LENGTH,
  type MoveRefusal,
  type MoveRefusalDetail,
  type PassphraseRefusalCode,
  type PreviewBlockerCode,
  type ReauthRefusalCode,
  type UnlockRefusalCode,
} from "./backupContracts";

/** The password re-check's refusals, in plain words. Exhaustive over the contract's codes. */
export const REAUTH_REFUSAL_WORDS: Record<ReauthRefusalCode, string> = {
  reauth_required: "Enter your password to do this.",
  reauth_failed: "That password is wrong. Try again.",
  reauth_locked: "Too many wrong passwords. Wait 15 minutes, then try again.",
  reauth_unavailable:
    "This needs an administrator's password, and this connection isn't signed in as an administrator. Sign in to the web UI as an administrator, then try again.",
};

/** Why a backup passphrase was refused, in plain words. */
export const PASSPHRASE_REFUSAL_WORDS: Record<PassphraseRefusalCode, string> = {
  passphrase_required: "Choose a passphrase to encrypt this backup.",
  weak_passphrase: `That passphrase is too short. Use at least ${MIN_BACKUP_PASSPHRASE_LENGTH} characters.`,
  passphrase_too_long: `That passphrase is too long. Use at most ${MAX_BACKUP_PASSPHRASE_LENGTH} characters.`,
};

/** Why `backup.import.unlock` refused, in plain words. */
export const UNLOCK_REFUSAL_WORDS: Record<UnlockRefusalCode, string> = {
  invalid_request: "Easy couldn't check the passphrase. Start the restore again.",
  passphrase_required: "Enter the backup's passphrase.",
  wrong_passphrase: "That passphrase is wrong. Try again.",
  too_many_attempts: "Too many wrong passphrases for this backup. Wait 15 minutes, then try again.",
  not_encrypted: "This backup isn't encrypted, so it needs no passphrase.",
  no_part: "There's no part of this backup here yet to check the passphrase against. Add the parts first.",
  integrity: "A part of this backup is damaged, so the passphrase can't be checked. Download that part again.",
  unsupported: "This backup is encrypted in a way this version of Easy can't open. Update Easy, then try again.",
};

/** Why a move or pull cannot go ahead, in plain words. Exhaustive over the contract's refusals. */
export const MOVE_REFUSAL_WORDS: Record<MoveRefusal, string> = {
  invalid_code: "That isn't a working move code. Ask for a new code on the old instance.",
  expired: "That code has expired. Ask for a new code on the old instance.",
  revoked: "That code was revoked. Ask for a new code on the old instance.",
  already_claimed: "That code has already been used. Ask for a new code on the old instance.",
  own_code: "That code is from this instance. Paste it on the new instance instead.",
  unreachable: "Can't reach the old instance. Check it is running and online, then try again.",
  no_public_address: "The old instance has no public address, so it can't send a move. Download the backup there instead.",
  part_too_large: "Part of this backup is too large to move. Download the backup instead.",
  too_new: "This backup is from a newer version of Easy. Update this instance first.",
};

/** What stops a restore, in plain words. Exhaustive over the contract's blockers. */
export const PREVIEW_BLOCKER_WORDS: Record<PreviewBlockerCode, string> = {
  missing_parts: "Some parts of the backup are missing.",
  foreign_part: "A part comes from a different backup.",
  integrity: "A part is damaged. Download it again.",
  passphrase_required: "This backup is encrypted. Enter its passphrase.",
  wrong_passphrase: "That passphrase is wrong.",
  too_new: "This backup is from a newer version of Easy. Update this instance first.",
  too_old: "This backup is too old for this version of Easy.",
  not_fresh: "A full restore needs a new, empty instance.",
  wont_fit: "This backup won't fit on this instance.",
};

/** A move refusal in words, naming the part when the refusal is about one. */
export function describeMoveRefusal(refusal: MoveRefusal, detail: MoveRefusalDetail | null = null): string {
  if (refusal === "part_too_large" && detail) {
    return `Part ${detail.partNumber} (${formatBytes(detail.bytes)}) is larger than a move can carry. Download the backup instead.`;
  }
  return MOVE_REFUSAL_WORDS[refusal];
}

export function wordsFor(table: Record<string, string>, code: string): string | null {
  return Object.prototype.hasOwnProperty.call(table, code) ? table[code] : null;
}
