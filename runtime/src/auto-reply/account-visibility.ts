/**
 * Who sees which account a chat runs on, and that account's usage: the owner, in a chat of their own.
 *
 * The one rule for every command or tool that prints an account. A caller passes what it knows about the chat the
 * answer goes to; any sign of a group or channel is enough to hide the account there.
 */

/** Shown in place of the account. It never varies, so it says nothing about the account or its provider. */
export const ACCOUNT_HIDDEN_LINE = "🔑 Account: shown in the web chat";

/** What the owner reads in place of the account when they run a model command in a group or channel. */
const ACCOUNT_HIDDEN_FROM_OWNER_LINE = "🔑 Account details show only in your own direct chat with me.";

/** The first line above when an account was left out of these sign-in labels; none when the chat's models have no account. */
export function accountHiddenLine(hideAccount: boolean, ...authLabels: Array<string | undefined>): string | undefined {
  return hideAccount && authLabels.some((label) => label && label !== "unknown") ? ACCOUNT_HIDDEN_LINE : undefined;
}

export type AccountChat = {
  /** The answer is for the owner alone: their own message, with nobody else's words behind it. */
  forOwner: boolean;
  /** The chat runs inside a sandboxed session, where account names and ids stay hidden. */
  sandboxed?: boolean;
  /** The chat the answer goes to, not a chat it is about. */
  sessionKey?: string;
  isGroup?: boolean;
  chatType?: string;
};

export function shouldHideAccount(chat: AccountChat): boolean {
  const { forOwner, sandboxed, sessionKey, isGroup, chatType } = chat;
  return (
    !forOwner ||
    sandboxed === true ||
    isGroup === true ||
    chatType === "group" ||
    chatType === "channel" ||
    sessionKey?.includes(":group:") === true ||
    sessionKey?.includes(":channel:") === true
  );
}

/** What a model command prints in place of an account; undefined where the account shows. An unknown chat hides it. */
export function accountNoteFor(chat: AccountChat | undefined): string | undefined {
  if (!chat || !chat.forOwner || chat.sandboxed === true) {
    return ACCOUNT_HIDDEN_LINE;
  }
  return shouldHideAccount(chat) ? ACCOUNT_HIDDEN_FROM_OWNER_LINE : undefined;
}
