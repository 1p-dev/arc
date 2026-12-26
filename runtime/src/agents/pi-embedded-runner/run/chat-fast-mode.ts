import type { AccountKind } from "../../../canon/account-kind.js";
import { countedChatFastMode } from "../../../config/sessions/chat-fast-mode.js";
import { accountsMovedOff } from "../../../config/sessions/fast-mode-account.js";
import type { SessionEntry } from "../../../config/sessions/types.js";

/**
 * Pure. Whether one attempt of a run asks for fast mode. It can cost more, so a chat's switch (`chatFastMode`) counts
 * only while it is still on in the chat's row, on the chat's own model and on the account the run started on. Anywhere
 * else the answer is undefined, which leaves the attempt what the model's configuration gives it.
 */
export function resolveRunFastMode(params: {
  fastMode?: boolean;
  chatFastMode?: true;
  /** The chat's row as this run read it. */
  row?: Pick<
    SessionEntry,
    | "fastMode"
    | "fastModeCostShown"
    | "fastModeFor"
    | "authProfileOverride"
    | "authProfileOverrideSource"
    | "authProfileMove"
  >;
  /** False when a plugin put the run on another model than it was handed. */
  onHandedModel: boolean;
  /** The account the run was handed, the one it started on, and the one this attempt is on. */
  handedAccount?: string;
  startedOn?: string;
  account?: string;
  kindOf: (profileId: string) => AccountKind | undefined;
}): boolean | undefined {
  if (!params.chatFastMode) {
    return params.fastMode;
  }
  const chosen = countedChatFastMode(params.row);
  if (!params.row || chosen !== true) {
    return chosen;
  }
  const { account, handedAccount, startedOn } = params;
  if (!params.onHandedModel || account !== startedOn || (handedAccount !== undefined && account !== handedAccount)) {
    return undefined;
  }
  // The chat's row still names another account: this run was put here without the chat being moved.
  const rowAccount = params.row.authProfileOverride?.trim();
  if (rowAccount && account !== undefined && rowAccount !== account) {
    return undefined;
  }
  // Arc itself chose this account, and it bills per use while one the switch was turned on for did not: nobody chose to pay
  // for speed on it. A row from before the switch kept its account is judged by the moves on it.
  if (account !== undefined && (!rowAccount || params.row.authProfileOverrideSource === "auto")) {
    const turnedOnFor = (params.row.fastModeFor?.accounts ?? accountsMovedOff(params.row)).filter(
      (id) => id !== account,
    );
    const kind = params.kindOf(account);
    if (kind !== "subscription" && kind !== "included" && turnedOnFor.some((id) => params.kindOf(id) !== "api")) {
      return undefined;
    }
  }
  return true;
}
