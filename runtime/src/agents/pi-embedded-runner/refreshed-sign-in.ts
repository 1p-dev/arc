import type { ResolvedProviderAuth } from "../model-auth.js";
import { assertSignInDestination, type SignInTarget } from "../providers/sign-in-destination.js";

/**
 * The credential of an account whose sign-in was refreshed while this run held it (`run.ts`'s in-process runtime
 * keys), in place of resolving it again. It is held where `getApiKeyForModel` holds every credential: a sign-in goes
 * only to its provider's own service, over its own API (`sign-in-destination.ts`), so a refresh never carries one past
 * that rule.
 */
export function refreshedSignInAuth(params: {
  profileId: string;
  apiKey: string;
  model: SignInTarget;
}): ResolvedProviderAuth {
  assertSignInDestination(params.model, "oauth");
  return {
    apiKey: params.apiKey, // secret-scan-ok: in-process runtime key
    profileId: params.profileId,
    source: `profile:${params.profileId}`,
    mode: "oauth",
  };
}
