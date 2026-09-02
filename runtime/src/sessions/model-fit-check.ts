// Refuse mid-session model switches that would overflow the candidate's
// context window. Called from the chat directive handler (`/model <id>`) and
// any other entry point that lets a running session change models.
//
// Rationale: when a long thread (multi-100k input tokens) is repointed at a
// model with a smaller window, the next agent run dies inside the runtime
// with a context-overflow error. The session is left in a broken state and
// recovery cascades into the four-surface session-state divergence tracked
// in agency-agent/agency-agent#66. Guarding the entry door prevents most of
// the recovery work from ever being needed (see #67).

import {
  resolveSessionThreadMeasurement,
  type SessionEntry,
} from "../config/sessions/types.js";
import { admissionTokens, resolveThreadSize, type ThreadSize } from "./thread-size.js";

/**
 * Estimate-error cushion for moves to a smaller or unknown-current window.
 * It absorbs token-estimate error only -- our prompt sizes are estimates, and a
 * downsize admitted at exactly 100% would overflow on the first reply.
 *
 * Equal-or-larger-window moves are allowed outright, with no cushion and no
 * physical-fit check: they make the session no worse than its current admitted
 * state, and growth on arrival is the destination model's compaction boundary
 * to handle. The original 15% refusal margin predated Easy-owned compaction and
 * is no longer needed to protect sessions from an unrecoverable overflow.
 *
 * Keep in sync with the UI mirror in
 * `agency-agent/ui/src/components/ModelPickerModal.tsx`
 * (`MODEL_FIT_DOWNSIZE_MARGIN`).
 */
export const MODEL_FIT_DOWNSIZE_MARGIN = 1.05;

/**
 * How far a FAMILY-BLIND estimate must overshoot a window before it may demote
 * the requested primary in the fallback walk (#503). A projection counted by
 * another tokenizer family (or with no provenance) is an estimate, not
 * evidence -- the doctrine in thread-size.ts allows refusal at a window
 * boundary only on an exact same-family measurement. The band still catches
 * absurd overshoots (a 180k thread against an 8k window) where no plausible
 * tokenizer disagreement could account for the gap; anything inside it
 * dispatches, and the provider's own overflow error is the honest refusal.
 * Live 2026-08-20: an anthropic-counted ~360k demoted a requested 372k-window
 * codex model that then served the same thread.
 */
export const MODEL_FIT_ESTIMATE_ERROR_BAND = 1.15;

export interface ModelFitRefusal {
  kind: "MODEL_TOO_SMALL";
  /** Provider-qualified model id, e.g. `openai-codex/gpt-5.2`. */
  candidate: string;
  /** Candidate's published context window in tokens, or 0 if unknown. */
  candidateContextWindow: number;
  /** Current thread's prompt/context usage at refusal time. */
  required: number;
}

export type ModelFitResult =
  | {
      ok: true;
      /**
       * How the thread's size resolved for this candidate. An `unknown` size
       * with reason `tokenizer_family_mismatch` means the switch was admitted
       * because the stored measurement does not transfer, not because the
       * thread was checked and found to fit -- that is the signal the picker
       * uses to warn before a cross-family switch.
       */
      threadSize: ThreadSize;
    }
  | { ok: false; refusal: ModelFitRefusal };

/**
 * Core numeric fit test, shared by the manual `/model` switch guard
 * (`assertSessionFitsCandidateModel`) and the failover fallback chain
 * (`runWithModelFallback`). Single source of truth for the margin and the
 * lenient-on-unknown semantics so both entry points agree.
 *
 * Returns `true` (the candidate fits) when:
 *  - `requiredTokens <= 0` (fresh thread / no recorded usage), OR
 *  - the candidate window is unknown (`undefined` / `<= 0`) -- the window cache
 *    populates lazily and refusing on a cache miss would block routing to
 *    never-profiled models; the actual LLM call surfaces a clearer error if the
 *    window really is too small, OR
 *  - the destination is at least as large as the known current window, OR
 *  - a smaller destination holds the thread with the estimate-error cushion.
 *
 * Returns `false` only when a KNOWN smaller window can't hold the current thread.
 *
 * An equal-or-larger destination is never refused, even when the thread already
 * exceeds both windows. Refusing there would strand the session on a model that
 * fits it no better, which is the deadlock a 199k thread hit on 2026-08-03:
 * the switch was rejected, so compaction kept running against the old (smaller)
 * window it was trying to escape. The destination's own compaction boundary
 * owns growth on arrival -- the same reasoning that exempts the active
 * candidate in `model-fallback.ts`.
 */
