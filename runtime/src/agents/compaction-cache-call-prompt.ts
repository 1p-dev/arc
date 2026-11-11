import { curatedTokenizerFamily } from "../catalog/curated-models.js";
import { estimateTokensFromText } from "../sessions/tokenizer-calibration.js";
import { readCompactionPromptAsset, renderPromptTemplate } from "./compaction-prompt-assets.js";
import {
  PLAYER_ONE_COMPACTION_CACHE_CALL_PURPOSE_MARKER,
  PLAYER_ONE_COMPACTION_CHECKPOINT_HEADINGS,
  PLAYER_ONE_COMPACTION_CHECKPOINT_TARGET_TOKENS,
} from "./compaction-prompt.js";

// The instruction for a compaction call that reuses the turn's request
// (private-repo/1p/plans/compaction-cache-reuse/sections/04-the-summary.md).
// It is the last message of that call, not a system prompt, and it is fixed
// text, so its size is known before the cut is chosen.

/** The tools the reach line may name, by what each does for a reader of the summary. */
export const COMPACTION_HISTORY_SEARCH_TOOL = "context_search";
export const COMPACTION_HISTORY_READ_TOOL = "sessions_history";

const INSTRUCTION_ASSET = "cache-call-instruction.md";
const SUMMARY_FOCUS_ASSET = "summary-focus.md";

export function renderCompactionCacheCallInstruction(params: { targetTokens?: number } = {}): string {
  const targetTokens = params.targetTokens ?? PLAYER_ONE_COMPACTION_CHECKPOINT_TARGET_TOKENS; // secret-scan-ok -- token target
  return renderPromptTemplate({
    template: readCompactionPromptAsset(INSTRUCTION_ASSET),
    label: INSTRUCTION_ASSET,
    values: {
      // The development providers recognize the call by this first line.
      PURPOSE_MARKER: PLAYER_ONE_COMPACTION_CACHE_CALL_PURPOSE_MARKER,
      CHECKPOINT_HEADINGS: PLAYER_ONE_COMPACTION_CHECKPOINT_HEADINGS.join("\n"),
      CHECKPOINT_TARGET_TOKENS: targetTokens.toLocaleString("en-US"), // secret-scan-ok -- token target
      SUMMARY_FOCUS: readCompactionPromptAsset(SUMMARY_FOCUS_ASSET).trim(),
    },
  }).trim();
}

/** The instruction's size in the model's own tokens, as an estimate. */
export function estimateCompactionCacheCallInstructionTokens(
  instruction: string,
  model: { provider: string; id: string },
): number {
  return estimateTokensFromText(instruction, curatedTokenizerFamily(model.provider, model.id));
}

/**
 * The line the runtime adds after the model's summary. The transcript is never
 * cut, so what was summarized stays reachable, and the summary carries no
 * citation on each item to point at it. Only tools the session can reach are named.
 */
export function compactionHistoryReachLine(reachable: (toolName: string) => boolean): string {
  const still = "The full conversation before this summary is still in the transcript";
  const search = reachable(COMPACTION_HISTORY_SEARCH_TOOL);
  const read = reachable(COMPACTION_HISTORY_READ_TOOL);
  if (search && read) {
    return `${still}: search it with \`${COMPACTION_HISTORY_SEARCH_TOOL}\`, and read around a hit with \`${COMPACTION_HISTORY_READ_TOOL}\`.`;
  }
  if (search) {
    return `${still}: search it with \`${COMPACTION_HISTORY_SEARCH_TOOL}\`.`;
  }
  if (read) {
    return `${still}: read it with \`${COMPACTION_HISTORY_READ_TOOL}\`.`;
  }
  return `${still}.`;
}

export function appendCompactionHistoryReachLine(summary: string, reachable: (toolName: string) => boolean): string {
  return `${summary.trimEnd()}\n\n${compactionHistoryReachLine(reachable)}`;
}
