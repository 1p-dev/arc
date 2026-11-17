/**
 * The account a harness's key is on, so a session keeps one account until that account reaches a limit.
 *
 * The runtime's order is a preference list, and with no order configured it rotates the accounts by last use, which
 * would spread one session's requests across them (and lose the prompt cache on each move). The selector takes the
 * account named here as its preference: honoured while the account is usable, passed over when it is resting, and the
 * account that then serves becomes the new one. In memory on purpose: a restart sends each key back to the order's
 * first usable account, which is where an unconfigured session would have landed anyway.
 */

const MAX_KEYS = 512;
const byKey = new Map<string, string>();

function slot(keyId: string, provider: string): string {
  return `${keyId}\u0000${provider}`;
}

export function stickyAccountOf(keyId: string, provider: string): string | undefined {
  return byKey.get(slot(keyId, provider));
}

export function rememberStickyAccount(keyId: string, provider: string, profileId: string): void {
  const key = slot(keyId, provider);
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

/** The key leaves its account: its next request takes the order's first usable one. */
export function forgetStickyAccount(keyId: string, provider: string): void {
  byKey.delete(slot(keyId, provider));
}

export function forgetStickyAccountsForTests(): void {
  byKey.clear();
}
