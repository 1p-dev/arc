/**
 * The connected providers Player One may not pick by itself for a kind (chat when not said), because
 * every account it could use was placed in the not-routable list (routable
 * model lists plan, phase 1; the rule is canon/account-routability.ts, and the
 * place is decided once, when an account is added).
 *
 * Read from the auth profile store the runtime already holds, never a file.
 * Fails open: a store that cannot be read keeps nothing out, so a read error
 * can never strip an instance of its providers.
 */

import type { NotRoutableReason, RoutableKind } from "../../canon/account-routability.js";
import { isFixtureProvider } from "../../canon/fixture-providers.js";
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

/** Why every account of a provider is kept out, and whether any of those accounts can add to a bill. */
export type KeptOutProvider = { reason: NotRoutableReason; canBill: boolean };

/** Provider id to why every account of it is kept out. */
export type KeptOutProviders = ReadonlyMap<string, KeptOutProvider>;

export const NOTHING_KEPT_OUT: KeptOutProviders = new Map();

/** The providers kept out for `kind` (chat when not said: the router's own question). */
export function resolveKeptOutProviders(params: {
  connectedIds: readonly string[];
  kind?: RoutableKind;
  now?: number;
}): KeptOutProviders {
  const now = params.now ?? Date.now();
  const kind = params.kind ?? "chat";
  const key = `${kind}:${[...params.connectedIds].toSorted().join("|")}`;
  if (memo && memo.key === key && now - memo.at < KEPT_OUT_TTL_MS && now >= memo.at) {
    return memo.value;
  }
  const value = readKeptOutProviders(params.connectedIds, kind, now);
  memo = { key, at: now, value };
  return value;
}

function readKeptOutProviders(connectedIds: readonly string[], kind: RoutableKind, now: number): KeptOutProviders {
  try {
    const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
    const keptOut = new Map<string, KeptOutProvider>();
    // A fixture provider is kept out whatever the store holds. It bills nothing.
    for (const provider of connectedIds) {
      if (isFixtureProvider(provider)) {
        keptOut.set(provider, { reason: "placed_not_routable", canBill: false });
      }
    }
    // No place stored keeps nothing out, until the operator's yes is kept: then a use that bills with none waits.
    if (
      store.accountYesSince === undefined &&
      (!store.accountPlace || Object.keys(store.accountPlace).length === 0) &&
      (!store.accountKindPlaces || Object.keys(store.accountKindPlaces).length === 0)
    ) {
      return keptOut.size > 0 ? keptOut : NOTHING_KEPT_OUT;
    }
    for (const provider of connectedIds) {
      const answer = providerRoutability({ store, provider, kind, now });
      if (!answer.routable) {
        keptOut.set(provider, { reason: answer.reason, canBill: answer.canBill });
      }
    }
    return keptOut;
  } catch (err) {
    // Fail open: a store that cannot be read keeps nothing out for this call.
    log.warn(`evt=kept_out_providers_unreadable error=${formatErrorMessage(err)}`);
    return NOTHING_KEPT_OUT;
  }
}
