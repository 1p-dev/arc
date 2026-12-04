import {
  buildUsageHttpErrorSnapshot,
  parseCodexUsagePayload,
  PROVIDER_LABELS,
  withTimeout,
  type ProviderUsageSnapshot,
} from "player-one/plugin-sdk/provider-usage";

export async function fetchCodexUsage(
  token: string,
  accountId: string | undefined,
  timeoutMs: number,
  fetchFn: typeof fetch,
): Promise<ProviderUsageSnapshot> {
  // The deadline covers reading the reply, not only its headers.
  return await withTimeout((signal) => readCodexUsage(token, accountId, fetchFn, signal), {
    timeoutMs,
    label: "Codex usage",
  });
}

async function readCodexUsage(
  token: string,
  accountId: string | undefined,
  fetchFn: typeof fetch,
  signal: AbortSignal,
): Promise<ProviderUsageSnapshot> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    "User-Agent": "CodexBar",
    Accept: "application/json",
  };
  if (accountId) {
    headers["ChatGPT-Account-Id"] = accountId;
  }

  const res = await fetchFn("https://chatgpt.com/backend-api/wham/usage", { method: "GET", headers, signal });

  if (!res.ok) {
    return buildUsageHttpErrorSnapshot({
      provider: "openai-codex",
      status: res.status,
      tokenExpiredStatuses: [401, 403],
      response: res,
    });
  }

  const data = (await res.json()) as unknown;
  const { windows, plan, extraUsage, limitsReached } = parseCodexUsagePayload(data, Date.now());

  return {
    provider: "openai-codex",
    displayName: PROVIDER_LABELS["openai-codex"],
    windows,
    plan,
    ...(extraUsage ? { extraUsage } : {}),
    ...(limitsReached && limitsReached.length > 0 ? { limitsReached } : {}),
  };
}
