/**
 * The connected providers Player One may not pick by itself for chat, because
 * every account it could use was placed in the not-routable list (routable
 * model lists plan, phase 1; the rule is canon/account-routability.ts, and the
 * place is decided once, when an account is added).
 *
 * Read from the auth profile store the runtime already holds, never a file.
 * Fails open: a store that cannot be read keeps nothing out, so a read error
 * can never strip an instance of its providers.
 */

import type { NotRoutableReason } from "../../canon/account-routability.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { providerRoutability } from "../auth-profiles/routability.js";
import { ensureAuthProfileStore } from "../auth-profiles/store.js";

const log = createSubsystemLogger("model-router");

/**
 * The answer is read from the credential store, and resolveRoute reaches it on
 * every turn that chooses by itself, so it is kept for two seconds.
 * `resetKeptOutProviderCache` (called by flushRouterCaches and the place
 * writers) makes a change immediate.
 */
const KEPT_OUT_TTL_MS = 2_000;
let memo: { key: string; at: number; value: KeptOutProviders } | undefined;

export function resetKeptOutProviderCache(): void {
  memo = undefined;
}

/** Provider id to why every account of it is kept out. */
export type KeptOutProviders = ReadonlyMap<string, NotRoutableReason>;

export const NOTHING_KEPT_OUT: KeptOutProviders = new Map();

export function resolveKeptOutProviders(params: { connectedIds: readonly string[]; now?: number }): KeptOutProviders {
  const now = params.now ?? Date.now();
  const key = [...params.connectedIds].toSorted().join("|");
  if (memo && memo.key === key && now - memo.at < KEPT_OUT_TTL_MS && now >= memo.at) {
    return memo.value;
  }
  const value = readKeptOutProviders(params.connectedIds, now);
  memo = { key, at: now, value };
  return value;
}

function readKeptOutProviders(connectedIds: readonly string[], now: number): KeptOutProviders {
  try {
    const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
    if (!store.accountPlace || Object.keys(store.accountPlace).length === 0) {
      return NOTHING_KEPT_OUT;
    }
    const keptOut = new Map<string, NotRoutableReason>();
    for (const provider of connectedIds) {
      const answer = providerRoutability({ store, provider, kind: "chat", now });
      if (!answer.routable) {
        keptOut.set(provider, answer.reason);
      }
    }
    return keptOut;
  } catch (err) {
    // Fail open: a store that cannot be read keeps nothing out for this call.
    log.warn(`evt=kept_out_providers_unreadable error=${formatErrorMessage(err)}`);
    return NOTHING_KEPT_OUT;
  }
}
