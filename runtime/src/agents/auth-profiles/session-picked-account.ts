import { getSessionEntry } from "../../config/sessions.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { resolveThreadParentSessionKey } from "../../sessions/session-key-utils.js";
import { namedUserAccountPinOf } from "../routing/removed-account-refusal.js";
import { type AccountTurn, withoutAgentNamedAccount } from "./drop-agent-named-account.js";
import { ensureAuthProfileStore } from "./store.js";

/**
 * The account a person picked for this chat, for work outside a message's turn (a compaction): the chat's own, or for a
 * thread with no model of its own the one picked with its parent's model. A thread whose parent can't be told from its
 * key has the pick its last turn ran on. An old pick can only stop the work, never let another account pay.
 * An account an agent named that only a person may pick is nobody's pick (`agent-named-account.ts`).
 */
export function sessionPickedAccountId(params: {
  entry: SessionEntry | undefined;
  sessionKey: string | undefined;
  parentSessionKey?: string;
  storePath: string | undefined;
  agentDir: string;
  /** What the work runs, for the account order that says whether another can take an account's place. */
  turn: AccountTurn;
  /** The pick of the last turn this process ran, which its row may not hold yet. */
  lastTurnPick?: string;
}): string | undefined {
  const { sessionKey, storePath } = params;
  const asChatReads = (row: SessionEntry | undefined) =>
    row &&
    withoutAgentNamedAccount(
      row,
      () => ensureAuthProfileStore(params.agentDir, { allowKeychainPrompt: false }),
      params.turn,
    );
  const entry = asChatReads(params.entry);
  const own = namedUserAccountPinOf(entry);
  if (own || entry?.modelOverride?.trim()) {
    return own;
  }
  const parentKey = params.parentSessionKey?.trim() || resolveThreadParentSessionKey(sessionKey);
  const parent = asChatReads(
    parentKey && parentKey !== sessionKey && storePath ? getSessionEntry(storePath, parentKey) : undefined,
  );
  if (parent) {
    return parent.modelOverride?.trim() ? namedUserAccountPinOf(parent) : undefined;
  }
  // A row's record is plain data, whatever wrote it.
  const recorded: unknown = entry?.lastTurn?.turn?.pickedAccountId;
  return params.lastTurnPick ?? (typeof recorded === "string" ? recorded : undefined);
}
