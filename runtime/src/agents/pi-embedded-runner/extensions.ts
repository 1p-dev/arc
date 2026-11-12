import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent/core/extensions/types";
import type { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import type { PlayerOneConfig } from "../../config/config.js";
import { compactionSummaryTokens, type EffectiveCompactionSettings } from "../compaction-settings.js";
import { resolveContextWindowInfo } from "../context-window-guard.js";
import { DEFAULT_CONTEXT_TOKENS } from "../defaults.js";
import { setCompactionSafeguardRuntime } from "../pi-extensions/compaction-safeguard-runtime.js";
import compactionSafeguardExtension from "../pi-extensions/compaction-safeguard.js";
import { ensurePiCompactionReserveTokens, isPlayerOneManagedCompactionMode } from "../pi-settings.js";

function resolveCompactionMode(cfg?: PlayerOneConfig): "default" | "safeguard" {
  return cfg?.agents?.defaults?.compaction?.mode === "safeguard" ? "safeguard" : "default";
}

export function buildEmbeddedExtensionFactories(params: {
  cfg: PlayerOneConfig | undefined;
  sessionManager: SessionManager;
  provider: string;
  modelId: string;
  model: Model<Api> | undefined;
  /** The listed cost, before any account-plan pricing; see CompactionSafeguardRuntimeValue. */
  listedCost?: Model<Api>["cost"];
  /** Compactor account rotation inputs; see CompactionSafeguardRuntimeValue. */
  agentDir?: string;
  workspaceDir?: string;
  authProfileId?: string;
  /** Compactor correlation identity; see CompactionSafeguardRuntimeValue. */
  sessionKey?: string;
  runId?: string;
  /** The session's compaction settings, from the one resolver (compaction-settings.ts). */
  compactionSettings: EffectiveCompactionSettings;
}): ExtensionFactory[] {
  const factories: ExtensionFactory[] = [];
  const compactionMode = resolveCompactionMode(params.cfg);
  if (isPlayerOneManagedCompactionMode(compactionMode)) {
    const compactionCfg = params.cfg?.agents?.defaults?.compaction;
    const qualityGuardCfg = compactionCfg?.qualityGuard;
    const contextWindowInfo = resolveContextWindowInfo({
      cfg: params.cfg,
      provider: params.provider,
      modelId: params.modelId,
      modelContextWindow: params.model?.contextWindow,
      defaultTokens: DEFAULT_CONTEXT_TOKENS,
    });
    setCompactionSafeguardRuntime(params.sessionManager, {
      safeguardEnabled: true,
      maxHistoryShare: compactionCfg?.maxHistoryShare,
      contextWindowTokens: contextWindowInfo.tokens,
      identifierPolicy: compactionCfg?.identifierPolicy,
      identifierInstructions: compactionCfg?.identifierInstructions,
      customInstructions: compactionCfg?.customInstructions,
      qualityGuardEnabled: qualityGuardCfg?.enabled ?? false,
      qualityGuardMaxRetries: qualityGuardCfg?.maxRetries,
      model: params.model,
      listedCost: params.listedCost ?? params.model?.cost,
      cfg: params.cfg,
      agentDir: params.agentDir,
      workspaceDir: params.workspaceDir,
      authProfileId: params.authProfileId,
      sessionKey: params.sessionKey,
      runId: params.runId,
      recentTurnsPreserve: compactionCfg?.recentTurnsPreserve,
      checkpointOutputAllowanceTokens: /* secret-scan-ok -- token count */ compactionSummaryTokens(
        params.compactionSettings.summary,
        contextWindowInfo.tokens,
      ),
      reportOutputAllowanceTokens: compactionCfg?.reportOutputAllowanceTokens,
      reportInstructions: compactionCfg?.reportInstructions,
    });
    factories.push(compactionSafeguardExtension);
  }
  return factories;
}

export { ensurePiCompactionReserveTokens };
