import * as fs from "node:fs";
import { resolveAuthStorePathForDisplay } from "player-one/plugin-sdk/agent-runtime";
import { evaluateStoredCredentialEligibility, type AuthProfileCredential } from "player-one/plugin-sdk/provider-auth";

export type AuthState = "present" | "absent" | "unknown";

function readAuthProfiles(): Record<string, AuthProfileCredential> | null {
  try {
    const raw = fs.readFileSync(resolveAuthStorePathForDisplay(), "utf8");
    const parsed = JSON.parse(raw) as {
      profiles?: Record<string, AuthProfileCredential>;
    };
    return parsed.profiles ?? {};
  } catch {
    return null;
  }
}

/** Resolve provider auth without reading secret material.
 *
 * A provider is connected only through the credential store: a key in the
 * environment never calls a provider, so it never counts here (plan
 * one-provider-connection, phase 7). A readable store is authoritative. Any eligible named profile counts,
 * including keyRef, tokenRef and oauthRef entries produced by the vault
 * migration. An unreadable store remains unknown so catalogue pruning fails
 * open rather than blanking a picker during a transient file error.
 */
export function providerAuthState(
  providerIds: readonly string[],
  /**
   * How a provider id is compared, applied to the accepted ids and to each
   * stored credential's provider alike. Left out, ids compare lowercased. The
   * generic curated hook passes the auth-id normaliser, so a plan variant and
   * its base provider share one credential.
   */
  normalizeId: (id: string) => string = (id) => id,
): AuthState {
  const profiles = readAuthProfiles();
  if (profiles === null) return "unknown";
  const normalize = (id: string) => normalizeId(id.trim().toLowerCase());
  const acceptedProviders = new Set(providerIds.map(normalize));

  for (const [profileId, credential] of Object.entries(profiles)) {
    if (!credential || typeof credential !== "object") continue;
    const rawProvider =
      typeof credential.provider === "string" && credential.provider.trim()
        ? credential.provider
        : profileId.split(":", 1)[0];
    const provider = rawProvider ? normalize(rawProvider) : undefined;
    if (!provider || !acceptedProviders.has(provider)) continue;
    if (credential.type !== "api_key" && credential.type !== "token" && credential.type !== "oauth") {
      continue;
    }
    if (evaluateStoredCredentialEligibility({ credential }).eligible) {
      return "present";
    }
  }
  return "absent";
}
