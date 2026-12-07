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
import { type HarnessEndpointModels, harnessSessionModelsOfKey } from "../../seat-keys/harness-session-registry.js";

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

/** Optional `@<viaProfileId>` payer-affinity allowlist for `provider` on a session's key; undefined when unpinned. */
export function pinnedAccountsOfKey(keyId: string | undefined, provider: string): readonly string[] | undefined {
  const models = keyId ? harnessSessionModelsOfKey(keyId) : undefined;
  const pins = models?.profilePins?.[normalizeProviderId(provider)];
  return pins && pins.length > 0 ? pins : undefined;
}
