import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeProviderId } from "../agents/model-selection.js";
import { providerConsumerLabel } from "../canon/provider-account-subject.js";
import { resolveRequiredHomeDir } from "./home-dir.js";
import type { UsageProviderId } from "./provider-usage.types.js";

export const DEFAULT_TIMEOUT_MS = 5000;

export const usageProviders: UsageProviderId[] = [
  "anthropic",
  "github-copilot",
  "google-gemini-cli",
  "kimi",
  "minimax",
  "moonshot",
  "openai-codex",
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
 * label for every provider, including the ones with no usage reader (xAI has
 * none, which is how a dead xAI sign-in reached the operator's dashboard as
 * "default" on 2026-09-15). This view exists only because the usage surfaces
 * index by `UsageProviderId`.
 */
export const PROVIDER_LABELS: Record<UsageProviderId, string> = Object.fromEntries(
  usageProviders.map((provider) => [provider, providerConsumerLabel(provider)]),
) as Record<UsageProviderId, string>;

export function resolveUsageProviderId(provider?: string | null): UsageProviderId | undefined {
  if (!provider) {
    return undefined;
  }
  const normalized = normalizeProviderId(provider);
  return usageProviders.includes(normalized as UsageProviderId) ? (normalized as UsageProviderId) : undefined;
}

export const ignoredErrors = new Set(["No credentials", "No token", "No API key", "Not logged in", "No auth"]);

export const clampPercent = (value: number) => Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0));

export const withTimeout = async <T>(work: Promise<T>, ms: number, fallback: T): Promise<T> => {
  let timeout: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<T>((resolve) => {
        timeout = setTimeout(() => resolve(fallback), ms);
      }),
    ]);
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
};

export function resolveLegacyPiAgentAccessToken(env: NodeJS.ProcessEnv, providerIds: string[]): string | undefined {
  try {
    const authPath = path.join(resolveRequiredHomeDir(env, os.homedir), ".pi", "agent", "auth.json");
    if (!fs.existsSync(authPath)) {
      return undefined;
    }
    const parsed = JSON.parse(fs.readFileSync(authPath, "utf8")) as Record<string, { access?: string }>;
    for (const providerId of providerIds) {
      const token = parsed[providerId]?.access;
      if (typeof token === "string" && token.trim()) {
        return token;
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}
