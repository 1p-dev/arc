// Typed, provider-aware classification of "the request was too big".
//
// Under demand-driven compaction (planning/compaction/09-demand-driven-compaction.md)
// a provider rejection IS the control signal: a false negative leaves the user
// hard-stuck, a false positive compacts for nothing. This module adds the parts
// the boolean heuristic cannot express -- which provider shape matched, how
// confident we are, and the provider's own token numbers -- WITHOUT
// reimplementing the exclusion logic in `isLikelyContextOverflowError`, which
// already encodes hard-won distinctions (rate limits, TPM 413s, billing quota,
// reasoning constraints, "context window too small").
//
// Deliberately conservative: only shapes we have seen a real payload for get an
// exact detector. Everything else falls through to the shared heuristic and is
// reported as `heuristic` so unknown shapes can be logged and learned from live
// traffic instead of guessed at here.

import {
  extractObservedOverflowTokenCount,
  isLikelyContextOverflowError,
} from "./pi-embedded-helpers.js";

export type ContextOverflowConfidence = "exact" | "heuristic";

export type ContextOverflowVerdict = {
  overflow: boolean;
  /** Prompt size the provider reported, when it states one. */
  observedTokens?: number;
  /** Window the provider reported as the maximum, when it states one. */
  limitTokens?: number;
  confidence: ContextOverflowConfidence;
  /** Which detector decided: a provider id, or "generic". */
  detector: string;
};

type ExactDetector = {
  id: string;
  /** Provider ids this shape belongs to; empty means "try on any provider". */
  providers: readonly string[];
  match: (errorMessage: string) => { observedTokens?: number; limitTokens?: number } | undefined;
};

/**
 * Anthropic messages API: `prompt is too long: 277403 tokens > 200000 maximum`.
 * Captured from a real rejection (see run.overflow-compaction tests). Both
 * numbers are ground truth -- better than any estimate we compute -- so they
 * are extracted rather than discarded after the retry decision.
 */
const ANTHROPIC_PROMPT_TOO_LONG_RE =
  /prompt is too long:\s*~?\s*([\d,]+)\s+tokens\s*>\s*([\d,]+)\s+maximum/i;

function parseTokenCount(raw: string | undefined): number | undefined {
  if (!raw) {
    return undefined;
  }
  const parsed = Number(raw.replaceAll(",", ""));
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : undefined;
}

const EXACT_DETECTORS: readonly ExactDetector[] = [
  {
    id: "anthropic",
    providers: ["anthropic", "anthropic-messages"],
    match(errorMessage) {
      const match = errorMessage.match(ANTHROPIC_PROMPT_TOO_LONG_RE);
      if (!match) {
        return undefined;
      }
      return {
        observedTokens: /* secret-scan-ok -- token count */ parseTokenCount(match[1]),
        limitTokens: /* secret-scan-ok -- token count */ parseTokenCount(match[2]),
      };
    },
  },
];

function normalizeProvider(provider?: string): string {
  return provider?.trim().toLowerCase() ?? "";
}

/**
 * Classify a provider error. Exact detectors run first and only for their own
 * provider; the shared heuristic decides everything else.
 *
 * The heuristic is authoritative for "is this overflow at all" -- an exact
 * detector may only ADD precision to a shape it recognises, never overrule the
 * exclusions. That keeps a wording change in one provider from altering
 * compaction behaviour everywhere.
 */
export function detectContextOverflow(params: {
  provider?: string;
  errorMessage?: string;
}): ContextOverflowVerdict {
  const errorMessage = params.errorMessage;
  if (!errorMessage) {
    return { overflow: false, confidence: "heuristic", detector: "generic" };
  }

  const provider = normalizeProvider(params.provider);
  for (const detector of EXACT_DETECTORS) {
    if (detector.providers.length > 0 && !detector.providers.includes(provider)) {
      continue;
    }
    const numbers = detector.match(errorMessage);
    if (!numbers) {
      continue;
    }
    // An exact shape still passes the shared exclusions: a provider can quote a
    // size in an error that is not an overflow.
    if (!isLikelyContextOverflowError(errorMessage)) {
      break;
    }
    return {
      overflow: true,
      ...(numbers.observedTokens !== undefined
        ? { observedTokens: /* secret-scan-ok -- token count */ numbers.observedTokens }
        : {}),
      ...(numbers.limitTokens !== undefined
        ? { limitTokens: /* secret-scan-ok -- token count */ numbers.limitTokens }
        : {}),
      confidence: "exact",
      detector: detector.id,
    };
  }

  const overflow = isLikelyContextOverflowError(errorMessage);
  const observedTokens = /* secret-scan-ok -- token count */ overflow
    ? extractObservedOverflowTokenCount(errorMessage)
    : undefined;
  return {
    overflow,
    ...(observedTokens !== undefined
      ? { observedTokens: /* secret-scan-ok -- token count */ observedTokens }
      : {}),
    confidence: "heuristic",
    detector: "generic",
  };
}

/**
 * Bounded, redacted signature for an overflow classified only by the generic
 * heuristic. Logging this is how the exact-detector table gets populated from
 * real traffic rather than from guesses about providers whose payload we have
 * never seen. Digits are masked so a quoted prompt fragment cannot leak.
 */
export function describeUnknownOverflowShape(params: {
  provider?: string;
  errorMessage?: string;
}): string | undefined {
  if (!params.errorMessage) {
    return undefined;
  }
  const redacted = params.errorMessage.replaceAll(/\d/g, "#").slice(0, 200);
  return `${normalizeProvider(params.provider) || "unknown"}: ${redacted}`;
}
