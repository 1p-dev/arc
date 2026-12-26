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
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { runsOnOllamaCloud } from "../ollama-defaults.js";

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
export type KeptOutProvider = {
  reason: NotRoutableReason;
  canBill: boolean;
  /** Every account of it that could serve is off in Arc (Use in Arc, T-1206). */
  notUsedInArc?: true;
};

/** Provider id to why every account of it is kept out. */
export type KeptOutProviders = ReadonlyMap<string, KeptOutProvider>;

export const NOTHING_KEPT_OUT: KeptOutProviders = new Map();

/** The providers kept out for `kind` (chat when not said: the router's own question). */
export function resolveKeptOutProviders(params: {
  connectedIds: readonly string[];
  kind?: RoutableKind;
  modelId?: string;
  now?: number;
}): KeptOutProviders {
  const now = params.now ?? Date.now();
  const kind = params.kind ?? "chat";
  const modelKey = params.modelId?.trim().toLowerCase() ?? "";
  const key = `${kind}:${modelKey}:${[...params.connectedIds].toSorted().join("|")}`;
  if (memo && memo.key === key && now - memo.at < KEPT_OUT_TTL_MS && now >= memo.at) {
    return memo.value;
  }
  const value = readKeptOutProviders(params.connectedIds, kind, now, params.modelId);
  memo = { key, at: now, value };
  return value;
}

/**
 * Per-model kept-out lookup, for a model that can bill another way than the
 * rest of its provider: one with a per-model ownerBilling override (so a Pay
 * per use model on a Flat rate connection is still held without billing
 * consent), or one a local Ollama passes on to Ollama Cloud. `hasModelOverride`
 * says the answer is the model's own; without it the provider's answer holds.
 */
export function resolveKeptOutForModel(params: {
  provider: string;
  modelId?: string;
  kind?: RoutableKind;
  now?: number;
  /** The store a caller that judges many rows already read (routerChatJudge); read here when absent. */
  store?: AuthProfileStore;
}): { hasModelOverride: boolean; keptOut?: KeptOutProvider } {
  const kind = params.kind ?? "chat";
  const now = params.now ?? Date.now();
  try {
    const store = params.store ?? ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
    const targetProvider = params.provider.trim().toLowerCase();
    const hasOwnerOverride = Object.entries(store.ownerBilling ?? {}).some(([profileId, setting]) => {
      if (!setting?.models || Object.keys(setting.models).length === 0) {
        return false;
      }
      const entry = store.profiles?.[profileId];
      const owner =
        typeof entry?.provider === "string" && entry.provider.trim()
          ? entry.provider.trim().toLowerCase()
          : profileId.split(":")[0]?.trim().toLowerCase();
      return owner === targetProvider;
    });
    if (!hasOwnerOverride && !runsOnOllamaCloud(params.modelId)) {
      return { hasModelOverride: false };
    }
    const answer = providerRoutability({
      store,
      provider: params.provider,
      kind,
      ...(params.modelId ? { modelId: params.modelId } : {}),
      now,
    });
    return answer.routable
      ? { hasModelOverride: true, keptOut: undefined }
      : {
          hasModelOverride: true,
          keptOut: {
            reason: answer.reason,
            canBill: answer.canBill,
            ...(answer.notUsedInArc ? { notUsedInArc: true as const } : {}),
          },
        };
  } catch {
    return { hasModelOverride: false };
  }
}

function readKeptOutProviders(
  connectedIds: readonly string[],
  kind: RoutableKind,
  now: number,
  modelId?: string,
): KeptOutProviders {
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
      const answer = providerRoutability({
        store,
        provider,
        kind,
        ...(modelId ? { modelId } : {}),
        now,
      });
      if (!answer.routable) {
        keptOut.set(provider, {
          reason: answer.reason,
          canBill: answer.canBill,
          ...(answer.notUsedInArc ? { notUsedInArc: true as const } : {}),
        });
      }
    }
    return keptOut;
  } catch (err) {
    // Fail open: a store that cannot be read keeps nothing out for this call.
    log.warn(`evt=kept_out_providers_unreadable error=${formatErrorMessage(err)}`);
    return NOTHING_KEPT_OUT;
  }
}
