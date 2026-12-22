/**
 * The words for a voice path whose chat's account pool holds none of the connected voice providers' accounts (the
 * provider access seam's `not-in-pool`): voice is connected, just not in the pool this chat pays from, so never "not
 * connected". A leaf, so the voice tools share one sentence.
 */

/** The code every voice tool answers a pool without voice with, never `provider_not_connected`. */
export const VOICE_NOT_IN_POOL_CODE = "provider_not_in_pool";

/**
 * The sentence, from the pool name the seam sets as a field (`poolName`) for the turn's own person only, so it names
 * the chat's own pool and nothing else: no account, no other pool, no raw pool id. With no name (an outsider's turn, or
 * a pool with no name) the reason only, with nothing to switch.
 */
export function voiceNotInPoolMessage(poolName: string | undefined): string {
  const name = poolName?.trim();
  return name
    ? `This chat's pool ${name} has no speech account. Switch the chat's pool, or add a speech account to ${name}.`
    : "This chat's account pool has no speech account.";
}
