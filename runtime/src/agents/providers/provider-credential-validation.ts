/**
 * Connect-time credential validation shared by providers that can prove a key
 * is good with one free, side-effect-free GET before `providers.connect` links
 * it. A key the provider refuses never lights up a catalogue, and the refusal
 * tells the browser it is safe to discard the vault item it just captured.
 *
 * The two outcomes are deliberately different errors: "refused" is the
 * customer's to fix (wrong or revoked key), "unavailable" is not (network,
 * provider outage), and `providerConnectErrorShape` maps them to different
 * codes. Kimi predates this module and keeps its own pair
 * (kimi-credential-validation.ts); a new provider uses these.
 */

const DEFAULT_TIMEOUT_MS = 8000;

/** The provider answered and said no. The customer needs a different key. */
export class ProviderCredentialValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderCredentialValidationError";
  }
}

/** The provider could not be asked. Nothing is known about the key. */
export class ProviderCredentialValidationUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderCredentialValidationUnavailableError";
  }
}

export type BearerCredentialProbe =
  | { outcome: "accepted" }
  | { outcome: "rejected"; status: number }
  | { outcome: "unavailable"; message: string };

/**
 * One authenticated GET. 2xx accepts; 401 and 403 reject; anything else, and
 * any transport failure, is "unavailable" so an outage never reads as a bad key.
 */
export async function probeBearerCredential(params: {
  url: string;
  apiKey: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}): Promise<BearerCredentialProbe> {
  const fetchFn = params.fetchFn ?? fetch;
  try {
    const response = await fetchFn(params.url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${params.apiKey}`,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(params.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
    if (response.ok) {
      return { outcome: "accepted" };
    }
    if (response.status === 401 || response.status === 403) {
      return { outcome: "rejected", status: response.status };
    }
    return { outcome: "unavailable", message: `HTTP ${response.status}` };
  } catch (error) {
    return {
      outcome: "unavailable",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}
