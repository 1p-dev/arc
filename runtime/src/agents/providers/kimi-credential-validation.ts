import { resolveMoonshotBalanceEndpoint } from "../../infra/provider-usage.fetch.moonshot.js";

const KIMI_CODE_MODELS_URL = "https://api.kimi.com/coding/v1/models";
const KIMI_API_AI_BALANCE_URL = "https://api.moonshot.ai/v1/users/me/balance";
const KIMI_API_CN_BALANCE_URL = "https://api.moonshot.cn/v1/users/me/balance";
const DEFAULT_TIMEOUT_MS = 8000;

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

function isOfficialKimiCodeBaseUrl(baseUrl?: string): boolean {
  if (!baseUrl?.trim()) {
    return true;
  }
  try {
    const url = new URL(baseUrl);
    const path = url.pathname.replace(/\/+$/, "");
    return (
      url.origin.toLowerCase() === "https://api.kimi.com" &&
      (path === "/coding" || path === "/coding/v1")
    );
  } catch {
    return false;
  }
}

function invalidCredentialMessage(provider: KimiCredentialSurface, status: number): string {
  if (provider === "kimi") {
    return `Kimi Code did not accept this key (HTTP ${status}). Create a Kimi Code key at https://www.kimi.com/code/console. Kimi API keys are separate.`;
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
  const moonshotEndpoint =
    params.provider === "moonshot" ? resolveMoonshotBalanceEndpoint(params.baseUrl) : undefined;
  const primaryUrl =
    params.provider === "kimi"
      ? isOfficialKimiCodeBaseUrl(params.baseUrl)
        ? KIMI_CODE_MODELS_URL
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

  const oppositeUrls =
    params.provider === "kimi"
      ? [KIMI_API_AI_BALANCE_URL, KIMI_API_CN_BALANCE_URL]
      : [KIMI_CODE_MODELS_URL];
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
  throw new KimiCredentialValidationError(
    invalidCredentialMessage(params.provider, primary.status),
  );
}

export const __testing = {
  KIMI_CODE_MODELS_URL,
  KIMI_API_AI_BALANCE_URL,
  KIMI_API_CN_BALANCE_URL,
};
