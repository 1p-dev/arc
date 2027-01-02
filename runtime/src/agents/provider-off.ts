/**
 * Whether the provider a model call would go to is switched off on Accounts, asked where a call starts: the fallback
 * walk, a run, a compaction, a side question, a direct completion, and the inference endpoints
 * (`gateway/protocol-proxy-provider-off.ts`). One answer for every kind of account, a sign-in or a key.
 *
 * Two things serve a provider's models under another id. The accounts behind a router are off with the router, and a
 * command-line program's models (`claude-cli`, `codex-cli`) are off with the provider its own sign-in is on.
 *
 * A turn already being answered finishes: nothing asks between a run's own model calls.
 */

import { isProviderSwitchedOff } from "../canon/availability.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { TurnUseContext } from "../sessions/turn-use-context.js";
import { resolveAuthProfileOrder } from "./auth-profiles/order.js";
import { listProfilesForProvider } from "./auth-profiles/provider-profiles.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { FailoverError, isFailoverError } from "./failover-error.js";
import { PROVIDER_SWITCHED_OFF_CODE } from "./model-fallback.types.js";
import { normalizeProviderId, normalizeProviderIdForAuth } from "./provider-id.js";
import {
  formatProviderSwitchedOffRefusal,
  readOperatorDisabledProviderIds,
  switchedOffRouterOf,
} from "./providers/switched-off.js";

const CLI_SIGN_IN_PROVIDER: Readonly<Record<string, string>> = {
  "claude-cli": "anthropic",
  "codex-cli": "openai-codex",
};

/**
 * The switched-off provider that keeps a call on `provider` from being served: itself, or the router every one of
 * `accounts` is behind. Undefined when it may be served.
 */
export function switchedOffProviderOf(params: {
  provider: string;
  /** The accounts the call may be served on; none given asks only about the provider itself. */
  accounts?: { store: AuthProfileStore; ids: readonly string[] };
}): string | undefined {
  const switchedOff = readOperatorDisabledProviderIds();
  if (switchedOff.size === 0) {
    return undefined;
  }
  const { provider, accounts } = params;
  const payer = CLI_SIGN_IN_PROVIDER[normalizeProviderId(provider)] ?? provider;
  if (isProviderSwitchedOff(payer, switchedOff, normalizeProviderIdForAuth)) {
    return payer;
  }
  const routers = accounts?.ids.map((id) => switchedOffRouterOf(accounts.store, id, switchedOff)) ?? [];
  return routers.length > 0 && routers.every(Boolean) ? routers[0] : undefined;
}

/** The failure of a call on a switched-off provider, or undefined when it may be made. */
export function providerOffFailure(params: {
  provider: string;
  model: string;
  /** The accounts; without them only the provider itself is asked about. */
  store?: AuthProfileStore | null;
  /** The accounts this call may use, those behind a switched-off router included; the provider's own when left out. */
  accountsOf?: (store: AuthProfileStore) => readonly string[];
}): FailoverError | undefined {
  const { provider, model, store } = params;
  if (readOperatorDisabledProviderIds().size === 0) {
    return undefined;
  }
  const accountsOf = params.accountsOf ?? ((accounts) => listProfilesForProvider(accounts, provider));
  const off =
    switchedOffProviderOf({ provider }) ??
    (store ? switchedOffProviderOf({ provider, accounts: { store, ids: accountsOf(store) } }) : undefined);
  return off
    ? new FailoverError(formatProviderSwitchedOffRefusal(off, model, provider), {
        reason: "no_usable_account",
        code: PROVIDER_SWITCHED_OFF_CODE,
        provider,
        model,
        status: 403,
      })
    : undefined;
}

/**
 * The same for a chat's turn, over the accounts it may really use: its pool's, on for Chat, or named. An account kept
 * for when it is picked doesn't count, so a router's switch is not hidden by one that may never answer.
 */
export function chatProviderOffFailure(params: {
  cfg?: PlayerOneConfig;
  store: AuthProfileStore | null;
  provider: string;
  model: string;
  poolId?: string;
  allowedProfileIds?: readonly string[];
  named?: string;
  turnContext?: TurnUseContext;
}): FailoverError | undefined {
  const { cfg, store, provider, model, poolId, allowedProfileIds, named, turnContext } = params;
  return providerOffFailure({
    provider,
    model,
    store,
    accountsOf: (accounts) =>
      resolveAuthProfileOrder({
        cfg,
        store: accounts,
        provider,
        modelId: model,
        ...(poolId ? { poolId } : {}),
        ...(allowedProfileIds?.length ? { allowedProfiles: allowedProfileIds } : {}),
        routableFor: "chat",
        ...(named ? { named: [named] } : {}),
        ...(turnContext ? { turnContext } : {}),
        keepSwitchedOffRouters: true,
      }),
  });
}

export function isProviderOffFailure(error: unknown): error is FailoverError {
  return isFailoverError(error) && error.code === PROVIDER_SWITCHED_OFF_CODE;
}
