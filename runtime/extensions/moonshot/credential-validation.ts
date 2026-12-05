import {
  ProviderCredentialValidationError,
  ProviderCredentialValidationUnavailableError,
} from "player-one/plugin-sdk/provider-stream";

const MOONSHOT_AI_ORIGIN = "https://api.moonshot.ai";
const MOONSHOT_CN_ORIGIN = "https://api.moonshot.cn";
const KIMI_API_AI_BALANCE_URL = `${MOONSHOT_AI_ORIGIN}/v1/users/me/balance`;
const KIMI_API_CN_BALANCE_URL = `${MOONSHOT_CN_ORIGIN}/v1/users/me/balance`;
const KIMI_CODE_MODELS_URLS = [
  "https://api.kimi.com/coding/v1/models",
  "https://api.kimi.ai/coding/v1/models",
] as const;
const DEFAULT_TIMEOUT_MS = 8000;

function resolveMoonshotBalanceEndpoint(
  configuredBaseUrl?: string,
): { url: string; currency: "USD" | "CNY" } | undefined {
  const candidate = configuredBaseUrl?.trim() || `${MOONSHOT_AI_ORIGIN}/v1`;
  try {
    const url = new URL(candidate);
    const origin = url.origin.toLowerCase();
    if (origin === MOONSHOT_AI_ORIGIN) {
      return { url: KIMI_API_AI_BALANCE_URL, currency: "USD" };
    }
    if (origin === MOONSHOT_CN_ORIGIN) {
      return { url: KIMI_API_CN_BALANCE_URL, currency: "CNY" };
    }
  } catch {
    // Invalid and custom endpoints deliberately do not receive a balance probe.
  }
  return undefined;
}

type CredentialProbe =
  | { outcome: "accepted" }
  | { outcome: "rejected"; status: number }
  | { outcome: "unavailable"; message: string };

async function probeCredential(params: {
  url: string;
  apiKey: string;
  timeoutMs: number;
  fetchFn: typeof fetch;
}): Promise<CredentialProbe> {
  try {
    const response = await params.fetchFn(params.url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${params.apiKey}`,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(params.timeoutMs),
    });
    if (response.ok) {
      return { outcome: "accepted" };
    }
    if (response.status === 401) {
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

/**
 * Verify a Kimi Open Platform (Moonshot) pay-as-you-go API key before
 * `providers.connect` links it. Only official endpoints are probed.
 */
export async function validateMoonshotCredential(params: {
  apiKey: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}): Promise<void> {
  const fetchFn = params.fetchFn ?? fetch;
  const timeoutMs = params.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const moonshotEndpoint = resolveMoonshotBalanceEndpoint(params.baseUrl);
  if (!moonshotEndpoint) {
    return;
  }

  const primary = await probeCredential({
    url: moonshotEndpoint.url,
    apiKey: params.apiKey,
    timeoutMs,
    fetchFn,
  });
  if (primary.outcome === "accepted") {
    return;
  }
  if (primary.outcome === "unavailable") {
    throw new ProviderCredentialValidationUnavailableError(`Could not verify the Kimi API key: ${primary.message}`);
  }

  for (const url of KIMI_CODE_MODELS_URLS) {
    const opposite = await probeCredential({
      url,
      apiKey: params.apiKey,
      timeoutMs,
      fetchFn,
    });
    if (opposite.outcome === "accepted") {
      throw new ProviderCredentialValidationError(
        "This is a Kimi Code subscription key, not a Kimi API pay-as-you-go key. Add it under Kimi Code instead.",
      );
    }
  }

  throw new ProviderCredentialValidationError(
    `Kimi API did not accept this key (HTTP ${primary.status}). Create a pay-as-you-go key at https://platform.kimi.ai/console/api-keys. Kimi Code keys are separate.`,
  );
}

export const __moonshotValidationTesting = {
  KIMI_API_AI_BALANCE_URL,
  KIMI_API_CN_BALANCE_URL,
  KIMI_CODE_MODELS_URLS,
};
