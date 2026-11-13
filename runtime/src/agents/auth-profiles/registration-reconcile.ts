/**
 * Boot heal for an account whose credential is in the auth store but whose
 * registration (`auth.profiles.<id>` in 1p.json) is not. The router counts a
 * provider as connected from that registration, the providers store or a
 * connection row, so a sign-in with no registration leaves the instance with
 * "no provider connected": no default model, empty pickers, and a routing page
 * with nothing to show. The registration is metadata of the credential, so the
 * store is the truth and the config follows it. It goes missing when an older
 * config file is restored over a newer one, as a recovery once did on a 4.0.25
 * tenant.
 *
 * Adds only what is missing, never changes or removes an entry, and logs ids and
 * providers only.
 */
import { isVoiceOnlyProvider } from "../../canon/player-one-voice.js";
import { SKIP_WRITE, mutateConfigFile } from "../../config/mutate.js";
import { textFromUnknown } from "../../shared/unknown-text.js";
import type { Logger } from "./account-identity.js";
import { loadAuthProfileStore } from "./store.js";

type Registration = { provider: string; mode: "token" | "oauth" | "api_key" };

function registrationsInStore(): Map<string, Registration> {
  const found = new Map<string, Registration>();
  const { profiles } = loadAuthProfileStore({ mode: "canonical-no-external-sync" });
  for (const [id, credential] of Object.entries(profiles)) {
    const provider = typeof credential?.provider === "string" ? credential.provider.trim() : "";
    const mode = credential?.type;
    // The platform's own voice key is never an operator's connection and was never registered.
    if (provider && !isVoiceOnlyProvider(provider) && (mode === "oauth" || mode === "api_key" || mode === "token")) {
      found.set(id, { provider, mode });
    }
  }
  return found;
}

/** Returns the profile ids it registered. Fail-open: a failure is logged and boot goes on. */
export async function reconcileAuthProfileRegistrations(
  log: Logger,
  /** Called after a registration is written, to drop what was compiled without it (the router's connected set). */
  onRegistered?: () => void,
): Promise<string[]> {
  try {
    const inStore = registrationsInStore();
    if (inStore.size === 0) {
      return [];
    }
    const added: string[] = [];
    await mutateConfigFile(
      (config) => {
        for (const [id, registration] of inStore) {
          if (config.auth?.profiles?.[id]) {
            continue;
          }
          config.auth = { ...config.auth, profiles: { ...config.auth?.profiles, [id]: registration } };
          added.push(id);
        }
        return added.length > 0 ? true : SKIP_WRITE;
      },
      { label: "auth-profile-registration-reconcile" },
    );
    if (added.length > 0) {
      onRegistered?.();
      log.info(
        `[auth-profiles] evt=auth_registration_restored profiles=${added.join(",")} (credential in the store, registration missing from the config)`,
      );
    }
    return added;
  } catch (err) {
    log.warn(`[auth-profiles] registration reconcile failed: ${textFromUnknown(err)}`);
    return [];
  }
}
