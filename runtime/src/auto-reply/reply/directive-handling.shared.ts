import { resolveProviderAccountRoutability } from "../../agents/auth-profiles/routability.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles/store.js";
import { fastModeOnAnswer } from "../../agents/fast-mode-cost.js";
import { modelKey } from "../../agents/model-key.js";
import { splitTrailingAuthProfile } from "../../agents/model-ref-profile.js";
import { readOperatorIgnoredModelKeys } from "../../agents/model-selection.js";
import { normalizeProviderIdForAuth } from "../../agents/provider-id.js";
import { isDelegatedManualOnly } from "../../agents/providers/discovered-model-metadata.js";
import { readChatRowJudge } from "../../agents/routing/chat-row-routability.js";
import { readRoutingTable } from "../../agents/routing/store.js";
import { splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import { isCuratedChatUnsupported, isCuratedManualOnly } from "../../catalog/curated-models.js";
import { formatCliCommand } from "../../cli/command-format.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveAgentModelFallbackValues, resolveAgentModelPrimaryValue } from "../../config/model-input.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { RoutingListRef } from "../../config/types.model-routing.js";
import { SYSTEM_MARK, prefixSystemMessage } from "../../infra/system-message.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import { ownerAllowFromConfigured } from "../owner-allow-from.js";
import { buildChannelOwnerRefusalText } from "./command-gates.js";
import type { ElevatedLevel, ReasoningLevel } from "./directives.js";

export const formatDirectiveAck = (text: string): string => {
  return prefixSystemMessage(text);
};

export const formatOptionsLine = (options: string) => `Options: ${options}.`;
export const withOptions = (line: string, options: string) => `${line}\n${formatOptionsLine(options)}`;

export const formatElevatedRuntimeHint = () => `${SYSTEM_MARK} Runtime is direct; sandboxing does not apply.`;

export const formatInternalExecPersistenceDeniedText = () =>
  "Exec defaults require operator.admin for internal gateway callers; skipped persistence.";

export function formatExecPersistenceDeniedText(surface?: string): string {
  if (isInternalMessageChannel(surface)) {
    return formatInternalExecPersistenceDeniedText();
  }
  return buildChannelOwnerRefusalText("/exec", surface);
}

export function canPersistInternalExecDirective(params: {
  surface?: string;
  gatewayClientScopes?: string[];
  senderIsOwner?: boolean;
}): boolean {
  if (!isInternalMessageChannel(params.surface)) {
    return params.senderIsOwner === true;
  }
  const scopes = params.gatewayClientScopes ?? [];
  return scopes.includes("operator.admin");
}

function collectRoutingListModels(ref: RoutingListRef | undefined): string[] {
  if (!ref || !("models" in ref) || !Array.isArray(ref.models)) {
    return [];
  }
  return ref.models;
}

function addModelKeyFromEntry(out: Set<string>, entry: unknown): void {
  if (typeof entry !== "string" || !entry.trim()) {
    return;
  }
  const parsed = splitTrailingThinkingLevel(entry.trim());
  if (parsed.invalidThinking !== undefined || parsed.invalidHarness !== undefined || !parsed.ref) {
    return;
  }
  const bare = splitTrailingAuthProfile(parsed.ref).model;
  const slash = bare.indexOf("/");
  if (slash <= 0 || slash === bare.length - 1) {
    return;
  }
  out.add(modelKey(bare.slice(0, slash).trim(), bare.slice(slash + 1).trim()));
}

function isModelNamedInOperatorRouting(cfg: PlayerOneConfig, candidateKey: string): boolean {
  const named = new Set<string>();
  addModelKeyFromEntry(named, resolveAgentModelPrimaryValue(cfg.agents?.defaults?.model));
  for (const fallback of resolveAgentModelFallbackValues(cfg.agents?.defaults?.model)) {
    addModelKeyFromEntry(named, fallback);
  }
  if (named.has(candidateKey)) {
    return true;
  }
  try {
    const table = readRoutingTable();
    for (const entry of collectRoutingListModels(table.default)) {
      addModelKeyFromEntry(named, entry);
    }
    for (const rule of table.rules ?? []) {
      if (rule.enabled === false) {
        continue;
      }
      for (const entry of collectRoutingListModels(rule.use)) {
        addModelKeyFromEntry(named, entry);
      }
    }
    for (const list of Object.values(table.lists ?? {})) {
      for (const entry of Array.isArray(list?.models) ? list.models : []) {
        addModelKeyFromEntry(named, entry);
      }
    }
  } catch {
    // Fail closed if routing table cannot be read.
  }
  return named.has(candidateKey);
}

function isConfiguredManualOnly(cfg: PlayerOneConfig, provider: string, model: string): boolean {
  const providerNorm = normalizeProviderIdForAuth(provider);
  const modelLower = model.trim().toLowerCase();
  const providers = cfg.models?.providers ?? {};
  for (const [providerKey, entry] of Object.entries(providers)) {
    if (normalizeProviderIdForAuth(providerKey) !== providerNorm) {
      continue;
    }
    const models = (entry as { models?: Array<{ id?: unknown; manualOnly?: unknown }> } | undefined)?.models;
    if (!Array.isArray(models)) {
      continue;
    }
    for (const row of models) {
      if (typeof row?.id === "string" && row.id.trim().toLowerCase() === modelLower && row.manualOnly === true) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Whether a channel sender may pick a model (or named account):
 * - On internal surfaces or for the named owner: allowed.
 * - When an owner is configured: owner-only on messaging channels.
 * - When no owner is configured: naming an account (@profile) is refused; picking
 *   a model already used automatically for chat (`readChatRowJudge(...).routable`,
 *   not ignored, and not manual-only unless named in the operator's own routing)
 *   is allowed, and any other model is refused.
 */
export function canChannelSenderPickModel(params: {
  cfg: PlayerOneConfig;
  surface?: string;
  senderIsOwner?: boolean;
  agentDir: string;
  provider: string;
  model: string;
  hasNamedAccount: boolean;
  defaultProvider?: string;
}): boolean {
  if (isInternalMessageChannel(params.surface) || params.senderIsOwner === true) {
    return true;
  }
  if (ownerAllowFromConfigured(params.cfg.commands?.ownerAllowFrom)) {
    return false;
  }
  if (params.hasNamedAccount) {
    return false;
  }
  const candidateKey = modelKey(params.provider, params.model);
  if (readOperatorIgnoredModelKeys().has(candidateKey)) {
    return false;
  }
  const store = ensureAuthProfileStore(params.agentDir, { allowKeychainPrompt: false });
  const verdicts = resolveProviderAccountRoutability({
    store,
    provider: params.provider,
    kind: "chat",
    modelId: params.model,
  });
  if (verdicts.size === 0) {
    // Allow keyless/local providers only when they are already the installation's
    // automatic default provider (unconnected paid providers fail closed).
    const isAutomaticDefaultProvider =
      typeof params.defaultProvider === "string" &&
      params.defaultProvider.trim().length > 0 &&
      normalizeProviderIdForAuth(params.provider) === normalizeProviderIdForAuth(params.defaultProvider);
    if (!isAutomaticDefaultProvider) {
      return false;
    }
  }
  const verdict = readChatRowJudge({ store })({ provider: params.provider, model: params.model });
  if (!verdict.routable) {
    return false;
  }
  const excludedFromAutomatic =
    isCuratedManualOnly(params.provider, params.model) ||
    isDelegatedManualOnly({ provider: params.provider, modelId: params.model, cfg: params.cfg }) ||
    isCuratedChatUnsupported(params.provider, params.model) ||
    isConfiguredManualOnly(params.cfg, params.provider, params.model);
  if (
    excludedFromAutomatic &&
    verdict.decidedBy !== "allowed" &&
    !isModelNamedInOperatorRouting(params.cfg, candidateKey)
  ) {
    return false;
  }
  return true;
}

/**
 * Whether a channel sender may turn fast mode on:
 * - On internal surfaces or for the named owner: allowed.
 * - When fast mode has a billing/quota effect on this provider/model: owner-only
 *   on messaging channels (whether or not an owner is named).
 * - When fast mode is a no-op (e.g. Claude plan or coding harness): allowed so
 *   the command returns its no-effect explanation without changing state.
 */
export function canChannelSenderEnableFastMode(params: {
  surface?: string;
  senderIsOwner?: boolean;
  provider: string;
  model: string;
  sessionEntry?: Pick<SessionEntry, "acp">;
}): boolean {
  if (isInternalMessageChannel(params.surface) || params.senderIsOwner === true) {
    return true;
  }
  return (
    fastModeOnAnswer({
      provider: params.provider,
      model: params.model,
      sessionEntry: params.sessionEntry,
    }).hasEffect === false
  );
}

// Canonical event texts live in sessions/settings-change.ts, shared with the
// sessions.patch / sessionOverrides paths so every writer announces changes to
// the agent identically. Re-exported here for the existing directive-path
// imports.
import { formatElevatedEvent, formatReasoningEvent } from "../../sessions/settings-change.js";
export { formatElevatedEvent, formatReasoningEvent };

export function enqueueModeSwitchEvents(params: {
  enqueueSystemEvent: (text: string, meta: { sessionKey: string; contextKey: string }) => void;
  sessionEntry: { elevatedLevel?: string | null; reasoningLevel?: string | null };
  sessionKey: string;
  elevatedChanged?: boolean;
  reasoningChanged?: boolean;
}): void {
  if (params.elevatedChanged) {
    const nextElevated = (params.sessionEntry.elevatedLevel ?? "off") as ElevatedLevel;
    params.enqueueSystemEvent(formatElevatedEvent(nextElevated), {
      sessionKey: params.sessionKey,
      contextKey: "mode:elevated",
    });
  }
  if (params.reasoningChanged) {
    const nextReasoning = (params.sessionEntry.reasoningLevel ?? "off") as ReasoningLevel;
    params.enqueueSystemEvent(formatReasoningEvent(nextReasoning), {
      sessionKey: params.sessionKey,
      contextKey: "mode:reasoning",
    });
  }
}

export function formatElevatedUnavailableText(params: {
  runtimeSandboxed: boolean;
  failures?: Array<{ gate: string; key: string }>;
  sessionKey?: string;
}): string {
  const lines: string[] = [];
  lines.push(`elevated is not available right now (runtime=${params.runtimeSandboxed ? "sandboxed" : "direct"}).`);
  const failures = params.failures ?? [];
  if (failures.length > 0) {
    lines.push(`Failing gates: ${failures.map((f) => `${f.gate} (${f.key})`).join(", ")}`);
  } else {
    lines.push(
      "Fix-it keys: tools.elevated.enabled, tools.elevated.allowFrom.<provider>, agents.list[].tools.elevated.*",
    );
  }
  if (params.sessionKey) {
    lines.push(`See: ${formatCliCommand(`1p sandbox explain --session ${params.sessionKey}`)}`);
  }
  return lines.join("\n");
}
