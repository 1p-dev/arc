import type { MeasuredBasePrompt } from "../config/sessions/types.js";
import { carryTokenCountToModel, type TokenizerModelRef } from "./compaction-boundaries.js";
import { derivePromptTokens } from "./usage.js";

// A session's base prompt: its system prompt and tools, which no compaction
// removes, as the provider counted them on the session's first request
// (private-repo/1p/plans/session-compaction-strategies/sections/03-the-trigger.md#a-percentage-of-what).
// A compaction percentage counts the room above it (compaction-threshold.ts).
// This is a provider's count, never the runtime's estimate from characters.
// The figure includes the first message as well, which puts the threshold a
// little late, by the share of that message the percentage leaves out (50
// tokens for a 1,000-token message at 95%); tools loaded later are not in it,
// which puts the threshold a little early.

/** Where a session's base stands as a turn starts. */
export type SessionBasePrompt =
  | { state: "measured"; base: MeasuredBasePrompt }
  /** No request is measured yet: the next reply's count is the session's first. */
  | { state: "awaiting_first_reply" }
  /** The first measured request is not on the transcript and was never recorded. */
  | { state: "unmeasured" };

type BranchEntry = {
  type: string;
  message?: {
    role?: string;
    provider?: string;
    model?: string;
    usage?: { input?: number; cacheRead?: number; cacheWrite?: number };
  };
};

export function isMeasuredBasePrompt(value: unknown): value is MeasuredBasePrompt {
  if (!value || typeof value !== "object") {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record.tokens === "number" &&
    Number.isInteger(record.tokens) &&
    record.tokens > 0 &&
    typeof record.provider === "string" &&
    record.provider.trim().length > 0 &&
    typeof record.model === "string" &&
    record.model.trim().length > 0
  );
}

/**
 * Pure. The session's base as a turn starts: the recorded one, or else the
 * provider's count of the first request the transcript's branch measured. The
 * transcript is append-only, so that request stays on the branch after a
 * compaction; one that precedes every measured reply means the first request
 * was never counted. A reply that counted nothing (an error, a reply the
 * runtime wrote itself) is passed over.
 */
export function readSessionBasePrompt(params: {
  recorded: unknown;
  /** Read only when nothing is recorded. */
  readBranch: () => readonly BranchEntry[];
}): SessionBasePrompt {
  if (isMeasuredBasePrompt(params.recorded)) {
    return { state: "measured", base: params.recorded };
  }
  for (const entry of params.readBranch()) {
    if (entry.type === "compaction") {
      return { state: "unmeasured" };
    }
    if (entry.type !== "message" || entry.message?.role !== "assistant") {
      continue;
    }
    const tokens = /* secret-scan-ok -- token count */ derivePromptTokens(entry.message.usage);
    if (tokens === undefined) {
      continue;
    }
    const base = { tokens, provider: entry.message.provider, model: entry.message.model };
    return isMeasuredBasePrompt(base) ? { state: "measured", base } : { state: "unmeasured" };
  }
  return { state: "awaiting_first_reply" };
}

/**
 * Pure. The base in the tokeniser of the model the session runs on now: the
 * same count when the same family measured it, else carried across by the two
 * families' calibrated characters per token.
 */
export function basePromptTokensOn(
  base: MeasuredBasePrompt,
  runsOn: TokenizerModelRef,
  charsPerToken: (model: TokenizerModelRef) => number,
): number {
  return carryTokenCountToModel(
    base.tokens,
    { provider: base.provider, id: base.model },
    { to: runsOn, charsPerToken },
  );
}
