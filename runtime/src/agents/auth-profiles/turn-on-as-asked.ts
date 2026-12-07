import type { AccountUseSetting, AccountUseState } from "../../canon/account-use.js";

/**
 * A switch as the operator's card showed it when the agent asked (T-1207, turn-on cards don't block; Plan Owner ruling
 * 2, 7 Dec 2026 15:46): whether it was on, the row stored then (null for none, the provider's default applying), and
 * the provider's warning and its date the card quoted. The yes may come up to 30 minutes later, so it is written only
 * if the switch is still exactly so, compared inside the store's locked update.
 */
export type TurnOnAsAsked = {
  allowed: boolean;
  row: AccountUseSetting | null;
  warning?: string;
  checkedAt?: string;
};

/** What moved since the ask: it was turned on, its row changed (or appeared, or went), or its terms moved. */
export type TurnOnChange = "already_on" | "switch" | "terms";

/** Pure. What moved between the card and the store the lock hands the writer, or undefined for nothing. */
export function turnOnChangedSince(
  now: Pick<AccountUseState, "allowed" | "setting" | "warning" | "checkedAt">,
  asAsked: TurnOnAsAsked,
  options: { terms: boolean },
): TurnOnChange | undefined {
  if (now.allowed && !asAsked.allowed) {
    return "already_on";
  }
  if (!sameRow(now.setting ?? null, asAsked.row)) {
    return "switch";
  }
  if (
    options.terms &&
    ((now.warning ?? "") !== (asAsked.warning ?? "") || (now.checkedAt ?? "") !== (asAsked.checkedAt ?? ""))
  ) {
    return "terms";
  }
  return undefined;
}

function sameRow(now: AccountUseSetting | null, asked: AccountUseSetting | null): boolean {
  if (!now || !asked) {
    return now === asked;
  }
  return now.allowed === asked.allowed && now.by === asked.by && now.at === asked.at;
}
