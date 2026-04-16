/**
 * Token estimators for displaying prompt size in the UI.
 *
 * Two entry points:
 *
 * - `estimateTokensFromText(text)` -- smarter, blends char-based and
 *   word-based counts. Use when the raw text is available. Accurate within
 *   ~5-10% of real Anthropic/OpenAI BPE tokens on mixed markdown content;
 *   diverges more for pure code, very long URLs, or binary-ish content.
 *
 * - `estimateTokens(chars)` -- char-only fallback for aggregated totals
 *   where the full text isn't retained. Uses `chars / 4`, Anthropic's own
 *   published rule of thumb for English prose. Less accurate for code /
 *   heavy markup than the text-based variant, but good enough for relative
 *   comparisons between sections.
 *
 * When actual usage data (e.g. `inputTokens` from a real LLM response) is
 * available, ALWAYS prefer it over these estimates -- they exist only as
 * a preview before an LLM call has been made.
 */

/**
 * Smarter estimator that uses the raw text. Blends a char-based estimate
 * (good for dense content like code, JSON, URLs) with a word-based estimate
 * (good for English prose -- BPE tokenizers average ~1.5 tokens per word
 * for markdown + prose mixes).
 */
export function estimateTokensFromText(text: string | null | undefined): number {
  if (!text) return 0;
  const chars = text.length;
  const words = (text.match(/\S+/g) ?? []).length;
  // 55/45 blend. Chars carry slightly more weight because they don't miss
  // content that lacks whitespace separators (long URLs, minified JSON).
  return Math.ceil((chars / 4) * 0.55 + words * 1.5 * 0.45);
}

/**
 * Char-only fallback. Anthropic's rule of thumb: ~4 chars per token for
 * English prose. Slightly under-counts for code/JSON-heavy content but is
 * fine for relative sizing. Use `estimateTokensFromText` when you have the
 * raw text.
 */
export function estimateTokens(chars: number): number {
  if (!chars || chars <= 0) return 0;
  return Math.ceil(chars / 4);
}

/**
 * Format a token/char count for display: "1.2k", "520", etc.
 */
export function formatCount(count: number): string {
  if (count >= 1000) return `${(count / 1000).toFixed(1)}k`;
  return String(count);
}
