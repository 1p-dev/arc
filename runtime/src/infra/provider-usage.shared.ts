import { normalizeProviderId } from "../agents/provider-id.js";
import { providerConsumerLabel } from "../canon/provider-account-subject.js";
import type { UsageProviderId, UsageWindow } from "./provider-usage.types.js";

export const DEFAULT_TIMEOUT_MS = 5000;

export const usageProviders: UsageProviderId[] = [
  "anthropic",
  "cliproxy",
  "github-copilot",
  "google-gemini-cli",
  "kimi",
  "minimax",
  "moonshot",
  "openai-codex",
  "player-one-provider",
  "xai",
  "xiaomi",
  "zai",
];

/**
 * What each provider is CALLED on a surface a consumer reads: the usage panels,
 * the provider cards, and the account notices in the transcript and on the
 * dashboard.
 *
 * `openai-codex` is the ChatGPT subscription and is never "Codex" here
 * (operator ruling, 2026-09-14, #732): a card that names Codex reads as an unrelated
 * product failing. The provider ID, the routing refs and the log lines keep the
 * `openai-codex` spelling -- this table is the human-facing half.
 *
 * DERIVED, not declared: `canon/provider-account-subject.ts` owns the consumer
 * label for every provider, including the ones with no usage reader (xAI had
 * none until 2026-11-15, which is how a dead xAI sign-in reached the
 * operator's dashboard as "default" on 2026-09-15). This view exists only
 * because the usage surfaces index by `UsageProviderId`.
 */
export const PROVIDER_LABELS: Record<UsageProviderId, string> = Object.fromEntries(
  usageProviders.map((provider) => [provider, providerConsumerLabel(provider)]),
) as Record<UsageProviderId, string>;

export type UsageProviderResolverParams = {
  config?: unknown;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
};

/**
 * Dynamic manifest-backed usage-provider resolver wired by `plugins/providers.ts`
 * so this module stays leaf-only (zero plugin-graph-budget impact on
 * `plugin-sdk/provider-usage`). Returning `undefined` signals no discovered
 * plugin registry and falls back to the built-in `usageProviders` seed list.
 */
export type UsageProviderResolver = (params?: UsageProviderResolverParams) => readonly string[] | undefined;

export type UsageProviderLabelResolver = (provider: string, params?: UsageProviderResolverParams) => string | undefined;

const BUILTIN_USAGE_PROVIDER_SET: ReadonlySet<string> = new Set(usageProviders);

export type UsageProviderMembershipResolver = (
  normalizedProvider: string,
  params?: UsageProviderResolverParams,
) => boolean | undefined;

let usageProviderResolver: UsageProviderResolver | undefined;
let usageProviderLabelResolver: UsageProviderLabelResolver | undefined;
let usageProviderMembershipResolver: UsageProviderMembershipResolver | undefined;

export function setUsageProviderResolver(
  resolver: UsageProviderResolver | undefined,
  labelResolver?: UsageProviderLabelResolver,
  membershipResolver?: UsageProviderMembershipResolver,
): void {
  usageProviderResolver = resolver;
  usageProviderLabelResolver = labelResolver;
  usageProviderMembershipResolver = membershipResolver;
}

export function listUsageProviders(params?: UsageProviderResolverParams): UsageProviderId[] {
  const dynamic = usageProviderResolver?.(params);
  if (dynamic !== undefined) {
    return [...dynamic];
  }
  return [...usageProviders];
}

export function resolveUsageProviderLabel(provider: string, params?: UsageProviderResolverParams): string {
  const normalized = normalizeProviderId(provider);
  const key = normalized || provider;
  if (Object.hasOwn(PROVIDER_LABELS, key)) {
    return PROVIDER_LABELS[key];
  }
  const fromManifest = usageProviderLabelResolver?.(key, params)?.trim();
  if (fromManifest) {
    return fromManifest;
  }
  return providerConsumerLabel(key);
}

