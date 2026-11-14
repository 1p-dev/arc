/**
 * Which providers' models Player One may not pick by itself, for the surfaces
 * that list models (routable model lists plan, phase 1): `models.list`, and
 * through it the `models` tool and the pickers.
 *
 * A sibling of the availability annotation and bound by the same safety
 * properties: an additive field, absent on any store trouble, copies never
 * mutate shared catalogue entries. It is NOT an availability verdict: a model
 * of such a provider is still selectable, and serves when it is chosen on
 * purpose. A provider is marked when every account of it was placed in the
 * not-routable list (canon/account-routability.ts), and a model when the
 * operator put it in the Not routable list on Agent Models
 * (canon/model-routability.ts). The two meet in `resolveRowRoutability`, so
 * the account's level is the one reported when both apply.
 */

import type { NotRoutableReason } from "../canon/account-routability.js";
import { type ModelNotRoutableReason, resolveRowRoutability } from "../canon/model-routability.js";
import { providerRoutability } from "./auth-profiles/routability.js";
import { ensureAuthProfileStore } from "./auth-profiles/store.js";
import { modelKey } from "./model-key.js";
import { normalizeProviderIdForAuth } from "./provider-id.js";
import { readAllowedModelKeys, readNotRoutableModelKeys } from "./routing/store.js";

export type NotRoutableAnnotation =
  /** The provider's accounts are all kept out. */
  | { level: "account"; reason: NotRoutableReason }
  /** The model is in the Not routable list on Agent Models. */
  | { level: "model"; reason: ModelNotRoutableReason };

/** The verdict for a provider's models, or, given a model id, for that model on it. */
export type NotRoutableLookup = (provider: string, modelId?: string) => NotRoutableAnnotation | undefined;

export function collectNotRoutableAnnotations(params?: { agentDir?: string; now?: number }): NotRoutableLookup {
  let accountFor: (provider: string) => NotRoutableAnnotation | undefined = () => undefined;
  let notRoutableModels: ReadonlySet<string> = new Set();
  let allowedModels: ReadonlySet<string> = new Set();
  try {
    notRoutableModels = readNotRoutableModelKeys();
    allowedModels = readAllowedModelKeys("chat");
  } catch {
    // Degraded: no model is marked, as the list was before.
  }
  try {
    const store = ensureAuthProfileStore(params?.agentDir);
    const memo = new Map<string, NotRoutableAnnotation | undefined>();
    accountFor = (provider) => {
      const key = normalizeProviderIdForAuth(provider);
      if (memo.has(key)) {
        return memo.get(key);
      }
      let annotation: NotRoutableAnnotation | undefined;
      try {
        const answer = providerRoutability({ store, provider, kind: "chat", now: params?.now });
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
  return (provider, modelId) => {
    const account = accountFor(provider);
    // One rule for a row, account before model, as the router and the walk ask it.
    const verdict = resolveRowRoutability({
      kind: "chat",
      modelKey: modelId ? modelKey(provider, modelId) : "",
      ...(account?.level === "account" ? { accountReason: account.reason } : {}),
      allowedModels,
      blockedModels: notRoutableModels,
    });
    if (verdict.routable) {
      return undefined;
    }
    return verdict.level === "account"
      ? { level: "account", reason: verdict.reason }
      : { level: "model", reason: verdict.reason };
  };
}
