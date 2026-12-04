import type { CompactionGenerationPreTailSeed } from "../sessions/session-manager-tail.js";
import { normalizeSystemEntryMeta } from "../sessions/system-entry.js";
import { readCompletedCompactionOperationId } from "./compaction-status.js";
import { derivePromptTokens, normalizeUsage, type UsageLike } from "./usage.js";

/**
 * One newest-first read of a session's branch for the ladder of context
 * messages a generation gets: the context notices (`context-notices.ts`) and
 * the pre-compaction warning (`compaction-warning.ts`) decide from the same
 * scan. A generation runs from the latest completed compaction to now, on one
 * model.
 */
export type CompactionGenerationScan = {
  /** The latest completed compaction's operation id, when the branch holds one. */
  compactionMarker?: string;
  /** The newest pre-compaction warning on the branch, whatever its generation. */
  latestWarning?: { generation: string; model: string };
  /** The newest reply's `provider/model`. */
  latestReplyModel?: string;
  /** A reply on `model` in this generation measured below the warning's re-arm band. */
  observedBelowRearm: boolean;
  /** The context notices given since the generation began, as they were written. */
  notices: Array<{ generation: string; mark: number }>;
  /** The provider's prompt count of this generation's first reply on `model`. */
  firstPromptTokens?: number;
  /** The provider's prompt count of the newest reply since the latest
   * compaction, on any model: how full the chat stood when its last turn
   * ended. The warning compares it with where its point stands now.
   */
  latestPromptTokens?: number;
  /** A reply on `model` in this generation measured below `triggerBoundaryTokens`. */
  observedBelowTrigger: boolean;
  /** Whole-prompt token estimate recorded by the latest completed compaction, if any. */
  latestCompactionTokensAfter?: number;
  /** True when the latest completed compaction failed to meet minimum savings. */
  latestCompactionNonReductive: boolean;
  /** The compaction that began this generation was the agent's own request. */
  startedByAgent: boolean;
  /** When it was: the highest notice mark the generation before gave on `model`. */
  previousHighestMark: number;
};

/** A reply's `provider/model` and the provider's count of the prompt it answered. */
export function readAssistantPromptObservation(
  message: unknown,
): { model?: string; promptTokens?: number } | undefined {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return undefined;
  }
  const record = message as Record<string, unknown>;
  if (record.role !== "assistant") {
    return undefined;
  }
  const provider = typeof record.provider === "string" ? record.provider.trim() : "";
  const model = typeof record.model === "string" ? record.model.trim() : "";
  const usage =
    record.usage && typeof record.usage === "object" && !Array.isArray(record.usage)
      ? (record.usage as UsageLike)
      : undefined;
  const promptTokens = derivePromptTokens(normalizeUsage(usage)); // secret-scan-ok -- token count
  return {
    ...(provider && model ? { model: `${provider}/${model}` } : {}),
    ...(promptTokens !== undefined ? { promptTokens } : {}),
  };
}

function readTypedData(message: unknown): { type: string; data: Record<string, unknown> } | undefined {
  const meta = normalizeSystemEntryMeta((message as { playerOneSystem?: unknown } | undefined)?.playerOneSystem);
  return meta?.data ? { type: meta.type, data: meta.data } : undefined;
}

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/**
 * Newest first, back to where the generation began and a little past it: to
 * the `requested` entry of the compaction that began it, and, when that was
 * the agent's own, through the generation before. The warning's facts stop at
 * Player One's completed status; the notices' also stop at pi's own
 * `compaction` entry, so a status write that failed never lets a reply from
 * before the compaction measure the new generation (review finding 7).
 */
