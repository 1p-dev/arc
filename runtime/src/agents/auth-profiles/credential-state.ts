import { isPlayerOnePlanAccount } from "../../canon/player-one-plans.js";
import { coerceSecretRef, normalizeSecretInputString } from "../../config/types.secrets.js";
import type { AuthProfileCredential } from "./types.js";

export type AuthCredentialReasonCode = "ok" | "missing_credential" | "invalid_expires" | "expired" | "unresolved_ref";

export type TokenExpiryState = "missing" | "valid" | "expired" | "invalid_expires";

export function resolveTokenExpiryState(expires: unknown, now = Date.now()): TokenExpiryState {
  if (expires === undefined) {
    return "missing";
  }
  if (typeof expires !== "number") {
    return "invalid_expires";
  }
  if (!Number.isFinite(expires) || expires <= 0) {
    return "invalid_expires";
  }
  return now >= expires ? "expired" : "valid";
}

/**
 * A credential the platform stores for its own services (the Groq key behind
 * voice transcription, synced from GROQ_API_KEY at boot), marked by its
 * `vaultManaged` value. It is not an account the operator connected, so no
 * surface should offer it as one.
 */
export function isManagedInfrastructureCredential(credential: AuthProfileCredential): boolean {
  return credential.metadata?.vaultManaged?.startsWith("managed-infrastructure-") === true;
}

/**
 * A profile the platform owns rather than the operator: an infrastructure key
 * (`isManagedInfrastructureCredential`) or a Player One AI plan account
 * (`canon/player-one-plans.ts`, which this install's platform gave it). A backup
 * never carries one into another install, and a restore keeps the target's own.
 */
export function isPlatformOwnedProfile(profileId: string, credential: AuthProfileCredential): boolean { // secret-scan-ok: a type
  return isManagedInfrastructureCredential(credential) || isPlayerOnePlanAccount(profileId);
}

function hasConfiguredSecretRef(value: unknown): boolean {
  return coerceSecretRef(value) !== null;
}

function hasConfiguredSecretString(value: unknown): boolean {
  return normalizeSecretInputString(value) !== undefined;
}

/**
 * The environment variable an API-key or token profile's secret only points
 * at: a reference whose source is the environment (the CLI's
 * `--secret-input-mode ref` wrote one), explicit or as a `${NAME}` value, the
 * way the secrets layer reads it (the reference wins over a plain value).
 * Such a profile is not a provider connection (operator, 2026-11-13): a key in
 * the environment is only ever imported, never used to call a provider. The
 * store drops it on load and the re-add notice names the variable. A
 * reference to a file or a command is left as it is. Reads a raw stored entry
 * too, so the boot can name one the store has not dropped from its file yet.
 */
export function environmentReferenceOf(credential: unknown): string | undefined {
  if (!credential || typeof credential !== "object") {
    return undefined;
  }
  const entry = credential as Record<string, unknown>;
  const [value, refValue] =
    entry.type === "api_key"
      ? [entry.key, entry.keyRef]
      : entry.type === "token"
        ? [entry.token, entry.tokenRef]
        : [undefined, undefined];
  const ref = coerceSecretRef(refValue) ?? coerceSecretRef(value);
  return ref?.source === "env" && ref.id.trim() ? ref.id.trim() : undefined;
}

export function evaluateStoredCredentialEligibility(params: { credential: AuthProfileCredential; now?: number }): {
  eligible: boolean;
  reasonCode: AuthCredentialReasonCode;
} {
  const now = params.now ?? Date.now();
  const credential = params.credential;

  // An environment reference holds no credential of its own: it is not a
  // connection (environmentReferenceOf).
  if (environmentReferenceOf(credential)) {
    return { eligible: false, reasonCode: "missing_credential" };
  }

  if (credential.type === "api_key") {
    const hasKey = hasConfiguredSecretString(credential.key);
    const hasKeyRef = hasConfiguredSecretRef(credential.keyRef);
    if (!hasKey && !hasKeyRef) {
      return { eligible: false, reasonCode: "missing_credential" };
    }
    return { eligible: true, reasonCode: "ok" };
  }

  if (credential.type === "token") {
    const hasToken = hasConfiguredSecretString(credential.token);
    const hasTokenRef = hasConfiguredSecretRef(credential.tokenRef);
    if (!hasToken && !hasTokenRef) {
      return { eligible: false, reasonCode: "missing_credential" };
    }

    const expiryState = resolveTokenExpiryState(credential.expires, now);
    if (expiryState === "invalid_expires") {
      return { eligible: false, reasonCode: "invalid_expires" };
    }
    if (expiryState === "expired") {
      return { eligible: false, reasonCode: "expired" };
    }
    return { eligible: true, reasonCode: "ok" };
  }

  // A sign-in held on a computer holds no secret: it is never a credential to resolve or dispatch on.
  if (credential.type === "machine") {
    return { eligible: false, reasonCode: "missing_credential" };
  }

  if (
    normalizeSecretInputString(credential.access) === undefined &&
    normalizeSecretInputString(credential.refresh) === undefined &&
    !hasConfiguredSecretRef(credential.oauthRef)
  ) {
    return { eligible: false, reasonCode: "missing_credential" };
  }
  return { eligible: true, reasonCode: "ok" };
}
