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
const KIMI_CODE_MODELS_URL = KIMI_CODE_REGIONS.china.modelsUrl;
const MOONSHOT_AI_ORIGIN = "https://api.moonshot.ai";
const MOONSHOT_CN_ORIGIN = "https://api.moonshot.cn";
const KIMI_API_AI_BALANCE_URL = `${MOONSHOT_AI_ORIGIN}/v1/users/me/balance`;
const KIMI_API_CN_BALANCE_URL = `${MOONSHOT_CN_ORIGIN}/v1/users/me/balance`;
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

type KimiCredentialSurface = "kimi" | "moonshot";

type CredentialProbe =
  | { outcome: "accepted" }
  | { outcome: "rejected"; status: number }
  | { outcome: "unavailable"; message: string };

export class KimiCredentialValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KimiCredentialValidationError";
  }
}

export class KimiCredentialValidationUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KimiCredentialValidationUnavailableError";
  }
}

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

function invalidCredentialMessage(provider: KimiCredentialSurface, status: number, region?: KimiCodeRegion): string {
  if (provider === "kimi") {
    const consoleUrl = KIMI_CODE_REGIONS[region ?? "china"].console;
    return `Kimi Code did not accept this key (HTTP ${status}). Create a Kimi Code key at ${consoleUrl}. Kimi API keys are separate.`;
  }
  return `Kimi API did not accept this key (HTTP ${status}). Create a pay-as-you-go key at https://platform.kimi.ai/console/api-keys. Kimi Code keys are separate.`;
}

/**
 * Verify the two non-interchangeable Kimi credential surfaces before a
 * providers.connect write can light up the wrong catalogue. Only official
 * endpoints are probed: custom proxy credentials are never disclosed to Kimi.
 * Authentication rejections may be checked against the opposite product to
 * make the common card mix-up explicit; transient responses fail as unavailable.
 */
export async function validateKimiProviderCredential(params: {
  provider: KimiCredentialSurface;
  apiKey: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}): Promise<void> {
  const fetchFn = params.fetchFn ?? fetch;
  const timeoutMs = params.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const moonshotEndpoint = params.provider === "moonshot" ? resolveMoonshotBalanceEndpoint(params.baseUrl) : undefined;
  const kimiRegion = params.provider === "kimi" ? officialKimiCodeRegion(params.baseUrl) : undefined;
  const primaryUrl =
    params.provider === "kimi"
      ? kimiRegion
        ? KIMI_CODE_REGIONS[kimiRegion].modelsUrl
        : undefined
      : moonshotEndpoint?.url;

  // A canonical provider id may deliberately target a private proxy. Its key
  // belongs only at that configured origin, so leave validation to that surface.
  if (!primaryUrl) {
    return;
  }

  const primary = await probeCredential({
    url: primaryUrl,
    apiKey: params.apiKey,
    timeoutMs,
    fetchFn,
  });
  if (primary.outcome === "accepted") {
    return;
  }
  if (primary.outcome === "unavailable") {
    throw new KimiCredentialValidationUnavailableError(
      `Could not verify the ${params.provider === "kimi" ? "Kimi Code" : "Kimi API"} key: ${primary.message}`,
    );
  }

  // A Kimi Code key made in the other region's console: the key is right, the
  // region choice is not, so say which region it belongs to.
  if (kimiRegion) {
    const other: KimiCodeRegion = kimiRegion === "china" ? "overseas" : "china";
    const elsewhere = await probeCredential({
      url: KIMI_CODE_REGIONS[other].modelsUrl,
      apiKey: params.apiKey,
      timeoutMs,
      fetchFn,
    });
    if (elsewhere.outcome === "accepted") {
      throw new KimiCredentialValidationError(
        `This Kimi Code key belongs to the ${KIMI_CODE_REGIONS[other].label} service. Choose ${KIMI_CODE_REGIONS[other].label} as the region, or create a key at ${KIMI_CODE_REGIONS[kimiRegion].console}.`,
      );
    }
  }

  const oppositeUrls =
    params.provider === "kimi"
      ? [KIMI_API_AI_BALANCE_URL, KIMI_API_CN_BALANCE_URL]
      : [KIMI_CODE_REGIONS.china.modelsUrl, KIMI_CODE_REGIONS.overseas.modelsUrl];
  for (const url of oppositeUrls) {
    const opposite = await probeCredential({
      url,
      apiKey: params.apiKey,
      timeoutMs,
      fetchFn,
    });
    if (opposite.outcome === "accepted") {
      throw new KimiCredentialValidationError(
        params.provider === "kimi"
          ? "This is a Kimi API pay-as-you-go key, not a Kimi Code subscription key. Add it under Kimi API instead."
          : "This is a Kimi Code subscription key, not a Kimi API pay-as-you-go key. Add it under Kimi Code instead.",
      );
    }
  }
  throw new KimiCredentialValidationError(invalidCredentialMessage(params.provider, primary.status, kimiRegion));
}

export const __testing = {
  KIMI_CODE_MODELS_URL,
  KIMI_CODE_OVERSEAS_MODELS_URL: KIMI_CODE_REGIONS.overseas.modelsUrl,
  KIMI_API_AI_BALANCE_URL,
  KIMI_API_CN_BALANCE_URL,
};
