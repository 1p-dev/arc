import { harnessesWaitForChat } from "../../agents/auth-profiles/routability.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { credentialIdentity } from "./credential-identity.js";
import type { HarnessPoolYes } from "./list.js";

/**
 * Whether a harness must leave this account alone since the operator corrected it to be on a plan with Chat off: no
 * harness starts on it by itself. It may use it once Chat is on, or with a yes of its own to this very key, one given
 * while the account still billed included.
 */
export function waitsSincePlanCorrection(
  store: AuthProfileStore,
  profileId: string,
  yes: Pick<HarnessPoolYes, "fingerprint"> | undefined,
): boolean {
  return (
    harnessesWaitForChat(store, profileId) &&
    (yes?.fingerprint === undefined || yes.fingerprint !== credentialIdentity(store, profileId))
  );
}
