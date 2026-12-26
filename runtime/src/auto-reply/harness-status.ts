/**
 * Short `/status` and `oc_session_status` card for coding-harness chats.
 *
 * Reads the harness model and effort from `harnessChatModels`, the recorded sign-in for that provider from
 * `harnessAccountsOf`, and usage strictly for that exact recorded account. Leaves out Arc-only fields
 * (context size, fast, reasoning, compactions) and omits any line whose value is unknown.
 */

import { resolveAgentDir, resolveDefaultAgentId, resolveSessionAgentId } from "../agents/agent-scope.js";
import { ensureAuthProfileStore, resolveAuthProfileDisplayLabel } from "../agents/auth-profiles.js";
import { isVirtualAccountCredential } from "../agents/auth-profiles/virtual-account-fields.js";
import { harnessChatModels, type HarnessChatModels } from "../agents/harness-chat-model/chat-models.js";
import { displayHarnessModelRef } from "../agents/harness-chat-model/model-ref.js";
import { normalizeProviderId, normalizeProviderIdForAuth } from "../agents/provider-id.js";
import { harnessDefinitionOf } from "../canon/harnesses/index.js";
import { PRODUCT_EMOJI, formatProductVersionLine } from "../canon/product-name.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import { formatTimeAgo } from "../infra/format-time/format-relative.ts";
import { resolveCommitHash } from "../infra/git-commit.js";
import { isMeteredVirtualAccountCredential } from "../infra/provider-usage.auth.js";
import {
  formatUsageWindowSummary,
  loadProviderUsageSummary,
  resolveUsageProviderId,
  type UsageSummary,
} from "../infra/provider-usage.js";
import { harnessAccountsOf } from "../sessions/session-account.js";
import { VERSION } from "../version.js";

const USAGE_OAUTH_ONLY_PROVIDERS = new Set(["anthropic", "github-copilot", "openai-codex"]);
const USAGE_TIMEOUT_MS = 3_500;

export type HarnessStatusDeps = {
  chatModels?: (params: {
    cfg: PlayerOneConfig;
    sessionKey: string;
    entry?: SessionEntry;
  }) => Promise<HarnessChatModels | undefined>;
  loadUsage?: (params: { timeoutMs: number; providers: string[]; agentDir: string }) => Promise<UsageSummary>;
};

function formatRecordedProfileSignIn(params: {
  cfg: PlayerOneConfig;
  agentDir: string;
  profileId: string;
}): { label: string; allowsOAuthUsage: boolean; meteredVia: boolean; provider: string } | undefined {
  try {
    const store = ensureAuthProfileStore(params.agentDir, { allowKeychainPrompt: false });
    const profile = store.profiles[params.profileId];
    if (!profile) {
      return undefined;
    }
    const display = resolveAuthProfileDisplayLabel({
      cfg: params.cfg,
      store,
      profileId: params.profileId,
    });
    const suffix = display ? ` (${display})` : "";
    const authMode = profile.type;
    const kind = isVirtualAccountCredential(profile)
      ? profile.accountKind === "subscription"
        ? "subscription"
        : profile.accountKind === "included"
          ? "included"
          : "api-key"
      : authMode === "oauth"
        ? "oauth"
        : authMode === "token"
          ? "token"
          : authMode === "machine"
            ? "sign-in on a computer"
            : "api-key";
    return {
      label: `${kind}${suffix}`,
      allowsOAuthUsage: authMode === "oauth" || authMode === "token",
      meteredVia: isMeteredVirtualAccountCredential(profile, { config: params.cfg }),
      provider: normalizeProviderId(profile.provider),
    };
  } catch {
    return undefined;
  }
}

function resolveHarnessEffort(chat: HarnessChatModels, modelRef: string | undefined): string | undefined {
  if (!chat.efforts) {
    return undefined;
  }
  const levels = (modelRef ? chat.efforts[modelRef] : undefined) ?? chat.effortLevels ?? [];
  if (levels.length === 0) {
    return undefined;
  }
  if (chat.effort && levels.includes(chat.effort)) {
    return chat.effort;
  }
  if (chat.agentDefaultEffort && levels.includes(chat.agentDefaultEffort)) {
    return chat.agentDefaultEffort;
  }
  const start = modelRef ? chat.defaultEfforts?.[modelRef] : undefined;
  return start && levels.includes(start) ? start : undefined;
}

