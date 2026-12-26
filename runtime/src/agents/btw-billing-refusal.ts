/**
 * Why a side question (`/btw`) isn't sent in a chat on a harness's own sign-in (Antigravity CLI). The chat's messages
 * run on the person's own plan, while a side question is answered by a model of Arc's on one of Arc's accounts. When
 * that account can add to a bill, nothing in the chat says so, so the question is refused, whether or not a model is
 * saved for the chat: Arc serves none of the harness's own models, so a saved one doesn't change who pays.
 */

import type { Api, Model } from "@earendil-works/pi-ai";
import { type BillingPhrase, phraseCanBill } from "../canon/billing-phrase.js";
import { isFixtureProvider } from "../canon/fixture-providers.js";
import { harnessDefinitionOf } from "../canon/harnesses/index.js";
import { providerConsumerLabel } from "../canon/provider-account-subject.js";
import type { SessionEntry } from "../config/sessions.js";
import { accountUseSubject } from "./auth-profiles/account-use-refusal.js";
import { accountOwnerBillingSetting } from "./auth-profiles/owner-billing-read.js";
import { isKeylessStoredProfile } from "./auth-profiles/routability.js";
import { ensureAuthProfileStore } from "./auth-profiles/store.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { isOwnSignInHarnessMeta } from "./harness-chat-model/recorded-model.js";
import { isLocalStandInApiKey } from "./model-auth-markers.js";
import type { ResolvedProviderAuth } from "./model-auth.js";
import { billingPhraseOfCredentialForProvider } from "./model-billing.js";
import { runsOnOllamaCloud } from "./ollama-defaults.js";
import { refusalMayNameAccounts } from "./turn-use-scope.js";

/**
 * How the call bills, as the provider the model runs on: a coding plan and the vendor's per-use models can share one
 * key, stored under either name. A key with no stored account is free on a local endpoint; a host's cloud identity bills.
 */
function billingPhraseOfCall(store: AuthProfileStore, model: Model<Api>, auth: ResolvedProviderAuth): BillingPhrase {
  if (auth.profileId) {
    const credential = store.profiles[auth.profileId]; // secret-scan-ok: stored profile lookup
    return credential
      ? billingPhraseOfCredentialForProvider({
          provider: model.provider,
          credential,
          ownerBilling: accountOwnerBillingSetting(store, auth.profileId),
          modelId: model.id,
          keyless: isKeylessStoredProfile(store, auth.profileId, model.id),
        })
      : "pay_per_use";
  }
  const local = isLocalStandInApiKey(auth.apiKey ?? "") && !runsOnOllamaCloud(model.id);
  return local || isFixtureProvider(model.provider) ? "free" : "pay_per_use";
}

/** The sentence to answer with instead of asking `model` on the account `auth` came from; undefined when it may be asked. */
export function sideQuestionBillingRefusal(params: {
  sessionEntry: SessionEntry;
  agentDir: string;
  model: Model<Api>;
  auth: ResolvedProviderAuth;
}): string | undefined {
  const { model, auth } = params;
  const { acp } = params.sessionEntry;
  if (!isOwnSignInHarnessMeta(acp)) {
    return undefined;
  }
  // Read now, after the key was: taking it can refresh what the account says of paid extra usage.
  const store = ensureAuthProfileStore(params.agentDir, { allowKeychainPrompt: false });
  const phrase = billingPhraseOfCall(store, model, auth);
  if (!phraseCanBill(phrase)) {
    return undefined;
  }
  // Only the owner's own turn is told which account it is, and not in a sandboxed chat.
  const account = !refusalMayNameAccounts(undefined)
    ? "one of Arc's accounts"
    : auth.profileId
      ? accountUseSubject(store, auth.profileId)
      : providerConsumerLabel(model.provider);
  const bills = phrase === "plan_can_cost_extra" ? "can cost extra on top of its plan" : "bills per use";
  const harness = harnessDefinitionOf(acp?.agent)?.displayName ?? "the chat's harness";
  return (
    `⚠️ /btw was not sent: in this chat it would be answered by ${model.name || model.id} on ${account}, which ${bills}.` +
    ` Send the question as a normal message and ${harness} answers it on its own sign-in.`
  );
}
