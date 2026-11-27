/**
 * The account a harness's key is on, so a session keeps one account until that account reaches a limit.
 *
 * The runtime's order is a preference list, and with no order configured it rotates the accounts by last use, which
 * would spread one session's requests across them (and lose the prompt cache on each move). The selector takes the
 * account named here as its preference: honoured while the account is usable, passed over when it is resting, and the
 * account that then serves becomes the new one. In memory, as a cache of the session row's record (`session-pin.ts`).
 *
 * The pin is the key plus the harness's own conversation id where its definition declares one (`conversation.ts`;
 * Claude Code's session id), else the key alone (account placement part 5; Frank, 24 Nov 2026).
 */

const MAX_KEYS = 512;
const byKey = new Map<string, string>();

function slot(keyId: string, provider: string, conversation: string | undefined): string {
  return `${keyId}\u0000${provider}\u0000${conversation ?? ""}`;
}

export function stickyAccountOf(keyId: string, provider: string, conversation?: string): string | undefined {
  return byKey.get(slot(keyId, provider, conversation));
}

export function rememberStickyAccount(keyId: string, provider: string, profileId: string, conversation?: string): void {
  const key = slot(keyId, provider, conversation);
  // Re-insert so the map's order is least recently used first.
  byKey.delete(key);
  byKey.set(key, profileId);
  if (byKey.size > MAX_KEYS) {
    const oldest = byKey.keys().next().value;
    if (oldest !== undefined) {
      byKey.delete(oldest);
    }
  }
}

/** The key (and conversation) leaves its account: its next request is placed again. */
export function forgetStickyAccount(keyId: string, provider: string, conversation?: string): void {
  byKey.delete(slot(keyId, provider, conversation));
}

/** Whether any harness key currently holds a sticky account or admitted conversation in memory. */
export function hasStickyAccounts(): boolean {
  return byKey.size > 0 || conversationsByKey.size > 0;
}

/** Every account and admitted conversation held in memory for `keyId` is forgotten (for example on session reset). */
export function forgetStickyAccountsForKey(keyId: string): void {
  const prefix = `${keyId}\u0000`;
  for (const key of byKey.keys()) {
    if (key.startsWith(prefix)) {
      byKey.delete(key);
    }
  }
  for (const key of conversationsByKey.keys()) {
    if (key.startsWith(prefix)) {
      conversationsByKey.delete(key);
    }
  }
}

/**
 * The most conversations one key may hold apart. One Arc session is one harness conversation, whose subagents and
 * title calls send its id (the live check, rounds 1 and 2), so a fifth distinct id on a key is a rotating or forged one.
 * Beyond the cap the request is held by the key alone: it calls no placer and rewrites no row (review of #199, P3).
 */
export const MAX_CONVERSATIONS_PER_KEY = 4;
const conversationsByKey = new Map<string, Set<string>>();

/** The conversation, when the key may hold it apart; undefined, the key alone, once the key holds its cap of others. */
export function admitConversation(keyId: string, provider: string, conversation: string): string | undefined {
  const key = `${keyId}\u0000${provider}`;
  const held = conversationsByKey.get(key) ?? new Set<string>();
  if (!held.has(conversation)) {
    if (held.size >= MAX_CONVERSATIONS_PER_KEY) {
      return undefined;
    }
    held.add(conversation);
  }
  // Re-insert so the map's order is least recently used first, bounded as the pins are.
  conversationsByKey.delete(key);
  conversationsByKey.set(key, held);
  if (conversationsByKey.size > MAX_KEYS) {
    const oldest = conversationsByKey.keys().next().value;
    if (oldest !== undefined) {
      conversationsByKey.delete(oldest);
    }
  }
  return conversation;
}

export function forgetStickyAccountsForTests(): void {
  byKey.clear();
  conversationsByKey.clear();
}
