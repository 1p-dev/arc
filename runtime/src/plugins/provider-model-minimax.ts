import { matchesExactOrPrefix } from "./provider-model-helpers.js";

// MiniMax's models are the curated catalogue's minimax and minimax-portal rows
// (runtime/src/catalog/models/minimax*.jsonc). This matcher is the one piece
// left here, because the OpenCode Zen extension ({L4a}'s) still uses it to
// judge its own MiniMax-named rows; it goes when OpenCode Zen is curated.
const MINIMAX_MODERN_MODEL_MATCHERS = ["minimax-m2", "minimax-m2.1", "minimax-m2.5", "minimax-m2.7"] as const;

export function isMiniMaxModernModelId(modelId: string): boolean {
  return matchesExactOrPrefix(modelId, MINIMAX_MODERN_MODEL_MATCHERS);
}
