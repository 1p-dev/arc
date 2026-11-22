import { COPILOT_ACCOUNT_URL, copilotAccountReadHeaders } from "player-one/plugin-sdk/provider-github-copilot";
import {
  buildUsageHttpErrorSnapshot,
  clampPercent,
  PROVIDER_LABELS,
  type ProviderUsageSnapshot,
  type UsageWindow,
} from "player-one/plugin-sdk/provider-usage";
import { withTimeout } from "player-one/plugin-sdk/text-runtime";

type CopilotUsageResponse = {
  quota_snapshots?: {
    premium_interactions?: { percent_remaining?: number | null };
    chat?: { percent_remaining?: number | null };
  };
  copilot_plan?: string;
};

export async function fetchCopilotUsage(
  token: string,
  timeoutMs: number,
  fetchFn: typeof fetch,
): Promise<ProviderUsageSnapshot> {
  // The deadline covers reading the reply, not only its headers.
  return await withTimeout((signal) => readCopilotUsage(token, fetchFn, signal), {
    timeoutMs,
    label: "GitHub Copilot usage",
  });
}

async function readCopilotUsage(
  token: string,
  fetchFn: typeof fetch,
  signal: AbortSignal,
): Promise<ProviderUsageSnapshot> {
  // GitHub's account read, as Arc makes it everywhere: Arc's own identity to Copilot, never an editor's.
  const res = await fetchFn(COPILOT_ACCOUNT_URL, {
    headers: copilotAccountReadHeaders(token),
    redirect: "error",
    signal,
  });

  if (!res.ok) {
    return buildUsageHttpErrorSnapshot({
      provider: "github-copilot",
      status: res.status,
    });
  }

  const data = (await res.json()) as CopilotUsageResponse;
  const windows: UsageWindow[] = [];

  if (data.quota_snapshots?.premium_interactions) {
    const remaining = data.quota_snapshots.premium_interactions.percent_remaining;
    windows.push({
      label: "Premium",
      usedPercent: clampPercent(100 - (remaining ?? 0)),
    });
  }

  if (data.quota_snapshots?.chat) {
    const remaining = data.quota_snapshots.chat.percent_remaining;
    windows.push({
      label: "Chat",
      usedPercent: clampPercent(100 - (remaining ?? 0)),
    });
  }

  return {
    provider: "github-copilot",
    displayName: PROVIDER_LABELS["github-copilot"],
    windows,
    plan: data.copilot_plan,
  };
}
