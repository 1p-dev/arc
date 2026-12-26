/**
 * What the endpoint serves a harness session's key: the models its routing profile gave it at its start
 * (`HarnessEndpointModels`, held with the key in `seat-keys/harness-session-registry.ts`), and nothing of another
 * profile's. Nothing the harness sends changes it: the profile is the one its agent named when the session started,
 * read through the key.
 *
 * A session whose key carries no profile (a key made by an older build, or a test) is served as before: by its pool,
 * with no hold on providers.
 */

import { normalizeProviderId } from "../../agents/provider-id.js";
import { splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import { type HarnessEndpointModels, harnessSessionModelsOfKey } from "../../seat-keys/harness-session-registry.js";
import { splitExplicitModelRef } from "../../sessions/model-overrides.js";
import type { NamedEntry } from "./entry-account.js";

/** The providers a session's profile serves it from: its model's, and every served model's. */
export function sessionProviders(models: HarnessEndpointModels): Set<string> {
  const providers = new Set<string>();
  if (models.provider) {
    providers.add(normalizeProviderId(models.provider));
  }
  for (const model of models.served) {
    if (model.provider) {
      providers.add(normalizeProviderId(model.provider));
    }
  }
  return providers;
}

/** The session's models when its key is bound to a profile that names any; undefined otherwise. */
export function profiledSessionOfKey(keyId: string | undefined): HarnessEndpointModels | undefined {
  const models = keyId ? harnessSessionModelsOfKey(keyId) : undefined;
  return models?.profile && sessionProviders(models).size > 0 ? models : undefined;
}

/**
 * Whether a model a session is set to is the one it started on. A name without a provider is compared by its id, and a
 * level written with the model (`provider/model[high]`) says nothing of which model it is.
 */
function isSessionMain(models: HarnessEndpointModels, setModel: string): boolean {
  const model = splitTrailingThinkingLevel(setModel).ref;
  if (model === models.main) {
    return true;
  }
  const ref = splitExplicitModelRef(model);
  return (
    ref !== undefined &&
    ref.model === models.main &&
    normalizeProviderId(ref.provider) === normalizeProviderId(models.provider ?? "")
  );
}

/**
 * The models the session may move along when no account can serve the one asked for, in its profile's order. None while
 * the chat is set to another model than it started on: that model was chosen by itself, as in a chat started on a
 * chosen model, which has no order either. Set back to the first one, the chat has its order again.
 */
export function profileOrderOfKey(keyId: string | undefined, setModel: string | undefined): readonly string[] {
  const models = profiledSessionOfKey(keyId);
  return models?.chain && (!setModel || isSessionMain(models, setModel)) ? models.chain : [];
}

/** The provider a bare id the harness sends is served from: the served model of that id's, else the session model's. */
export function sessionProviderOfBareId(models: HarnessEndpointModels, id: string): string | undefined {
  const served = models.served.find((model) => model.id === id);
  return served?.provider ?? models.provider;
}

/**
 * The refusal for a request a key bound to a profile makes for a model outside it, on a route that cannot serve it the
 * session's own model instead (the strict surface forwards the body untouched to the model it names).
 */
export function outsideProfileRefusal(keyId: string | undefined, provider: string): string | undefined {
  const models = profiledSessionOfKey(keyId);
  return models && !sessionProviders(models).has(normalizeProviderId(provider))
    ? `This session's routing profile "${models.profile}" serves no ${provider} model.`
    : undefined;
}

/** The session's own model, qualified, for a key bound to a profile; undefined otherwise. */
export function sessionMainOfKey(keyId: string | undefined): string | undefined {
  const models = profiledSessionOfKey(keyId);
  return models?.main && models.provider ? `${models.provider}/${models.main}` : undefined;
}

/**
 * The entries a request for `modelId` of `provider` is on, in order: those of that model when they name an account, else
 * those of the session's own model, else of the model asked for, else of that provider's first. One that names no
 * account leaves the accounts to the pool, whatever the others name.
 */
export function entriesOfKey(
  keyId: string | undefined,
  provider: string,
  modelId?: string,
): readonly { model: string; profileId?: string }[] {
  const models = keyId ? harnessSessionModelsOfKey(keyId) : undefined;
  const prefix = `${normalizeProviderId(provider)}/`;
  const entries = (models?.entryAccounts ?? []).filter((entry) => entry.model.startsWith(prefix));
  const of = (model: string | undefined) => entries.filter((entry) => entry.model === model);
  const asked = modelId ? of(`${prefix}${modelId}`) : [];
  if (asked[0]?.profileId) {
    return asked;
  }
  const own = of(`${models?.provider}/${models?.main}`);
  return own.length > 0 ? own : asked.length > 0 ? asked : of(entries[0]?.model);
}

/** The first routing entry of the session for this model (`provider/model`), when it names an account. */
export function namedEntryOfModel(keyId: string | undefined, model: string): NamedEntry | undefined {
  const entry = (keyId ? harnessSessionModelsOfKey(keyId) : undefined)?.entryAccounts?.find(
    (candidate) => candidate.model === model,
  );
  return entry?.profileId ? { model, profileId: entry.profileId } : undefined;
}

/** The entry the session's start left at its named account's limit (`HarnessEndpointModels.leftAtLimit`). */
export function entryLeftAtLimitOfKey(keyId: string | undefined): { from: NamedEntry; to: string } | undefined {
  const models = keyId ? harnessSessionModelsOfKey(keyId) : undefined;
  return models?.leftAtLimit && models.main
    ? { from: models.leftAtLimit, to: `${models.provider}/${models.main}` }
    : undefined;
}

/** The accounts a person named with the session's models, which may be ones used only when picked. */
export function personNamedAccountsOfKey(keyId: string | undefined): readonly string[] {
  return (keyId ? harnessSessionModelsOfKey(keyId)?.personNamedAccounts : undefined) ?? [];
}

/** Optional `@<viaProfileId>` payer-affinity allowlist for `provider` on a session's key; undefined when unpinned. */
export function pinnedAccountsOfKey(keyId: string | undefined, provider: string): readonly string[] | undefined {
  const models = keyId ? harnessSessionModelsOfKey(keyId) : undefined;
  const pins = models?.profilePins?.[normalizeProviderId(provider)];
  return pins && pins.length > 0 ? pins : undefined;
}
