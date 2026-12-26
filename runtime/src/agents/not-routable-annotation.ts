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
import type { BillingPhrase } from "../canon/billing-phrase.js";
import { type DecidingLevel, type ModelNotRoutableReason, resolveRowRoutability } from "../canon/model-routability.js";
import { needsOkAccountOf, providerRoutability } from "./auth-profiles/routability.js";
import { ensureAuthProfileStore } from "./auth-profiles/store.js";
import { billingPhraseServingKind } from "./model-billing.js";
import { modelKey } from "./model-key.js";
import { normalizeProviderId } from "./provider-id.js";
import { readAllowedModelKeys, readNotRoutableModelKeys } from "./routing/store.js";

export type NotRoutableAnnotation =
  /**
   * The provider's accounts are all kept out. `needsOk`: the operator allowed the model, but those accounts bill and
   * were never allowed for chat, so it waits for the operator's OK (canon `resolveRowRoutability`).
   */
  | {
      level: "account";
      reason: NotRoutableReason;
      needsOk?: true;
      needsOkAccount?: string;
      /** Every account that serves it is off in Arc (Use in Arc, T-1206): never served, picked or not. */
      notUsedInArc?: true;
    }
  /** The model is in the Not routable list on Agent Models. */
  | { level: "model"; reason: ModelNotRoutableReason };

/** The verdict for a provider's models, or, given a model id, for that model on it. */
export type NotRoutableLookup = (provider: string, modelId?: string) => NotRoutableAnnotation | undefined;

type AccountAnswer = { reason: NotRoutableReason; canBill: boolean; needsOkAccount?: string; notUsedInArc?: true };

export function collectNotRoutableAnnotations(params?: { agentDir?: string; now?: number }): NotRoutableLookup {
  let accountFor: (provider: string, modelId?: string) => AccountAnswer | undefined = () => undefined;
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
    const memo = new Map<string, AccountAnswer | undefined>();
    accountFor = (provider, modelId) => {
      // By the model's own provider: a coding plan and the per-use models on the same key get different answers.
      const key = `${normalizeProviderId(provider)}\u0000${modelId ?? ""}`;
      if (memo.has(key)) {
        return memo.get(key);
      }
      let annotation: AccountAnswer | undefined;
      try {
        const answer = providerRoutability({
          store,
          provider,
          kind: "chat",
          ...(modelId ? { modelId } : {}),
          now: params?.now,
        });
        const okAccount = needsOkAccountOf(store, answer, modelId, provider);
        annotation = answer.routable
          ? undefined
          : {
              reason: answer.reason,
              canBill: answer.canBill,
              ...(okAccount ? { needsOkAccount: okAccount } : {}),
              ...(answer.notUsedInArc ? { notUsedInArc: true as const } : {}),
            };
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
    const account = accountFor(provider, modelId);
    // One rule for a row, account before model, as the router and the walk ask it.
    const verdict = resolveRowRoutability({
      kind: "chat",
      modelKey: modelId ? modelKey(provider, modelId) : "",
      ...(account ? { accountReason: account.reason, accountCanBill: account.canBill } : {}),
      allowedModels,
      blockedModels: notRoutableModels,
    });
    if (account?.notUsedInArc) {
      return { level: "account", reason: account.reason, notUsedInArc: true };
    }
    if (verdict.routable) {
      return undefined;
    }
    return verdict.level === "account"
      ? {
          level: "account",
          reason: verdict.reason,
          ...(verdict.needsOk ? { needsOk: true as const } : {}),
          ...(verdict.needsOk && account?.needsOkAccount ? { needsOkAccount: account.needsOkAccount } : {}),
        }
      : { level: "model", reason: verdict.reason };
  };
}

/** What a chat row reports about itself besides why it is kept out: how it bills and the level that decided it. */
export type ChatRowDecision = { decidedBy: DecidingLevel; billing: BillingPhrase };

/**
 * The deciding level and the billing phrase of a chat model row, for `models.list` and, through it, the pages and the
 * tools (routing experience: "every row carries its phrase and the level that decided it"). One read of the stores
 * serves every row. `off` is the availability annotation's (an ignored model, a provider or account switched off), so
 * the caller says so when it has that verdict; this answers the levels the canon's rule decides.
 */
export function collectChatRowDecisions(params?: {
  agentDir?: string;
  now?: number;
}): (provider: string, modelId: string, opts?: { off?: boolean }) => ChatRowDecision {
  const lookup = collectNotRoutableAnnotations(params);
  let allowed: ReadonlySet<string> = new Set();
  try {
    allowed = readAllowedModelKeys("chat");
  } catch {
    // Degraded: no model is reported as allowed.
  }
  const billing = new Map<string, BillingPhrase>();
  const phraseOf = (provider: string, modelId: string): BillingPhrase => {
    const key = `${normalizeProviderId(provider)}\u0000${modelId}`;
    let phrase = billing.get(key);
    if (!phrase) {
      phrase = billingPhraseServingKind(provider, "chat", modelId);
      billing.set(key, phrase);
    }
    return phrase;
  };
  return (provider, modelId, opts) => {
    const verdict = lookup(provider, modelId);
    const decidedBy: DecidingLevel = opts?.off
      ? "off"
      : verdict
        ? verdict.level === "account"
          ? "account"
          : "blocked"
        : allowed.has(modelKey(provider, modelId))
          ? "allowed"
          : "nothing";
    return { decidedBy, billing: phraseOf(provider, modelId) };
  };
}
