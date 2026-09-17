import {
  ProviderCredentialValidationError,
  ProviderCredentialValidationUnavailableError,
  probeBearerCredential,
} from "./provider-credential-validation.js";

const TYPESAFE_OFFICIAL_ORIGIN = "https://api.typesafe.ai";
const TYPESAFE_MODELS_URL = `${TYPESAFE_OFFICIAL_ORIGIN}/v1/models`;

/** Where a customer creates a key. Named in the refusal so it is actionable. */
export const TYPESAFE_KEY_CONSOLE_URL = "https://console.typesafe.ai/settings/keys";

function isOfficialTypeSafeBaseUrl(baseUrl?: string): boolean {
  if (!baseUrl?.trim()) {
    return true;
  }
  try {
    return new URL(baseUrl).origin.toLowerCase() === TYPESAFE_OFFICIAL_ORIGIN;
  } catch {
    return false;
  }
}

/**
 * Verify a TypeSafe key before `providers.connect` links it. TypeSafe is a
 * judgment-only provider, so there is no chat model for the Providers page's
 * Test button to probe; without this a mistyped key would sit "configured" until
 * the first `judge` call failed. GET /v1/models answers 200 for a live key and
 * 401 for anything else, spends no tokens, and has no side effects (verified
 * live 2026-09-17).
 *
 * Only the official origin is probed: a canonical provider id may deliberately
 * target a private proxy, and its key belongs only at that configured origin.
 */
export async function validateTypeSafeProviderCredential(params: {
  apiKey: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}): Promise<void> {
  if (!isOfficialTypeSafeBaseUrl(params.baseUrl)) {
    return;
  }
  const probe = await probeBearerCredential({
    url: TYPESAFE_MODELS_URL,
    apiKey: params.apiKey,
    timeoutMs: params.timeoutMs,
    fetchFn: params.fetchFn,
  });
  if (probe.outcome === "accepted") {
    return;
  }
  if (probe.outcome === "unavailable") {
    throw new ProviderCredentialValidationUnavailableError(`Could not verify the TypeSafe key: ${probe.message}`);
  }
  throw new ProviderCredentialValidationError(
    `TypeSafe did not accept this key (HTTP ${probe.status}). TypeSafe is in private preview, so keys are issued to invited accounts only. Create or check yours at ${TYPESAFE_KEY_CONSOLE_URL}.`,
  );
}