export function resolveUsageProviderId(
  provider?: string | null,
  params?: UsageProviderResolverParams,
): UsageProviderId | undefined {
  if (!provider) {
    return undefined;
  }
  const normalized = normalizeProviderId(provider);
  if (!normalized) {
    return undefined;
  }
  if (usageProviderMembershipResolver) {
    const member = usageProviderMembershipResolver(normalized, params);
    if (member !== undefined) {
      return member ? normalized : undefined;
    }
  }
  const dynamic = usageProviderResolver?.(params);
  if (dynamic !== undefined) {
    return dynamic.includes(normalized) ? normalized : undefined;
  }
  return BUILTIN_USAGE_PROVIDER_SET.has(normalized) ? normalized : undefined;
}

export const ignoredErrors = new Set(["No credentials", "No token", "No API key", "Not logged in", "No auth"]);

export const clampPercent = (value: number) => Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0));

/** Maximum age before an account's stored plan label is refreshed on the usage cadence (daily backstop). */
export const PLAN_REFRESH_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const WINDOW_RESET_SHIFT_THRESHOLD_MS = 5 * 60 * 1000;

export type UsagePlanRefreshObservation = {
  windows?: readonly UsageWindow[];
  plan?: string;
  extraUsage?: { enabled: boolean };
};

/**
 * Whether a fresh usage reading signals a window reset or tier/billing change compared with the
 * previous successful observation — e.g. a 5h/weekly window dropping to 0% after an upgrade, a
 * window reset timestamp rolling over or clearing, a sharp mid-window capacity jump, an extra-usage
 * toggle, or a changed plan string.
 */
export function didUsageShowResetOrTierChange(
  previous: UsagePlanRefreshObservation | undefined,
  next: UsagePlanRefreshObservation,
): boolean {
  if (!previous) {
    return false;
  }
  const prevPlan = typeof previous.plan === "string" ? previous.plan.trim().toLowerCase() : "";
  const nextPlan = typeof next.plan === "string" ? next.plan.trim().toLowerCase() : "";
  if (prevPlan && nextPlan && prevPlan !== nextPlan) {
    return true;
  }
  if (
    previous.extraUsage !== undefined &&
    next.extraUsage !== undefined &&
    previous.extraUsage.enabled !== next.extraUsage.enabled
  ) {
    return true;
  }
  const prevWindows = previous.windows ?? [];
  const nextWindows = next.windows ?? [];
  if (prevWindows.length === 0 || nextWindows.length === 0) {
    return false;
  }
  const prevByLabel = new Map<string, UsageWindow>();
  for (const window of prevWindows) {
    const key = window.label.trim().toLowerCase();
    if (key && !prevByLabel.has(key)) {
      prevByLabel.set(key, window);
    }
  }
  for (const nextWin of nextWindows) {
    const key = nextWin.label.trim().toLowerCase();
    const prevWin = prevByLabel.get(key);
    if (!prevWin) {
      continue;
    }
    // 1. Explicit reset to 0% from non-zero usage (fresh window or upgrade reset).
    if (prevWin.usedPercent > 0 && nextWin.usedPercent === 0) {
      return true;
    }
    // 2. Reset timestamp shifted materially (window rolled over) or cleared on a fresh window.
    if (prevWin.resetAt !== undefined && nextWin.resetAt !== undefined) {
      if (Math.abs(nextWin.resetAt - prevWin.resetAt) >= WINDOW_RESET_SHIFT_THRESHOLD_MS) {
        return true;
      }
    } else if (
      prevWin.resetAt !== undefined &&
      nextWin.resetAt === undefined &&
      nextWin.usedPercent <= prevWin.usedPercent
    ) {
      return true;
    }
    // 3. Sharp mid-window utilization drop (e.g. 5x -> 20x capacity jump without clearing window).
    if (prevWin.usedPercent >= 20 && nextWin.usedPercent <= prevWin.usedPercent * 0.4) {
      return true;
    }
  }
  return false;
}
