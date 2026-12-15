import type { KnownCredential } from "../../infra/exec-output-redaction.js";
import { MIN_MASKABLE_SECRET_LENGTH } from "../../vault/maskable-values.js";
import {
  getAuthProfileStoreFileStamp,
  getAuthProfileStoreGeneration,
  loadAuthProfileStoreForSecretsRuntime,
} from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";

/**
 * Lazy runtime boundary for reading plaintext auth-profile credentials and
 * externally synced CLI OAuth tokens into `tool-result-mask/secrets.ts`,
 * keeping `auth-profiles/store.ts` out of the eager tool-result-mask chunk.
 */

function pushIfMaskable(out: KnownCredential[], name: string, value: unknown): void {
  if (typeof value === "string" && value.length >= MIN_MASKABLE_SECRET_LENGTH) {
    out.push({ name, value });
  }
}

/** Extract exact maskable secret values from an auth-profile store (plaintext keys and OAuth tokens only). */
export function extractAuthProfileSecrets(store: AuthProfileStore): KnownCredential[] {
  const entries: KnownCredential[] = [];
  for (const [profileId, cred] of Object.entries(store.profiles ?? {})) {
    if (!cred || typeof cred !== "object") {
      continue;
    }
    const name = `auth-profile:${profileId}`;
    if (cred.type === "api_key") {
      pushIfMaskable(entries, name, cred.key);
    } else if (cred.type === "token") {
      pushIfMaskable(entries, name, cred.token);
    } else if (cred.type === "oauth") {
      pushIfMaskable(entries, name, cred.access);
      pushIfMaskable(entries, name, cred.refresh);
    }
  }
  return entries;
}

export function readAuthProfileMaskStamp(now: number): string {
  const generation = getAuthProfileStoreGeneration();
  const fileStamp = getAuthProfileStoreFileStamp(undefined, now) ?? "";
  return `${generation}:${fileStamp}`;
}

export function loadAuthProfileMaskEntries(): KnownCredential[] {
  const store = loadAuthProfileStoreForSecretsRuntime();
  return extractAuthProfileSecrets(store);
}
