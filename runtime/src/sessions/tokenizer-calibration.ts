// How many characters one token is worth, per tokenizer family.
//
// Estimates are for BUDGETING and DISPLAY only. They may never gate admission
// -- resolveThreadSize/admissionTokens own that rule. What they are good for is
// sizing a compaction chunk, ordering fallback candidates, and drawing a gauge,
// where being 10% out costs an extra round trip rather than a wrong refusal.
//
// One constant cannot serve every family. The compactor currently assumes
// chars/4 with a 1.2 safety margin -- an effective 3.33 characters per token --
// which measured 41% too conservative on Anthropic's pre-4.7 tokenizer and 6%
// too optimistic on 4.7+. Over-estimating buys an unnecessary chunk;
// under-estimating buys a rejected request. Neither is free, and a single
// number is wrong in one direction or the other for every family.
//
// So: seed each family, then let live traffic correct it. Every completion
// yields one observation -- characters in, tokens out, for a known family -- so
// the table maintains itself without any vendor dependency, and a future
// tokenizer change surfaces on its own instead of costing a day of
// investigation.
//
// Design and the measurements behind the seeds:
// private-repo/1p/plans/compaction/sections/09-token-accounting.md.

/**
 * The compactor's historical assumption, kept as the fallback for a family we
 * have neither seeded nor observed. It is `chars / 4 * 1.2` rearranged.
 */
export const LEGACY_CHARS_PER_TOKEN = 4 / 1.2;

/**
 * Provisional seeds measured on mai, 2026-08-04, against history text with the
 * prefix cache-read subtracted so the system prompt is not baked into a
 * per-character ratio.
 *
 * Deliberately about 10% BELOW the measurement. Under-stating characters per
 * token over-states tokens, and that is the safer direction: an extra chunk
 * beats a rejected request.
 *
 * Caveats that must travel with these numbers. The corpus was harness filler
 * prose from a single session, so it is not representative of code-heavy or
 * tool-heavy threads, which tokenize denser. The measured cross-family ratio
 * (1.44) sits above Anthropic's published 1.35 ceiling and was never confirmed
 * by a controlled A/B. Treat them as a starting point that live traffic
 * corrects, never as authority.
 */
const SEED_CHARS_PER_TOKEN: ReadonlyMap<string, number> = new Map([
  // secret-scan-ok -- chars-per-token table
  ["anthropic-pre-4.7", 4.2],
  // Lowered from 2.9 (operator ruling, 2026-11-04). The 3.27 that seed came from
  // was filler prose. Real Opus 5.5 chats measured 2.43 (1,667,511 chars against
  // 685,830 tokens, 2026-10-30) and 2.0 (a tool-heavy chat refused at 1,084,448
  // tokens, #82), so this one sits at the first measurement rather than 10%
  // below it: lower still would trim and over-chunk every prose chat, and the
  // provider's refusal remains the backstop for the denser ones.
  ["anthropic-4.7+", 2.5],
  // Measured 2026-08-15 on a production gpt-5.6 session: 1.39M request chars
  // against a provider-recorded 323,841 tokens = ~4.3. Seeded below the
  // measurement per the convention above. Before this key existed, codex fell
  // through to the 3.33 legacy ratio and compaction logs printed estimates
  // ~30% high beside provider verdicts, which misdirected a live diagnosis.
  ["openai-o200k", 4.0],
  // TypeSafe's Jev, measured 2026-11-02 by scripts/probes/browser-locate:
  // Latin-script element lists (refs, quotes, separators) came to 2.58
  // characters a token over 97 requests. Seeded below, per the convention.
  ["typesafe", 2.3],
]);

/**
 * Tokens a CJK character costs, per family. One characters-per-token number
 * cannot cover a page in Japanese: on Jev a CJK character cost 1.31 tokens
 * while Latin text cost 0.39 a character (browser-locate benchmark,
 * 2026-11-02), a threefold gap a pooled ratio would average away. Seeded
 * above the measurement, the safe direction. A family with no seed takes
 * the default, which over-states for every tokenizer measured so far.
 */
const SEED_TOKENS_PER_CJK_CHAR: ReadonlyMap<string, number> = new Map([["typesafe", 1.45]]);
const DEFAULT_TOKENS_PER_CJK_CHAR = 1.5;

const CJK_CHAR = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uff00-\uffef]/gu;

/** How many characters of `text` are CJK, which tokenize far denser than the rest. */
export function countCjkChars(text: string): number {
  return text.match(CJK_CHAR)?.length ?? 0;
}

