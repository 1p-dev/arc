import {
  evaluateStoredCredentialEligibility,
  type AuthProfileCredential,
} from "openclaw/plugin-sdk/provider-auth";
import * as fs from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";

export type AuthState = "present" | "absent" | "unknown";

function resolveAuthProfilesPath(): string | null {
  const candidates = [
    nodePath.join(os.homedir(), ".openclaw", "agents", "default", "agent", "auth-profiles.json"),
    "/data/state/agents/default/agent/auth-profiles.json",
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // Try the next known compatibility path.
    }
  }
  return null;
}

function readAuthProfiles(): Record<string, AuthProfileCredential> | null {
  const authPath = resolveAuthProfilesPath();
  if (!authPath) return null;
  try {
    const raw = fs.readFileSync(authPath, "utf8");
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
 * A readable store is authoritative. Any eligible named profile counts,
 * including keyRef, tokenRef and oauthRef entries produced by the vault
 * migration. An unreadable store remains unknown so catalogue pruning fails
 * open rather than blanking a picker during a transient file error.
 */
export function providerAuthState(
  providerIds: readonly string[],
  envVars: readonly string[] = [],
): AuthState {
  for (const envVar of envVars) {
    if ((process.env[envVar] ?? "").trim().length > 0) return "present";
  }

  const profiles = readAuthProfiles();
  if (profiles === null) return "unknown";
  const acceptedProviders = new Set(providerIds.map((provider) => provider.trim().toLowerCase()));

  for (const [profileId, credential] of Object.entries(profiles)) {
    if (!credential || typeof credential !== "object") continue;
    const provider =
      typeof credential.provider === "string" && credential.provider.trim()
        ? credential.provider.trim().toLowerCase()
        : profileId.split(":", 1)[0]?.trim().toLowerCase();
    if (!provider || !acceptedProviders.has(provider)) continue;
    if (
      credential.type !== "api_key" &&
      credential.type !== "token" &&
      credential.type !== "oauth"
    ) {
      continue;
    }
    if (evaluateStoredCredentialEligibility({ credential }).eligible) {
      return "present";
    }
  }
  return "absent";
}