export function scanCompactionGeneration(params: {
  entries: readonly unknown[];
  /** `provider/model` the attempt runs on. */
  model: string;
  rearmBoundaryTokens: number;
  /** Optional trigger boundary to check whether any reply since compaction measured under it. */
  triggerBoundaryTokens?: number;
  /** Pre-compaction facts captured off-loop when `entries` holds only a compacted tail. */
  preTailSeed?: CompactionGenerationPreTailSeed;
}): CompactionGenerationScan {
  const scan: CompactionGenerationScan = {
    observedBelowRearm: false,
    observedBelowTrigger: false,
    latestCompactionNonReductive: false,
    notices: [],
    startedByAgent: false,
    previousHighestMark: 0,
  };
  let inGeneration = true;
  let noticesOpen = true;
  // After the generation's start: find its request, then read the one before.
  let phase: "current" | "request" | "previous" | "done" = "current";
  for (let index = params.entries.length - 1; index >= 0; index--) {
    const entry = params.entries[index] as { type?: unknown; message?: unknown } | undefined;
    if (entry?.type === "compaction") {
      noticesOpen = false;
      continue;
    }
    if (entry?.type !== "message") {
      continue;
    }
    const reply =
      inGeneration || scan.latestReplyModel === undefined ? readAssistantPromptObservation(entry.message) : undefined;
    if (reply) {
      scan.latestReplyModel ??= reply.model;
      if (noticesOpen && scan.latestPromptTokens === undefined && reply.promptTokens !== undefined) {
        scan.latestPromptTokens = reply.promptTokens; // secret-scan-ok -- token count
      }
      if (inGeneration && reply.model === params.model && reply.promptTokens !== undefined) {
        if (reply.promptTokens < params.rearmBoundaryTokens) {
          scan.observedBelowRearm = true;
        }
        if (
          typeof params.triggerBoundaryTokens === "number" &&
          params.triggerBoundaryTokens > 0 &&
          reply.promptTokens < params.triggerBoundaryTokens
        ) {
          scan.observedBelowTrigger = true;
        }
        if (noticesOpen) {
          scan.firstPromptTokens = reply.promptTokens; // secret-scan-ok -- token count
        }
      }
    }
    const typed = readTypedData(entry.message);
    if (typed?.type === "compaction-warning" && !scan.latestWarning) {
      const generation = text(typed.data.generation);
      const model = text(typed.data.model);
      scan.latestWarning = generation && model ? { generation, model } : undefined;
    }
    if (typed?.type === "context-notice" && typeof typed.data.mark === "number") {
      if (noticesOpen) {
        scan.notices.push({ generation: text(typed.data.generation), mark: typed.data.mark });
      } else if (phase === "previous" && text(typed.data.model) === params.model) {
        scan.previousHighestMark = Math.max(scan.previousHighestMark, typed.data.mark);
      }
    }
    if (
      phase === "request" &&
      typed?.type === "compaction" &&
      typed.data.state === "requested" &&
      typed.data.operationId === scan.compactionMarker
    ) {
      scan.startedByAgent = typed.data.requestSource === "agent";
      phase = scan.startedByAgent ? "previous" : "done";
    }
    const completed = readCompletedCompactionOperationId(entry.message);
    if (completed && inGeneration) {
      scan.compactionMarker = completed;
      const details =
        typed?.type === "compaction" && typed.data.details && typeof typed.data.details === "object"
          ? (typed.data.details as Record<string, unknown>)
          : undefined;
      if (
        typeof details?.tokensAfter === "number" &&
        Number.isFinite(details.tokensAfter) &&
        details.tokensAfter >= 0
      ) {
        scan.latestCompactionTokensAfter = Math.floor(details.tokensAfter); // secret-scan-ok -- token count
      }
      const reductiveness =
        details?.reductiveness && typeof details.reductiveness === "object"
          ? (details.reductiveness as Record<string, unknown>)
          : undefined;
      if (
        typeof reductiveness?.savingsTokens === "number" &&
        typeof reductiveness?.minimumSavingsTokens === "number" &&
        reductiveness.savingsTokens < reductiveness.minimumSavingsTokens
      ) {
        scan.latestCompactionNonReductive = true;
      }
      inGeneration = false;
      noticesOpen = false;
      phase = "request";
    } else if (completed) {
      phase = "done";
    }
    if (!inGeneration && scan.latestWarning && scan.latestReplyModel !== undefined && phase === "done") {
      break;
    }
  }
  if (params.preTailSeed) {
    if (!scan.latestWarning && params.preTailSeed.latestWarning) {
      scan.latestWarning = { ...params.preTailSeed.latestWarning };
    }
    if (scan.latestReplyModel === undefined && params.preTailSeed.lastAssistantModel !== undefined) {
      scan.latestReplyModel = params.preTailSeed.lastAssistantModel;
    }
    if (phase === "request" && scan.compactionMarker) {
      const requestSource = params.preTailSeed.requestSourceByOperationId[scan.compactionMarker];
      if (requestSource !== undefined) {
        scan.startedByAgent = requestSource === "agent";
        phase = scan.startedByAgent ? "previous" : "done";
      }
    }
    if (phase === "previous") {
      const previousMark = params.preTailSeed.previousGenHighestMarkByModel[params.model];
      if (typeof previousMark === "number") {
        scan.previousHighestMark = Math.max(scan.previousHighestMark, previousMark);
      }
    }
  }
  return scan;
}