/** Ratios outside this band are not plausible for any tokenizer we have seen. */
const MIN_PLAUSIBLE_CHARS_PER_TOKEN = 1;
const MAX_PLAUSIBLE_CHARS_PER_TOKEN = 20;

/** Below this many observations a family keeps its seed. */
const MIN_OBSERVATIONS_TO_TRUST = 3;

/** Bound on distinct families tracked, so a misbehaving caller cannot grow it. */
const MAX_TRACKED_FAMILIES = 64;

type FamilyObservations = {
  chars: number;
  tokens: number;
  samples: number;
};

const observations = new Map<string, FamilyObservations>();

/** The seeded ratio for a family, ignoring anything learned. */
export function seedCharsPerToken(family: string): number {
  return SEED_CHARS_PER_TOKEN.get(family) ?? LEGACY_CHARS_PER_TOKEN;
}

/**
 * The ratio to budget with: what we have actually observed for this family once
 * there is enough of it, otherwise the seed.
 *
 * Observations are pooled rather than averaged per sample, so one enormous turn
 * counts for more than one tiny one -- which is what we want, because the
 * budgets this feeds are dominated by large payloads.
 */
export function charsPerTokenForFamily(family: string): number {
  const seen = observations.get(family);
  if (!seen || seen.samples < MIN_OBSERVATIONS_TO_TRUST || seen.tokens <= 0) {
    return seedCharsPerToken(family);
  }
  const ratio = seen.chars / seen.tokens;
  return isPlausibleRatio(ratio) ? ratio : seedCharsPerToken(family);
}

/**
 * Record one real measurement: `chars` of assembled text that the provider
 * counted as `tokens`.
 *
 * Implausible pairs are dropped rather than blended away, because a single bad
 * observation in a pooled ratio is hard to see later. Callers should pass the
 * same quantity the estimator consumes -- history text characters -- so the
 * ratio stays per-character rather than absorbing a fixed prompt overhead.
 */
export function recordCalibrationObservation(params: { family: string; chars: number; tokens: number }): void {
  const { family, chars, tokens } = params;
  if (!family || !isPositiveFinite(chars) || !isPositiveFinite(tokens)) {
    return;
  }
  if (!isPlausibleRatio(chars / tokens)) {
    return;
  }
  const existing = observations.get(family);
  if (existing) {
    existing.chars += chars;
    existing.tokens += tokens;
    existing.samples += 1;
    return;
  }
  if (observations.size >= MAX_TRACKED_FAMILIES) {
    return;
  }
  observations.set(family, { chars, tokens, samples: 1 });
}

/** Estimate the tokens `chars` characters cost in `family`. Never returns 0. */
export function estimateTokensFromChars(chars: number, family: string): number {
  if (!isPositiveFinite(chars)) {
    return 0;
  }
  return Math.max(1, Math.ceil(chars / charsPerTokenForFamily(family)));
}

/**
 * Estimate the tokens `text` costs in `family`, charging CJK characters by the
 * family's CJK rate and everything else by its characters-per-token ratio.
 * For sizing a request to a hard per-request limit, where a page in Japanese
 * would otherwise be under-counted threefold.
 */
export function estimateTokensFromText(text: string, family: string): number {
  if (!text) {
    return 0;
  }
  const cjk = countCjkChars(text);
  const rest = text.length - cjk;
  const cjkTokens = cjk * (SEED_TOKENS_PER_CJK_CHAR.get(family) ?? DEFAULT_TOKENS_PER_CJK_CHAR);
  return Math.max(1, Math.ceil(cjkTokens + (rest > 0 ? rest / charsPerTokenForFamily(family) : 0)));
}

/** Diagnostics: what the table currently believes, and on what evidence. */
export function describeCalibration(family: string): string {
  const seen = observations.get(family);
  const ratio = charsPerTokenForFamily(family).toFixed(2);
  if (!seen || seen.samples < MIN_OBSERVATIONS_TO_TRUST) {
    return `${family}: ${ratio} chars/token (seed, ${seen?.samples ?? 0} observation(s))`;
  }
  return `${family}: ${ratio} chars/token (observed over ${seen.samples} turns)`;
}

export function resetCalibrationForTest(): void {
  observations.clear();
}

function isPositiveFinite(value: number): boolean {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isPlausibleRatio(ratio: number): boolean {
  return Number.isFinite(ratio) && ratio >= MIN_PLAUSIBLE_CHARS_PER_TOKEN && ratio <= MAX_PLAUSIBLE_CHARS_PER_TOKEN;
}
