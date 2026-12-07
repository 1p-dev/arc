import {
  ProviderCredentialValidationError,
  ProviderCredentialValidationUnavailableError,
} from "player-one/plugin-sdk/provider-stream";

/**
 * Kimi Code's two services, each with its own accounts and console: a key
 * works only on its own region's host. A connection that names no host is on
 * China, the kimi-coding plugin's default.
 */
const KIMI_CODE_REGIONS = {
  china: {
    origin: "https://api.kimi.com",
    modelsUrl: "https://api.kimi.com/coding/v1/models",
    console: "https://www.kimi.com/code/console",
    label: "China",
  },
  overseas: {
    origin: "https://api.kimi.ai",
    modelsUrl: "https://api.kimi.ai/coding/v1/models",
    console: "https://www.kimi.ai/code/console",
    label: "Overseas",
  },
} as const;

type KimiCodeRegion = keyof typeof KIMI_CODE_REGIONS;

const KIMI_API_AI_BALANCE_URL = "https://api.moonshot.ai/v1/users/me/balance";
const KIMI_API_CN_BALANCE_URL = "https://api.moonshot.cn/v1/users/me/balance";
const DEFAULT_TIMEOUT_MS = 8000;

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

/** The official Kimi Code region a base URL names, or undefined for any other host (a private proxy). */
function officialKimiCodeRegion(baseUrl?: string): KimiCodeRegion | undefined {
  if (!baseUrl?.trim()) {
    return "china";
  }
  try {
    const url = new URL(baseUrl);
    const path = url.pathname.replace(/\/+$/, "");
    if (path !== "/coding" && path !== "/coding/v1") {
      return undefined;
    }
    const origin = url.origin.toLowerCase();
    return (Object.keys(KIMI_CODE_REGIONS) as KimiCodeRegion[]).find(
      (region) => KIMI_CODE_REGIONS[region].origin === origin,
    );
  } catch {
    return undefined;
  }
}

/**
 * Verify a Kimi Code membership key before `providers.connect` links it.
 * Only official endpoints are probed so private proxy keys are never disclosed.
 */
export async function validateKimiCodeCredential(params: {
  apiKey: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}): Promise<void> {
  const fetchFn = params.fetchFn ?? fetch;
  const timeoutMs = params.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const kimiRegion = officialKimiCodeRegion(params.baseUrl);
  if (!kimiRegion) {
    return;
  }

  const primary = await probeCredential({
    url: KIMI_CODE_REGIONS[kimiRegion].modelsUrl,
    apiKey: params.apiKey,
    timeoutMs,
    fetchFn,
  });
  if (primary.outcome === "accepted") {
    return;
  }
  if (primary.outcome === "unavailable") {
    throw new ProviderCredentialValidationUnavailableError(`Could not verify the Kimi Code key: ${primary.message}`);
  }

  const other: KimiCodeRegion = kimiRegion === "china" ? "overseas" : "china";
  const elsewhere = await probeCredential({
    url: KIMI_CODE_REGIONS[other].modelsUrl,
    apiKey: params.apiKey,
    timeoutMs,
    fetchFn,
  });
  if (elsewhere.outcome === "accepted") {
    throw new ProviderCredentialValidationError(
      `This Kimi Code key belongs to the ${KIMI_CODE_REGIONS[other].label} service. Choose ${KIMI_CODE_REGIONS[other].label} as the region, or create a key at ${KIMI_CODE_REGIONS[kimiRegion].console}.`,
    );
  }

  for (const url of [KIMI_API_AI_BALANCE_URL, KIMI_API_CN_BALANCE_URL]) {
    const opposite = await probeCredential({
      url,
      apiKey: params.apiKey,
      timeoutMs,
      fetchFn,
    });
    if (opposite.outcome === "accepted") {
      throw new ProviderCredentialValidationError(
        "This is a Kimi API pay-as-you-go key, not a Kimi Code subscription key. Add it under Kimi API instead.",
      );
    }
  }

  const consoleUrl = KIMI_CODE_REGIONS[kimiRegion].console;
  throw new ProviderCredentialValidationError(
    `Kimi Code did not accept this key (HTTP ${primary.status}). Create a Kimi Code key at ${consoleUrl}. Kimi API keys are separate.`,
  );
}

export const __kimiCodeValidationTesting = {
  KIMI_CODE_MODELS_URL: KIMI_CODE_REGIONS.china.modelsUrl,
  KIMI_CODE_OVERSEAS_MODELS_URL: KIMI_CODE_REGIONS.overseas.modelsUrl,
  KIMI_API_AI_BALANCE_URL,
  KIMI_API_CN_BALANCE_URL,
};
