/**
 * The words for a voice path whose chat's account pool holds none of the connected voice providers' accounts (the
 * provider access seam's `not-in-pool`): voice is connected, just not in the pool this chat pays from, so never "not
 * connected". A leaf, so the voice tools share one sentence.
 */
import { connectionProviderName } from "../agents/providers/provider-access-message.js";
import type { VoiceConnectionStatus } from "./connection.js";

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

/**
 * Why no voice provider can serve, when the reason is the chat's pool: no status is connected, and one is refused
 * `not-in-pool`, with the pool's name the seam set for the turn's own person (never an outsider). Undefined when a
 * provider is connected, or none is refused for the pool.
 */
export function voicePoolLackOf(statuses: readonly VoiceConnectionStatus[]): { poolName?: string } | undefined {
  if (statuses.some((status) => status.connected)) {
    return undefined;
  }
  if (
    statuses.some(
      (status) =>
        !status.connected &&
        status.reason !== "not-connected" &&
        (status.reason !== "not-in-pool" || Boolean(status.lacksKind)),
    )
  ) {
    return undefined;
  }
  const lacking = statuses.find(
    (status): status is Extract<VoiceConnectionStatus, { connected: false }> =>
      !status.connected && status.reason === "not-in-pool" && !status.lacksKind,
  );
  if (!lacking) {
    return undefined;
  }
  const poolName = lacking.poolName?.trim();
  return poolName ? { poolName } : {};
}

/** What a live call that cannot start says when the chat's pool has no voice account: its own pool, never an account. */
export function voiceCallNotInPoolMessage(poolName: string | undefined): string {
  const name = poolName?.trim();
  return name
    ? `This chat's pool ${name} has no voice account, so the call did not start. Switch the chat's pool, or add a voice account to ${name}.`
    : "This chat's account pool has no voice account, so the call did not start.";
}

/**
 * What a live call says when the agent's own voice provider is outside the chat's pool: names the missing provider
 * and the chat's own pool (never an account), or gives an outsider the reason only.
 */
export function voiceCallOwnVoiceNotInPoolMessage(provider: string, poolName: string | undefined): string {
  const name = poolName?.trim();
  const providerName = connectionProviderName(provider);
  return name
    ? `This agent's own voice is on ${providerName}, and this chat's pool ${name} has no account for it, so the call did not start. Switch the chat's pool, or change the agent's voice.`
    : "This agent's own voice can't speak in this chat's account pool, so the call did not start.";
}
