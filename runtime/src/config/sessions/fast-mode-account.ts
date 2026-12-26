/**
 * The accounts a chat's fast mode was turned on for (`SessionEntry.fastModeFor`). What it costs is shown for the account
 * the chat has then, so it doesn't follow the chat when Arc moves it from a plan onto one that bills per use
 * (`agents/pi-embedded-runner/run/chat-fast-mode.ts`). The record of the moves themselves (`account-move.ts`) says how a
 * chat gets back to its plan, and nothing here changes it.
 */

import { accountsLeft } from "./account-move.js";
import { countedChatFastMode } from "./chat-fast-mode.js";
import type { SessionEntry } from "./types.js";

type FastModeRow = Partial<
  Pick<
    SessionEntry,
    | "fastMode"
    | "fastModeCostShown"
    | "fastModeFor"
    | "authProfileOverride"
    | "authProfileOverrideSource"
    | "authProfileMove"
  >
>;

/** How many accounts a row keeps while the switch is off. */
const MAX_GONE = 5;

/** The accounts Arc's moves took the chat off on its way to the one it is on, the last of them at `since` or later. */
export function accountsMovedOff(entry: FastModeRow, since = 0): string[] {
  const move = entry.authProfileMove;
  // A chat that started on an account that bills per use was moved off none.
  return move && move.cause !== "started_in_place" && move.at >= since ? accountsLeft(entry) : [];
}

/**
 * Settles which account the chat's fast mode is for, when that isn't known yet: the switch was turned on before the chat
 * had an account, or before this was kept. Call it with the account the chat leaves, or is placed on for the first time,
 * before the row changes. That account always counts among them: the moves on record leave out one the chat came back to.
 */
export function noteFastModeAccount(entry: FastModeRow, account: string, now: number): void {
  if (countedChatFastMode(entry) !== true || entry.fastModeFor) {
    return;
  }
  entry.fastModeFor = { accounts: [...new Set([...accountsMovedOff(entry), account])], at: now };
}

/**
 * As `noteFastModeAccount`, for an account that is taken off the row before another is chosen, which no move records. It
 * is kept with the switch off too: a person may have turned it on for that account in a change that still waits.
 */
export function noteFastModeAccountGone(entry: FastModeRow, account: string, now: number): void {
  if (countedChatFastMode(entry) === true) {
    noteFastModeAccount(entry, account, now);
    entry.fastModeFor = { accounts: entry.fastModeFor?.accounts ?? [account], at: now };
    return;
  }
  const gone = new Set([account, ...accountsMovedOff(entry), ...(entry.fastModeFor?.accounts ?? [])]);
  entry.fastModeFor = { accounts: [...gone].slice(0, MAX_GONE), at: now };
}

/**
 * Saves the switch where its cost was shown. Undefined clears it. Turned on, it is for the account the chat had when the
 * person turned it on: the one on the row, and for a change that waited (`pickedAt`, epoch ms; now when left out) the ones
 * the chat was taken off since, too.
 */
export function setChatFastMode(entry: FastModeRow, fastMode: boolean | undefined, pickedAt?: number): void {
  const known = entry.fastModeFor;
  const knownSince = pickedAt !== undefined && known !== undefined && known.at >= pickedAt ? known : undefined;
  // It was on already, and settled for its account after this change was made: that stands.
  const stands = knownSince !== undefined && countedChatFastMode(entry) === true;
  delete entry.fastModeCostShown;
  if (fastMode === undefined) {
    delete entry.fastMode;
  } else {
    entry.fastMode = fastMode;
  }
  if (!fastMode) {
    entry.fastModeFor = undefined;
    return;
  }
  entry.fastModeCostShown = true;
  if (stands) {
    return;
  }
  const left = pickedAt === undefined ? [] : [...(knownSince?.accounts ?? []), ...accountsMovedOff(entry, pickedAt)];
  const account = entry.authProfileOverride?.trim();
  const accounts = [...new Set([...left, ...(account ? [account] : [])])];
  // Named also when there is none: a save merges over the stored row, where a missing key would leave the old accounts.
  entry.fastModeFor = accounts.length > 0 ? { accounts, at: pickedAt ?? Date.now() } : undefined;
}
