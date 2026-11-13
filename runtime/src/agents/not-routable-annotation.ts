/**
 * Which providers' models Player One may not pick by itself, for the surfaces
 * that list models (routable model lists plan, phase 1): `models.list`, and
 * through it the `models` tool and the pickers.
 *
 * A sibling of the availability annotation and bound by the same safety
 * properties: an additive field, absent on any store trouble, copies never
 * mutate shared catalogue entries. It is NOT an availability verdict: a model
 * of such a provider is still selectable, and serves when it is chosen on
 * purpose. The answer is the one the implicit default gives
 * (canon/account-routability.ts, a row Player One chose by itself).
 */

import type { NotRoutableReason } from "../canon/account-routability.js";
import { isVoiceOnlyProvider } from "../canon/player-one-voice.js";
import { curatedAutoModelRows } from "../catalog/curated-models.js";
import { planAccountServesKind, providerRoutability } from "./auth-profiles/routability.js";
import { ensureAuthProfileStore } from "./auth-profiles/store.js";
import { normalizeProviderIdForAuth } from "./provider-id.js";

export type NotRoutableAnnotation = {
  /** The level the reason lives at: the provider's accounts. */
  level: "account";
  reason: NotRoutableReason;
};

export type NotRoutableLookup = (provider: string) => NotRoutableAnnotation | undefined;

export function collectNotRoutableAnnotations(params?: { agentDir?: string; now?: number }): NotRoutableLookup {
  let verdictFor: NotRoutableLookup = () => undefined;
  try {
    const store = ensureAuthProfileStore(params?.agentDir);
    const servesChat = (provider: string) =>
      !isVoiceOnlyProvider(provider) && curatedAutoModelRows(provider).length > 0;
    const planServesKind = planAccountServesKind({
      store,
      providers: new Set(
        Object.values(store.profiles ?? {})
          .map((credential) => credential.provider)
          .filter(servesChat),
      ),
      now: params?.now,
    });
    const memo = new Map<string, NotRoutableAnnotation | undefined>();
    verdictFor = (provider) => {
      const key = normalizeProviderIdForAuth(provider);
      if (memo.has(key)) {
        return memo.get(key);
      }
      let annotation: NotRoutableAnnotation | undefined;
      try {
        const answer = providerRoutability({
          store,
          provider,
          kind: "chat",
          origin: "default",
          planServesKind,
          now: params?.now,
        });
        annotation = answer.routable ? undefined : { level: "account", reason: answer.reason };
      } catch {
        annotation = undefined;
      }
      memo.set(key, annotation);
      return annotation;
    };
  } catch {
    // Degraded: annotate nothing, as the list was before.
  }
  return verdictFor;
}
