import type { SessionEntry } from "../../../config/sessions/types.js";
import { agentNamedAccountOfRow } from "../../auth-profiles/agent-named-account.js";
import { type AccountTurn, chatGivesUpAccount } from "../../auth-profiles/drop-agent-named-account.js";
import type { AuthProfileStore } from "../../auth-profiles/types.js";
import type { RunEmbeddedPiAgentParams } from "./params.js";

/**
 * Takes the account an agent named for the chat off a run that waited, when only a person may pick it by now, as the
 * chat's next turn would (`auth-profiles/agent-named-account.ts`): the account's setting can change while its row stays
 * the same. The run then chooses among the other accounts it may ask, or, when its list held that one alone, as a chat
 * with no account of its own. A run with a model of its own is left as it is.
 */
export function giveWayAgentNamedAccount(
  run: Pick<
    RunEmbeddedPiAgentParams,
    | "allowedProfileIds"
    | "authProfileId"
    | "authProfileIdSource"
    | "chatFastMode"
    | "keepSessionAccount"
    | "pickedAccountId"
  >,
  row: SessionEntry | undefined,
  readStore: () => AuthProfileStore,
  turn: AccountTurn,
): void {
  const account = run.keepSessionAccount ? undefined : agentNamedAccountOfRow(row);
  if (!row || !account || !chatGivesUpAccount(row, readStore(), account, turn)) {
    return;
  }
  // The chat's fast mode was turned on for that account: on another one it could cost more than was shown.
  run.chatFastMode = undefined;
  if (run.authProfileId === account) {
    run.authProfileId = undefined;
    run.authProfileIdSource = undefined;
  }
  if (run.pickedAccountId === account) {
    run.pickedAccountId = undefined;
  }
  if (run.allowedProfileIds?.includes(account)) {
    const others = run.allowedProfileIds.filter((id) => id !== account);
    run.allowedProfileIds = others.length > 0 ? others : undefined;
  }
}
