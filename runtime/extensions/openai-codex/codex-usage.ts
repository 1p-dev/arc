import {
  addCodexResetDetails,
  buildUsageHttpErrorSnapshot,
  parseCodexUsagePayload,
  PROVIDER_LABELS,
  withTimeout,
  type ProviderLimitResets,
  type ProviderUsageSnapshot,
  type UsageWindow,
} from "player-one/plugin-sdk/provider-usage";

/** Cap on the list of resets, so a slow one never costs the usage reading it adds to. */
const RESET_DETAILS_TIMEOUT_MS = 2_000;
const MIN_RESET_DETAILS_BUDGET_MS = 50;

export async function fetchCodexUsage(
  token: string,
  accountId: string | undefined,
  timeoutMs: number,
  fetchFn: typeof fetch,
): Promise<ProviderUsageSnapshot> {
  // The deadline covers reading the reply, not only its headers.
  const deadlineAt = Date.now() + timeoutMs;
  return await withTimeout((signal) => readCodexUsage({ token, accountId, fetchFn, signal, deadlineAt }), {
    timeoutMs,
    label: "Codex usage",
  });
}

/** The account's resets one by one, read only when the usage answer counts some. Any failure keeps the count alone. */
async function readCodexLimitResets(
  counted: ProviderLimitResets,
  params: {
    headers: Record<string, string>;
    windows: readonly UsageWindow[];
    fetchFn: typeof fetch;
    signal: AbortSignal;
    deadlineAt: number;
  },
): Promise<ProviderLimitResets | undefined> {
  const budgetMs = Math.min(RESET_DETAILS_TIMEOUT_MS, Math.floor((params.deadlineAt - Date.now()) / 2));
  if (budgetMs < MIN_RESET_DETAILS_BUDGET_MS) {
    return counted;
  }
  try {
    const payload = await withTimeout(
      async (signal) => {
        const res = await params.fetchFn("https://chatgpt.com/backend-api/wham/rate-limit-reset-credits", {
          method: "GET",
          headers: params.headers,
          signal,
        });
        return res.ok ? ((await res.json()) as unknown) : undefined;
      },
      { timeoutMs: budgetMs, signal: params.signal, label: "Codex limit resets" },
    );
    return addCodexResetDetails(counted, payload, { windows: params.windows, now: Date.now() });
  } catch {
    return counted;
  }
}

async function readCodexUsage(params: {
  token: string;
  accountId: string | undefined;
  fetchFn: typeof fetch;
  signal: AbortSignal;
  deadlineAt: number;
}): Promise<ProviderUsageSnapshot> {
  const { token, accountId, fetchFn, signal, deadlineAt } = params;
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
  const { windows, plan, extraUsage, limitsReached, limitResets: counted } = parseCodexUsagePayload(data, Date.now());
  const limitResets = counted
    ? await readCodexLimitResets(counted, { headers, windows, fetchFn, signal, deadlineAt })
    : undefined;

  return {
    provider: "openai-codex",
    displayName: PROVIDER_LABELS["openai-codex"],
    windows,
    plan,
    ...(extraUsage ? { extraUsage } : {}),
    ...(limitsReached && limitsReached.length > 0 ? { limitsReached } : {}),
    ...(limitResets ? { limitResets } : {}),
  };
}
