// One answer to "how big is this thread, for THIS model".
//
// Thread size is a function of (thread, model), not a scalar. The same bytes
// cost different token counts on different tokenizer families, so a prompt
// measurement taken on one model is not evidence about another. Anthropic
// proved this expensively on 2026-08-04: a thread measured 190,631 tokens on
// Haiku 4.5 and 287,164 on Sonnet 5 with 57 characters between the two
// requests, because Anthropic changed tokenizer at Opus 4.7.
//
// This module is PURE: measurement in, typed verdict out. It performs no I/O
// and reads no session store, so a consumer cannot accidentally make it
// authoritative for something it did not measure.
//
// Design and evidence: planning/compaction/10-token-accounting.md.

import { curatedTokenizerFamily } from "../catalog/curated-models.js";

export interface ModelRef {
  provider: string;
  model: string;
}

/**
 * A prompt-token measurement, and the model that produced it.
 *
 * `measuredOn` is optional because the persisted session snapshot does not
 * record it yet. That absence is deliberately NOT papered over: without
 * provenance we cannot tell whether the number transfers, so the resolver
 * says so rather than assuming the session's current model took it. The
 * session's runtime model is the wrong source -- a `/model` switch changes it
 * with no intervening turn, leaving the old measurement beside a new model.
 */
export interface ThreadMeasurement {
  tokens: number;
  measuredOn?: ModelRef;
}

export type ThreadSizeUnknownReason =
  /** No provider measurement exists (fresh thread, or none recorded). */
  | "no_measurement"
  /**
   * A measurement exists but nothing records which model produced it, so it
   * cannot be validated against the target. Retire this reason by persisting
   * provenance beside the usage snapshot.
   */
  | "no_measurement_provenance"
  /**
   * The stored value is the saturated sentinel the usage writer uses for
   * "occupancy unknown". It is not a token count and must never reach a
   * comparison: it surfaced live as an absurd "~9007199254.7M tokens"
   * capacity error on 2026-08-04.
   */
  | "saturated_measurement"
  /** The measurement was taken on a model that counts tokens differently. */
  | "tokenizer_family_mismatch";

export type ThreadSize =
  | {
      kind: "measured";
      /** Exact prompt tokens for the target model. Safe to refuse on. */
      tokens: number;
      family: string;
      measuredOn: ModelRef;
    }
  | {
      kind: "unknown";
      reason: ThreadSizeUnknownReason;
      /** Diagnostics only. NEVER compare this against a context window. */
      measuredTokens?: number;
      measuredOn?: ModelRef;
      measuredFamily?: string;
      targetFamily?: string;
    };

function isUsableTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * Resolve the thread's size as seen by `target`.
 *
 * Returns `measured` only when a real provider measurement exists AND was
 * taken inside the target's tokenizer family. Everything else is `unknown`,
 * which is a first-class answer rather than a failure: consumers must treat it
 * leniently instead of substituting zero or a guess.
 */
export function resolveThreadSize(params: {
  measurement?: ThreadMeasurement | null;
  target: ModelRef;
}): ThreadSize {
  const targetFamily = curatedTokenizerFamily(params.target.provider, params.target.model);
  const measurement = params.measurement;

  if (!measurement || !isUsableTokenCount(measurement.tokens)) {
    return { kind: "unknown", reason: "no_measurement", targetFamily };
  }

  // The writer stores MAX_SAFE_INTEGER to mean "occupancy unknown". Treat it as
  // the absence of a measurement, never as an enormous thread.
  if (measurement.tokens >= Number.MAX_SAFE_INTEGER) {
    return { kind: "unknown", reason: "saturated_measurement", targetFamily };
  }

  const measuredOn = measurement.measuredOn;
  if (!measuredOn) {
    return {
      kind: "unknown",
      reason: "no_measurement_provenance",
      measuredTokens: measurement.tokens, // secret-scan-ok
      targetFamily,
    };
  }

  const measuredFamily = curatedTokenizerFamily(measuredOn.provider, measuredOn.model);
  if (measuredFamily !== targetFamily) {
    return {
      kind: "unknown",
      reason: "tokenizer_family_mismatch",
      measuredTokens: measurement.tokens, // secret-scan-ok
      measuredOn,
      measuredFamily,
      targetFamily,
    };
  }

  return { kind: "measured", tokens: measurement.tokens, family: targetFamily, measuredOn }; // secret-scan-ok
}

/**
 * The token count a consumer is allowed to REFUSE on, or undefined when there
 * is none.
 *
 * This is the "ordering may estimate, admission may not" rule expressed in
 * code. A calibrated estimate carries roughly +/-15% error, far wider than any
 * decision taken at a window boundary, so only an exact same-family
 * measurement may deny a model, a switch or a request. Display and ordering
 * read the `ThreadSize` directly and may show or sort on weaker evidence.
 */
export function admissionTokens(size: ThreadSize): number | undefined {
  return size.kind === "measured" ? size.tokens : undefined;
}

/** Compact one-line description for diagnostics and journal lines. */
export function describeThreadSize(size: ThreadSize): string {
  if (size.kind === "measured") {
    return `measured ${size.tokens} tokens on ${size.measuredOn.provider}/${size.measuredOn.model} (${size.family})`;
  }
  const measured =
    size.measuredTokens !== undefined ? `, measured ${size.measuredTokens}` : "";
  const families =
    size.measuredFamily && size.targetFamily
      ? ` (${size.measuredFamily} -> ${size.targetFamily})`
      : "";
  return `unknown: ${size.reason}${measured}${families}`;
}
