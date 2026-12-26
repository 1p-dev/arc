import type { Api, Model } from "@earendil-works/pi-ai";
import type { PlayerOneConfig } from "../../config/config.js";
import type { AgentCompactionIdentifierPolicy } from "../../config/types.agent-defaults.js";
import { createSessionManagerRuntimeRegistry } from "./session-manager-runtime-registry.js";

export type CompactionSafeguardRuntimeValue = {
  /** Exact direct-compaction operation currently invoking session_before_compact. */
  activeOperationId?: string;
  /**
   * The first entry kept after the summary: a user turn start picked by Player One's
   * complete-turn policy, or the cut a live attempt's own compaction call was made at,
   * which may be one of the model's replies.
   */
  forcedFirstKeptEntryId?: string;
  /** A summary a live attempt already made for that cut. Written as it is, with no compactor call. */
  precomputedSummary?: string;
  /**
   * The least of the newest conversation the compaction keeps word for word
   * (`agents.defaults.compaction.keepRecentTokens`). A cut that keeps less, or
   * no reply, is moved back. Absent, the cut is kept as chosen.
   */
  keptPartMinimumTokens?: number;
  safeguardEnabled?: boolean;
  /**
   * The compactor may check its own source size before sending.
   *
   * Set only when a hardcoded catalogue fact changed since the thread was
   * measured -- a different tokeniser family, or a smaller context window.
   * Absent means the earlier fit still holds and the compactor sends the whole
   * source, letting the provider be the only authority.
   */
  compactorSourceUntrusted?: boolean;
  maxHistoryShare?: number;
  contextWindowTokens?: number;
  identifierPolicy?: AgentCompactionIdentifierPolicy;
  identifierInstructions?: string;
  customInstructions?: string;
  /**
   * Model to use for compaction summarization.
   * Passed through runtime because `ctx.model` is undefined in the compact.ts workflow
   * (extensionRunner.initialize() is never called in that path).
   */
  model?: Model<Api>;
  /**
   * The model's listed cost, before the account-plan wrap. The model above (or
   * the session's) may already be priced for the run's account, and the
   * compactor can rotate onto another account of the same provider, so each
   * binding is priced from this, as that binding's account
   * (`applyAccountPlanCost`). Absent, the model's own cost is taken.
   */
  listedCost?: Model<Api>["cost"];
  /**
   * What the compactor needs to rotate accounts within its own provider.
   *
   * The compactor dispatches directly (safeguard -> summarizeInStagesV2), never
   * through the runner, so it never inherited the runner's account failover.
   * These carry the inputs `selectAuthProfile` and `getApiKeyForModel` need;
   * absent, the compactor falls back to the single pre-resolved binding, which
   * is what it did before rotation existed.
   */
  cfg?: PlayerOneConfig;
  agentDir?: string;
  workspaceDir?: string;
  /**
   * The turn's own account: the compaction runs on it, and moves only when it cannot serve there, through the placer,
   * with the move written on the row (account placement, part 6; Frank, 25 Nov 2026).
   */
  authProfileId?: string;
  /** Arc placed `authProfileId`; absent when a person named it, or when that is not known. */
  authProfilePlaced?: boolean;
  /** Active account pool id fencing compaction account rotation and fallback lookup. */
  poolId?: string;
  /** Hard payer-affinity allowlist intersected with the active pool during compaction rotation. */
  allowedProfileIds?: readonly string[];
  /** The turn names its own model: a compaction that moves to another account leaves the chat's saved one as it is. */
  keepSessionAccount?: true;
  /** The operator's own `<router>/<model>` pick: the router's own connection may answer (`auth-profiles/order.ts`). */
  operatorPickedModel?: true;
  /**
   * The session and run this compaction belongs to.
   *
   * The runner stamps these on every agent request as the test harness
   * provider's correlation headers; the compactor dispatches directly and so
   * needs them handed over, or a harness scenario posted for the session can
   * script the agent's turns but never the compaction they trigger.
   */
  sessionKey?: string;
  runId?: string;
  recentTurnsPreserve?: number;
  qualityGuardEnabled?: boolean;
  qualityGuardMaxRetries?: number;
  checkpointOutputAllowanceTokens?: number;
  reportOutputAllowanceTokens?: number;
  reportInstructions?: string;
};

const registry = createSessionManagerRuntimeRegistry<CompactionSafeguardRuntimeValue>();

export const setCompactionSafeguardRuntime = registry.set;

export const getCompactionSafeguardRuntime = registry.get;

/**
 * Bind the exact operation around `session.compact()` without replacing the
 * session's configured compaction runtime. The returned cleanup restores the
 * previous value and will not clobber a newer nested binding.
 */
export function setActiveCompactionOperationId(
  sessionManager: unknown,
  operationId: string,
  options?: {
    forcedFirstKeptEntryId?: string;
    compactorSourceUntrusted?: boolean;
    precomputedSummary?: string;
    keptPartMinimumTokens?: number;
  },
): () => void {
  const previous = registry.get(sessionManager);
  const next = { ...previous, activeOperationId: operationId };
  if (options?.compactorSourceUntrusted === true) {
    next.compactorSourceUntrusted = true;
  } else {
    delete next.compactorSourceUntrusted;
  }
  if (options?.forcedFirstKeptEntryId) {
    next.forcedFirstKeptEntryId = options.forcedFirstKeptEntryId;
  } else {
    delete next.forcedFirstKeptEntryId;
  }
  if (options?.precomputedSummary) {
    next.precomputedSummary = options.precomputedSummary;
  } else {
    delete next.precomputedSummary;
  }
  if (options?.keptPartMinimumTokens && options.keptPartMinimumTokens > 0) {
    next.keptPartMinimumTokens = options.keptPartMinimumTokens; // secret-scan-ok -- token count
  } else {
    delete next.keptPartMinimumTokens;
  }
  registry.set(sessionManager, next);
  return () => {
    const current = registry.get(sessionManager);
    if (current?.activeOperationId !== operationId) {
      return;
    }
    registry.set(sessionManager, previous);
  };
}
