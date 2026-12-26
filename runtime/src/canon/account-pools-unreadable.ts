/**
 * What a person reads when account pools can't be read, and how to put it right. One wording for chats and coding
 * harnesses. An outside contact never reads it (`contact-failure.ts`).
 */
export const ACCOUNT_POOLS_REPAIR =
  "If only one project's chats stop, open that project, choose its pools again under Account pools and save.";

/** A request of a harness's running chat, when what pays for it can't be read: its pool, project, agent or list. */
export const CHAT_PAYER_UNREAD = `Could not read which accounts pay for this chat, so nothing was sent. Try again in a moment. ${ACCOUNT_POOLS_REPAIR}`;

/** A pool whose stored account list is damaged: it reads as empty, so adding an account is not the fix. */
export const accountPoolListUnread = (poolName: string): { why: string; fix: string } => ({
  why: `Could not read which accounts are in account pool "${poolName}", so chats can't use it.`,
  fix: "Open the pool under Admin → Accounts & Pools to repair it and add its accounts again, or choose another pool.",
});

export const ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL = `Could not read the account pools, so chats can't use your connected accounts until it's readable again. Accounts that need no sign-in still work. ${ACCOUNT_POOLS_REPAIR}`;

/** Work made for a chat (a tool's own model run, a helper job) while the chat's own stored row can't be read. */
export const CHAT_ROW_UNREADABLE_POOL_REFUSAL =
  "Could not read this chat's stored settings, so it isn't known which account pool pays for it, and no account was used. Start a new chat to carry on. If every chat is affected, restart Arc.";

/** A coding-harness session that was not started for it. */
export const HARNESS_POOLS_UNREADABLE_REFUSAL = `Could not read the account pool for this session. Nothing was started. ${ACCOUNT_POOLS_REPAIR}`;
