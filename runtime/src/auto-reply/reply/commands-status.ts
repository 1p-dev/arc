import { resolveAgentDir, resolveDefaultAgentId, resolveSessionAgentId } from "../../agents/agent-scope.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles.js";
import { resolveFastModeState } from "../../agents/fast-mode.js";
import { resolveModelAuthLabel, resolveModelAuthProfileId } from "../../agents/model-auth-label.js";
import { normalizeProviderId } from "../../agents/provider-id.js";
import { payingPoolIdOf } from "../../agents/routing/session-pool-rule.js";
import { sessionSandboxedOrUnknown } from "../../agents/sandbox/runtime-status.js";
import { listSubagentRunsForRequester } from "../../agents/subagent-registry.js";
import { resolveInternalSessionKey, resolveMainSessionAlias } from "../../agents/tools/sessions-helpers.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { toAgentModelListLike } from "../../config/model-input.js";
import type { SessionEntry, SessionScope } from "../../config/sessions.js";
import { logVerbose } from "../../globals.js";
import { isMeteredVirtualAccountCredential } from "../../infra/provider-usage.auth.js";
import {
  formatUsageWindowSummary,
  loadProviderUsageSummary,
  resolveUsageProviderId,
} from "../../infra/provider-usage.js";
import type { MediaUnderstandingDecision } from "../../media-understanding/types.js";
import { resolvePoolOfSessionRow } from "../../sessions/model-pool-refusal.js";
import { accountHiddenLine, shouldHideAccount } from "../account-visibility.js";
import { normalizeGroupActivation } from "../group-activation.js";
import { buildHarnessStatusCard } from "../harness-status.js";
import { resolveSelectedAndActiveModel } from "../model-runtime.js";
import { buildStatusMessage } from "../status.js";
import type { ElevatedLevel, ReasoningLevel, ThinkLevel, VerboseLevel } from "../thinking.js";
import type { ReplyPayload } from "../types.js";
import { canUseBasicChannelCommand } from "./command-gates.js";
import type { CommandContext } from "./commands-types.js";
import { getFollowupQueueDepth, resolveQueueSettings } from "./queue.js";
import { resolveSubagentLabel } from "./subagents-utils.js";

// Some usage endpoints only work with CLI/session OAuth tokens, not API keys.
// Skip those probes when the active auth mode cannot satisfy the endpoint.
const USAGE_OAUTH_ONLY_PROVIDERS = new Set(["anthropic", "github-copilot", "openai-codex"]);

function shouldLoadUsageSummary(params: { provider?: string; selectedModelAuth?: string }): boolean {
  if (!params.provider) {
    return false;
  }
  if (!USAGE_OAUTH_ONLY_PROVIDERS.has(params.provider)) {
    return true;
  }
  const auth = params.selectedModelAuth?.trim().toLowerCase();
  return Boolean(auth?.startsWith("oauth") || auth?.startsWith("token"));
}

