/**
 * The connected providers Player One may not pick by itself for chat, because
 * every account it could use is kept out of automatic use (routable model
 * lists plan, phase 1; the rule is canon/account-routability.ts).
 *
 * Two answers, since the same account is routable for one kind of row and not
 * for another:
 *
 *   - `placed`: a row the operator wrote into a chain. Its key stays routable
 *     unless a plan account of the same provider serves it.
 *   - `automatic`: a row Player One chose by itself (the implicit default, a
 *     pick by role, Auto's candidates). A key is also kept out when a plan
 *     account of another provider serves chat.
 *
 * Read from the auth profile store the runtime already holds, never a file.
 * Fails open: a store that cannot be read keeps nothing out, so a read error
 * can never strip an instance of its providers.
 */

import type { NotRoutableReason } from "../../canon/account-routability.js";
import { isVoiceOnlyProvider } from "../../canon/player-one-voice.js";
import { planAccountServesKind, providerRoutability } from "../auth-profiles/routability.js";
import { ensureAuthProfileStore } from "../auth-profiles/store.js";

export type KeptOutProviders = {
  placed: ReadonlyMap<string, NotRoutableReason>;
  automatic: ReadonlyMap<string, NotRoutableReason>;
};

export const NOTHING_KEPT_OUT: KeptOutProviders = { placed: new Map(), automatic: new Map() };

export function resolveKeptOutProviders(params: {
  connectedIds: readonly string[];
  /** The provider's chat flagship: a provider with none serves no chat, so its plan serves no chat. */
  flagshipOf: (provider: string) => string | undefined;
  now?: number;
}): KeptOutProviders {
  try {
    const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
    if (Object.keys(store.profiles ?? {}).length === 0) {
      return NOTHING_KEPT_OUT;
    }
    const planServesKind = planAccountServesKind({
      store,
      providers: params.connectedIds.filter((id) => !isVoiceOnlyProvider(id) && params.flagshipOf(id) !== undefined),
      now: params.now,
    });
    const placed = new Map<string, NotRoutableReason>();
    const automatic = new Map<string, NotRoutableReason>();
    for (const provider of params.connectedIds) {
      const asPlaced = providerRoutability({ store, provider, kind: "chat", origin: "placed", now: params.now });
      if (!asPlaced.routable) {
        placed.set(provider, asPlaced.reason);
      }
      const asDefault = providerRoutability({
        store,
        provider,
        kind: "chat",
        origin: "default",
        planServesKind,
        now: params.now,
      });
      if (!asDefault.routable) {
        automatic.set(provider, asDefault.reason);
      }
    }
    return { placed, automatic };
  } catch {
    return NOTHING_KEPT_OUT;
  }
}