export function candidateModelFitsThread(params: {
  requiredTokens: number;
  candidateContextWindow: number | undefined;
  currentContextWindow?: number | undefined;
  /**
   * Only meaningful when `currentContextWindow` is unknown. Manual switches set
   * it so an unknown window does not masquerade as a downsize; fallback
   * ordering leaves it unset to keep deferring tight candidates.
   */
  lenientOnUnknownCurrentWindow?: boolean;
}): boolean {
  const required = params.requiredTokens;
  if (required <= 0) return true;
  const ctx = params.candidateContextWindow ?? 0;
  if (ctx <= 0) return true;
  const currentContextWindow = params.currentContextWindow ?? 0;
  if (currentContextWindow <= 0) {
    // Unknown current window: we cannot tell whether this is a downsize.
    //
    // The two callers want opposite things here, so this is a choice, not a
    // default. Fallback ORDERING wants the cushion: deferring a tight candidate
    // so a roomier one runs first is useful, and deferral is not refusal -- the
    // deferred pass admits on physical fit if nothing else fits.
    //
    // A manual switch wants leniency: the operator picked this model, and
    // guessing "downsize" refuses the model the thread already runs on. Live
    // 2026-08-04: a 191,646-token thread on its own 200k model was refused,
    // because 191,646 * 1.05 exceeds 200,000.
    return params.lenientOnUnknownCurrentWindow === true
      ? required < ctx
      : required * MODEL_FIT_DOWNSIZE_MARGIN < ctx;
  }
  if (ctx >= currentContextWindow) {
    return true;
  }
  return required * MODEL_FIT_DOWNSIZE_MARGIN < ctx;
}

/**
 * Compact "window can't hold thread" fragment for failover skip logs/summaries,
 * e.g. `context window 128k can't hold this thread (~180k tokens)`. Keeps token
 * formatting centralized with the refusal message.
 */
export function formatContextFit(requiredTokens: number, candidateContextWindow: number): string {
  const window = candidateContextWindow > 0 ? formatTokenCount(candidateContextWindow) : "unknown";
  return `context window ${window} can't hold this thread (~${formatTokenCount(requiredTokens)} tokens)`;
}

/**
 * Decide whether a session can safely switch to a candidate model.
 *
 * ADMISSION, not ordering. The two have different evidence bars, and this is
 * the strict one: a refusal is only permitted against an exact measurement
 * taken inside the candidate's own tokenizer family. A wrong ordering costs
 * one retry; a wrong refusal strands the operator on the model they were
 * trying to leave, which is the failure this guard produced twice on
 * 2026-08-03/04.
 *
 * So the size comes from `resolveThreadSize`, and anything short of `measured`
 * admits. That covers a fresh thread, a session whose snapshot predates
 * provenance, a snapshot that is only a derived bound, and -- the case this
 * exists for -- a measurement taken on a model that counts tokens differently.
 * A Sonnet 5 measurement says nothing about Haiku 4.5, so it may not refuse
 * one: the stored 288,090 exceeded Haiku's 200,000 window while Haiku itself
 * would have measured roughly 199k and fit.
 *
 * Where the size IS measured, the existing numeric rule is unchanged, including
 * its lenient handling of unknown windows: the cache populates lazily and
 * refusing on first touch would block switches to never-used-before models.
 *
 * When admission passes on weak evidence the caller still learns why, through
 * `threadSize` on the result. A genuinely oversized thread is caught by the
 * provider and recovered by demand-driven compaction, which is the designed
 * remedy rather than a regression.
 */
export function assertSessionFitsCandidateModel(params: {
  entry: SessionEntry;
  candidateProvider: string;
  candidateModel: string;
  candidateContextWindow: number | undefined;
  currentContextWindow?: number | undefined;
}): ModelFitResult {
  const threadSize = resolveThreadSize({
    measurement: resolveSessionThreadMeasurement(params.entry),
    target: { provider: params.candidateProvider, model: params.candidateModel },
  });
  const required = admissionTokens(threadSize);
  if (required === undefined) {
    return { ok: true, threadSize };
  }
  const ctx = params.candidateContextWindow ?? 0;
  if (
    candidateModelFitsThread({
      requiredTokens: required,
      candidateContextWindow: ctx,
      currentContextWindow: params.currentContextWindow,
      lenientOnUnknownCurrentWindow: true,
    })
  ) {
    return { ok: true, threadSize };
  }
  return {
    ok: false,
    refusal: {
      kind: "MODEL_TOO_SMALL",
      candidate: `${params.candidateProvider}/${params.candidateModel}`,
      candidateContextWindow: ctx,
      required,
    },
  };
}

/** Compact token count for refusal messages: "180k", "1.2M", or "~0". */
function formatTokenCount(n: number): string {
  if (n <= 0) return "~0";
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1).replace(/\.0$/, "")}M`;
  }
  return `${Math.round(n / 1000)}k`;
}

/**
 * Human-readable system-event line for a refusal. Surfaced into the chat
 * transcript so the user sees why the switch was declined without an opaque
 * "model switch failed" toast.
 */
export function formatModelFitRefusal(refusal: ModelFitRefusal): string {
  const window =
    refusal.candidateContextWindow > 0
      ? formatTokenCount(refusal.candidateContextWindow)
      : "unknown";
  const required = formatTokenCount(refusal.required);
  return `Can't switch to \`${refusal.candidate}\`: this thread is ~${required} tokens; that model's window is ${window}. Pick a model with a larger context window or compact the conversation first.`;
}
