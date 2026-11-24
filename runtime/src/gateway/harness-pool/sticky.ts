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

export function forgetStickyAccountsForTests(): void {
  byKey.clear();
}