export async function buildStatusReply(params: {
  cfg: PlayerOneConfig;
  command: CommandContext;
  sessionEntry?: SessionEntry;
  sessionKey: string;
  parentSessionKey?: string;
  sessionScope?: SessionScope;
  storePath?: string;
  provider: string;
  model: string;
  contextTokens: number;
  resolvedThinkLevel?: ThinkLevel;
  resolvedFastMode?: boolean;
  resolvedVerboseLevel: VerboseLevel;
  resolvedReasoningLevel: ReasoningLevel;
  resolvedElevatedLevel?: ElevatedLevel;
  resolveDefaultThinkingLevel: () => Promise<ThinkLevel | undefined>;
  isGroup: boolean;
  defaultGroupActivation: () => "always" | "mention";
  mediaDecisions?: MediaUnderstandingDecision[];
}): Promise<ReplyPayload | undefined> {
  const {
    cfg,
    command,
    sessionEntry,
    sessionKey,
    parentSessionKey,
    sessionScope,
    storePath,
    provider,
    model,
    contextTokens,
    resolvedThinkLevel,
    resolvedFastMode,
    resolvedVerboseLevel,
    resolvedReasoningLevel,
    resolvedElevatedLevel,
    resolveDefaultThinkingLevel,
    isGroup,
    defaultGroupActivation,
  } = params;
  if (!canUseBasicChannelCommand(command)) {
    logVerbose(`Ignoring /status from unauthorized sender: ${command.senderId || "<unknown>"}`);
    return undefined;
  }
  const hideAccount = shouldHideAccount({
    forOwner: command.senderIsOwner,
    sandboxed: sessionSandboxedOrUnknown({ cfg, sessionKey, sessionId: sessionEntry?.sessionId }),
    sessionKey,
    isGroup,
    chatType: sessionEntry?.chatType,
  });
  const harnessStatus = await buildHarnessStatusCard({
    cfg,
    sessionKey,
    sessionEntry,
    hideAccount,
  });
  if (harnessStatus) {
    return { text: harnessStatus };
  }
  const statusAgentId = sessionKey ? resolveSessionAgentId({ sessionKey, config: cfg }) : resolveDefaultAgentId(cfg);
  const statusAgentDir = resolveAgentDir(cfg, statusAgentId);
  const modelRefs = resolveSelectedAndActiveModel({
    selectedProvider: provider,
    selectedModel: model,
    sessionEntry,
  });
  const poolId = payingPoolIdOf(resolvePoolOfSessionRow({ entry: sessionEntry, sessionKey, agentId: statusAgentId }));
  const chatAccount = { cfg, sessionEntry, agentDir: statusAgentDir, poolId };
  const selectedModelAuth = resolveModelAuthLabel({ ...chatAccount, provider, hideAccount });
  const activeModelAuth = modelRefs.activeDiffers
    ? resolveModelAuthLabel({ ...chatAccount, provider: modelRefs.active.provider, hideAccount })
    : selectedModelAuth;
  const statusProfileId = resolveModelAuthProfileId({ ...chatAccount, provider });
  const { currentUsageProvider, meteredViaAccount } = (() => {
    let builtIn: string | undefined;
    try {
      builtIn = resolveUsageProviderId(provider);
    } catch {
      builtIn = undefined;
    }
    let hasMeteredVia = false;
    try {
      const store = ensureAuthProfileStore(statusAgentDir, { allowKeychainPrompt: false });
      const targetProvider = normalizeProviderId(provider);
      const cred = statusProfileId ? store.profiles[statusProfileId] : undefined;
      hasMeteredVia =
        isMeteredVirtualAccountCredential(cred, { config: cfg }) &&
        normalizeProviderId(cred.provider) === targetProvider;
    } catch {
      hasMeteredVia = false;
    }
    return {
      currentUsageProvider: builtIn ?? (hasMeteredVia ? normalizeProviderId(provider) : undefined),
      meteredViaAccount: hasMeteredVia,
    };
  })();
  let usageLine: string | null = null;
  if (
    !hideAccount &&
    currentUsageProvider &&
    (meteredViaAccount ||
      shouldLoadUsageSummary({
        provider: currentUsageProvider,
        selectedModelAuth,
      }))
  ) {
    try {
      const usageSummaryTimeoutMs = 3500;
      let usageTimeout: NodeJS.Timeout | undefined;
      const usageSummary = await Promise.race([
        loadProviderUsageSummary({
          timeoutMs: usageSummaryTimeoutMs,
          providers: [currentUsageProvider],
          agentDir: statusAgentDir,
        }),
        new Promise<never>((_, reject) => {
          usageTimeout = setTimeout(() => reject(new Error("usage summary timeout")), usageSummaryTimeoutMs);
        }),
      ]).finally(() => {
        if (usageTimeout) {
          clearTimeout(usageTimeout);
        }
      });
      // The usage of the account named above, or a reading that names no account; never another account's.
      const usageEntry =
        usageSummary.providers.find((entry) => entry.profileId && entry.profileId === statusProfileId) ??
        usageSummary.providers.find((entry) => !entry.profileId);
      if (usageEntry && !usageEntry.error && usageEntry.windows.length > 0) {
        const summaryLine = formatUsageWindowSummary(usageEntry, {
          now: Date.now(),
          maxWindows: 2,
          includeResets: true,
        });
        if (summaryLine) {
          usageLine = `📊 Usage: ${summaryLine}`;
        }
      }
    } catch {
      usageLine = null;
    }
  }
  const queueSettings = resolveQueueSettings({
    cfg,
    channel: command.channel,
    sessionEntry,
  });
  const queueKey = sessionKey ?? sessionEntry?.sessionId;
  const queueDepth = queueKey ? getFollowupQueueDepth(queueKey) : 0;
  const queueOverrides = Boolean(sessionEntry?.queueDebounceMs ?? sessionEntry?.queueCap ?? sessionEntry?.queueDrop);

  let subagentsLine: string | undefined;
  if (sessionKey) {
    const { mainKey, alias } = resolveMainSessionAlias(cfg);
    const requesterKey = resolveInternalSessionKey({ key: sessionKey, alias, mainKey });
    const runs = listSubagentRunsForRequester(requesterKey);
    const verboseEnabled = resolvedVerboseLevel && resolvedVerboseLevel !== "off";
    if (runs.length > 0) {
      const active = runs.filter((entry) => !entry.endedAt);
      const done = runs.length - active.length;
      if (verboseEnabled) {
        const labels = active
          .map((entry) => resolveSubagentLabel(entry, ""))
          .filter(Boolean)
          .slice(0, 3);
        const labelText = labels.length ? ` (${labels.join(", ")})` : "";
        subagentsLine = `🤖 Subagents: ${active.length} active${labelText} · ${done} done`;
      } else if (active.length > 0) {
        subagentsLine = `🤖 Subagents: ${active.length} active`;
      }
    }
  }
  const groupActivation = isGroup
    ? (normalizeGroupActivation(sessionEntry?.groupActivation) ?? defaultGroupActivation())
    : undefined;
  const agentDefaults = cfg.agents?.defaults ?? {};
  const effectiveFastMode =
    resolvedFastMode ??
    resolveFastModeState({
      cfg,
      provider,
      model,
      agentId: statusAgentId,
      sessionEntry,
    }).enabled;
  const statusText = buildStatusMessage({
    config: cfg,
    agent: {
      ...agentDefaults,
      model: {
        ...toAgentModelListLike(agentDefaults.model),
        primary: `${provider}/${model}`,
      },
      contextTokens,
      thinkingDefault: agentDefaults.thinkingDefault,
      verboseDefault: agentDefaults.verboseDefault,
      elevatedDefault: agentDefaults.elevatedDefault,
    },
    agentId: statusAgentId,
    explicitConfiguredContextTokens:
      typeof agentDefaults.contextTokens === "number" && agentDefaults.contextTokens > 0
        ? agentDefaults.contextTokens
        : undefined,
    sessionEntry,
    sessionKey,
    parentSessionKey,
    sessionScope,
    sessionStorePath: storePath,
    groupActivation,
    resolvedThink: resolvedThinkLevel ?? (await resolveDefaultThinkingLevel()),
    resolvedFast: effectiveFastMode,
    resolvedVerbose: resolvedVerboseLevel,
    resolvedReasoning: resolvedReasoningLevel,
    resolvedElevated: resolvedElevatedLevel,
    modelAuth: selectedModelAuth,
    activeModelAuth,
    hideAccount,
    usageLine: usageLine ?? accountHiddenLine(hideAccount, selectedModelAuth, activeModelAuth),
    queue: {
      mode: queueSettings.mode,
      depth: queueDepth,
      debounceMs: queueSettings.debounceMs,
      cap: queueSettings.cap,
      dropPolicy: queueSettings.dropPolicy,
      showDetails: queueOverrides,
    },
    subagentsLine,
    mediaDecisions: params.mediaDecisions,
    includeTranscriptUsage: false,
  });

  return { text: statusText };
}