export async function buildHarnessStatusCard(
  params: {
    cfg: PlayerOneConfig;
    sessionKey: string;
    sessionEntry?: SessionEntry;
    timeLine?: string;
    timeZone?: string;
    hideAccount?: boolean;
    now?: number;
  },
  deps: HarnessStatusDeps = {},
): Promise<string | undefined> {
  const { cfg, sessionKey, sessionEntry, timeLine, timeZone, hideAccount } = params;
  const chat = await (deps.chatModels ?? harnessChatModels)({
    cfg,
    sessionKey,
    ...(sessionEntry ? { entry: sessionEntry } : {}),
  });
  if (!chat) {
    return undefined;
  }

  const now = params.now ?? Date.now();
  const commit = resolveCommitHash({ moduleUrl: import.meta.url });
  const versionLine = `${PRODUCT_EMOJI} ${formatProductVersionLine(VERSION, commit)}`;

  const harnessName = harnessDefinitionOf(chat.harness)?.displayName ?? chat.harness;
  const modelRef = chat.running ?? chat.agentDefault;
  const shownModel = displayHarnessModelRef(modelRef);
  const modelLine = shownModel ? `🧠 Model: ${shownModel}` : undefined;
  const effort = resolveHarnessEffort(chat, modelRef);
  const effortLine = effort ? `⚙️ Effort: ${effort}` : undefined;

  let signInLine: string | undefined;
  let usageLine: string | undefined;
  const slash = modelRef?.indexOf("/") ?? -1;
  const modelProvider = slash > 0 && modelRef ? modelRef.slice(0, slash) : undefined;
  if (!hideAccount && modelProvider) {
    const accounts = harnessAccountsOf(sessionEntry);
    const normalizedProvider = normalizeProviderId(modelProvider);
    const authProvider = normalizeProviderIdForAuth(modelProvider);
    const rawProvider = modelProvider.trim().toLowerCase();
    const pin = accounts[rawProvider] ?? accounts[normalizedProvider] ?? accounts[authProvider];
    if (pin?.profileId) {
      const agentId = sessionKey ? resolveSessionAgentId({ sessionKey, config: cfg }) : resolveDefaultAgentId(cfg);
      const agentDir = resolveAgentDir(cfg, agentId);
      const recorded = formatRecordedProfileSignIn({ cfg, agentDir, profileId: pin.profileId });
      if (recorded) {
        signInLine = `🔑 Sign-in: ${recorded.label}`;
        let builtInUsageProvider: string | undefined;
        try {
          builtInUsageProvider = resolveUsageProviderId(modelProvider);
        } catch {
          builtInUsageProvider = undefined;
        }
        const usageProvider = builtInUsageProvider ?? (recorded.meteredVia ? recorded.provider : undefined);
        const canProbe =
          Boolean(usageProvider) &&
          (recorded.meteredVia || !USAGE_OAUTH_ONLY_PROVIDERS.has(usageProvider ?? "") || recorded.allowsOAuthUsage);
        if (usageProvider && canProbe) {
          let timer: NodeJS.Timeout | undefined;
          try {
            const summary = await Promise.race([
              (deps.loadUsage ?? loadProviderUsageSummary)({
                timeoutMs: USAGE_TIMEOUT_MS,
                providers: [usageProvider],
                agentDir,
              }),
              new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error("usage summary timeout")), USAGE_TIMEOUT_MS);
              }),
            ]);
            const exact = summary.providers.find((entry) => entry.profileId === pin.profileId);
            if (exact && !exact.error && (exact.windows.length > 0 || Boolean(exact.balance))) {
              const formatted = formatUsageWindowSummary(exact, {
                now,
                maxWindows: 2,
                includeResets: true,
                ...(timeZone ? { timeZone } : {}),
              });
              if (formatted && !formatted.startsWith("error:")) {
                usageLine = `📊 Usage: ${formatted}`;
              }
            }
          } catch {
            usageLine = undefined;
          } finally {
            if (timer) {
              clearTimeout(timer);
            }
          }
        }
      }
    }
  }

  const sessionLine = sessionKey
    ? `🧵 Session: ${sessionKey}${typeof sessionEntry?.updatedAt === "number" ? ` • updated ${formatTimeAgo(now - sessionEntry.updatedAt)}` : ""}`
    : undefined;

  return [
    versionLine,
    timeLine,
    `🤖 Harness: ${harnessName}`,
    modelLine,
    effortLine,
    signInLine,
    usageLine,
    sessionLine,
  ]
    .filter(Boolean)
    .join("\n");
}
