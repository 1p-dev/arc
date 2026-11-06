// One answer to "how big is this model's window".
//
// The companion to resolveThreadSize: a fit decision needs both a size and a
// window, and both must carry their provenance so a consumer can tell an
// authoritative number from a lazily-cached guess.
//
// This is deliberately ADDITIVE over `resolveContextTokensForModel`
// (../agents/context.ts), which is left alone. That function encodes real
// traps -- the Anthropic 1M beta flag, provider-qualified versus bare cache
// keys, and the inferred-provider hazard where a slash in a model id names a
// provider that did not serve the session. Rewriting it to add provenance
// would risk those guards for a labelling change. So it stays the resolution
// engine, the caller passes its answer in, and this module only ranks it
// against something better.
//
// Something better exists exactly once: a provider that refused a request and
// stated its own maximum. `detectContextOverflow` already extracts that as
// `limitTokens`. It is ground truth in a way no catalogue row is, because the
// catalogue records what we believe a surface serves while the rejection
// records what it actually enforced.
//
// Design: private-repo/1p/plans/compaction/sections/09-token-accounting.md.

import type { ModelRef } from "./thread-size.js";

export type ContextWindowSource =
  /** The provider stated this maximum while refusing a request. */
  | "provider_reported"
  /** Config, catalogue or discovery, via resolveContextTokensForModel. */
  | "resolved";

export type ContextWindow = { kind: "known"; tokens: number; source: ContextWindowSource } | { kind: "unknown" };

/**
 * A maximum the provider itself stated, and the model it stated it for.
 *
 * `reportedBy` is not decoration. Context windows are per MODEL, not per
 * provider and not per tokenizer family -- Haiku 4.5 serves 200k where Sonnet 5
 * serves 1M on the same provider. Carrying the model prevents a limit learned
 * from one rejection being applied to a different model, which is the same
 * class of error as reusing a token measurement across models.
 */
export interface ProviderReportedWindow {
  limitTokens: number;
  reportedBy: ModelRef;
}

function isUsableWindow(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function sameModel(a: ModelRef, b: ModelRef): boolean {
  return a.provider === b.provider && a.model === b.model;
}

/**
 * Resolve the window for `target`, preferring what the provider actually
 * enforced over what we believe it serves.
 *
 * `resolvedTokens` is the existing pipeline's answer, passed in by the caller
 * so this module stays pure. An absent or non-positive value means the caches
 * have not populated for that model, which is `unknown` rather than zero:
 * a zero window would refuse every model on first touch.
 */
export function resolveContextWindow(params: {
  target: ModelRef;
  providerReported?: ProviderReportedWindow | null;
  resolvedTokens?: number;
}): ContextWindow {
  const reported = params.providerReported;
  if (reported && isUsableWindow(reported.limitTokens) && sameModel(reported.reportedBy, params.target)) {
    return { kind: "known", tokens: reported.limitTokens, source: "provider_reported" }; // secret-scan-ok -- token count
  }
  if (isUsableWindow(params.resolvedTokens)) {
    return { kind: "known", tokens: params.resolvedTokens, source: "resolved" }; // secret-scan-ok -- token count
  }
  return { kind: "unknown" };
}

/** The window in tokens, or undefined when it is not known. */
export function contextWindowTokens(window: ContextWindow): number | undefined {
  return window.kind === "known" ? window.tokens : undefined;
}

/**
 * Promote an overflow verdict's stated maximum into a reusable window fact.
 *
 * Takes the verdict structurally so this module does not depend on the
 * detector. Returns undefined for a heuristic verdict that carried no number,
 * which is most of them: only a detector with a real captured payload extracts
 * a limit, and inventing one from a regex we have not validated is how a wrong
 * window becomes durable.
 */
export function providerReportedWindowFromOverflow(params: {
  verdict: { limitTokens?: number };
  reportedBy: ModelRef;
}): ProviderReportedWindow | undefined {
  const limit = params.verdict.limitTokens;
  return isUsableWindow(limit) ? { limitTokens: limit, reportedBy: params.reportedBy } : undefined;
}

/** Compact one-line description for diagnostics and journal lines. */
export function describeContextWindow(window: ContextWindow): string {
  return window.kind === "known" ? `${window.tokens} tokens (${window.source})` : "unknown";
}
