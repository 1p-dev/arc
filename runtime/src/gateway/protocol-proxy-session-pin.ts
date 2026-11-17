/**
 * Which account served a session's last forwarded call, so its next call goes
 * to the same one while that account is healthy.
 *
 * A reasoning item is the provider's own encrypted state for the account that
 * produced it, and Codex sends the earlier turns' items back on every call. The
 * runtime's selector rotates across an installation's accounts of one provider
 * when the operator set no order, so without this a second account would meet
 * the first one's reasoning and refuse the call. The selector still has the last
 * word: a pinned account that is cooling or kept out is passed over, and the
 * session moves on (its replay may then be refused, which is a failover and not
 * a fault of this module).
 *
 * In memory, bounded in size and age, keyed by the provider and the scoped
 * session id (`scopedResponsesSession`), which already names the calling key:
 * one caller's session can never pin another's, and a session that uses two
 * providers keeps one account for each. A restart forgets every pin, which costs one
 * possible refusal and nothing else.
 */

const PIN_TTL_MS = 6 * 60 * 60_000;
const MAX_PINS = 1024;

const pins = new Map<string, { profileId: string; at: number }>();

/** The pin's key: the provider and the scoped session, or undefined when there is no session to pin. */
export function pinKey(provider: string | undefined, session: string | undefined): string | undefined {
  return provider && session ? `${provider}|${session}` : undefined;
}

export function pinnedProfileFor(sessionKey: string | undefined, now = Date.now()): string | undefined {
  if (!sessionKey) {
    return undefined;
  }
  const pin = pins.get(sessionKey);
  if (!pin) {
    return undefined;
  }
  if (now - pin.at > PIN_TTL_MS) {
    pins.delete(sessionKey);
    return undefined;
  }
  return pin.profileId;
}

export function pinProfile(sessionKey: string | undefined, profileId: string | undefined, now = Date.now()): void {
  if (!sessionKey || !profileId) {
    return;
  }
  // Re-insert so the oldest pin is always the first key.
  pins.delete(sessionKey);
  pins.set(sessionKey, { profileId, at: now });
  while (pins.size > MAX_PINS) {
    const oldest = pins.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    pins.delete(oldest);
  }
}
