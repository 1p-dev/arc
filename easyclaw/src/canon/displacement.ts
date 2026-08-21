/**
 * Displacement notices: when the run serves a model OTHER than the one the
 * selection named, is that news, and what does the card say?
 *
 * Ruling 25 (operator, 2026-08-20, verbatim): "no, we dont need to see
 * ignored models in general (hence ignored)" then "yes, unless you pinned it".
 *
 * - A chain resolving past an operator-IGNORED model on a DEFAULT (inherited)
 *   selection is SILENT: the operator's own ignore is never news.
 * - The card shows only when the chat is PINNED to (or the user EXPLICITLY
 *   picked) the displaced model and is not getting it, and then it shows on
 *   every turn until they change the model (ruling 24's logic).
 * - Everything else -- faults, a switched-off provider, an allowlist or
 *   catalogue refusal -- keeps today's behaviour.
 *
 * The decision lives at EMISSION (commands/agent.ts), the one place that knows
 * both why the selection was routed around and what kind of selection it was;
 * the render side reads nothing it cannot see in the event. The second line of
 * the card is owned HERE as a complete sentence (`detail`) so no surface ever
 * composes prose from a cause code again: "you've ignored X" printed for a
 * switched-off provider was exactly that defect (2026-08-20 evening).
 *
 * `SILENT_ON_DEFAULT` is the parametric part. Generalised the same evening
 * (operator, verbatim): "yes, i agree: 'silence operator-caused displacement on
 * default chats (provider-off joins ignore), keep the cards for pinned chats
 * and real faults, and give those the explainer.'" -- so a switched-off
 * provider is as silent as an ignore on a default selection.
 */

import type { RouteDroppedModel } from "../agents/routing/router.js";
import type { FailoverReason } from "./reason-policy.js";

/** How the displaced model came to be the selection. */
export type DisplacementSelection = "default" | "pinned" | "explicit";

/**
 * WHY the selection is being routed around: every route-compile drop reason,
 * plus the run-primary refusals that displace a pin.
 */
export type DisplacementReason =
  | RouteDroppedModel["reason"]
  | "provider_switched_off"
  | "model_ignored"
  | "not_allowed";

/** Operator-intent reasons whose displacement is not news on a default chat. */
const SILENT_ON_DEFAULT: ReadonlySet<DisplacementReason> = new Set<DisplacementReason>([
  "operator_ignored",
  "model_ignored",
  "provider_disabled",
  "provider_switched_off",
]);

/** The operator's own decision (calm substitution framing), as opposed to a fault. */
export function isOperatorIntentDisplacement(reason: DisplacementReason): boolean {
  return (
    reason === "operator_ignored" ||
    reason === "model_ignored" ||
    reason === "provider_disabled" ||
    reason === "provider_switched_off"
  );
}

/** Ruling 25 in one predicate: is routing around this selection news? */
export function shouldAnnounceDisplacement(params: {
  reason: DisplacementReason;
  selection: DisplacementSelection;
}): boolean {
  if (params.selection !== "default") {
    return true;
  }
  return !SILENT_ON_DEFAULT.has(params.reason);
}

/**
 * The card's second line for an operator-intent displacement: a COMPLETE,
 * capitalised sentence naming the model, no trailing full stop (the transcript
 * text adds its own). Undefined for faults, which keep the recovery framing.
 */
export function formatDisplacementDetail(params: {
  reason: DisplacementReason;
  /** Provider-qualified model ref, e.g. `openai-codex/gpt-5.6-terra`. */
  from: string;
}): string | undefined {
  switch (params.reason) {
    case "operator_ignored":
    case "model_ignored":
      return `You've ignored ${params.from}`;
    case "provider_disabled":
    case "provider_switched_off":
      return `You've switched off the provider of ${params.from}`;
    default:
      return undefined;
  }
}
// ---------------------------------------------------------------------------
// The explainer: the turn's real decision walk, and what you can do about it
// (operator, 2026-08-20 evening: "keep the cards for pinned chats and real
// faults, and give those the explainer"; "yes make the new feature too" -- the
// full per-turn multi-candidate trace ships with it). ONE composer, so the
// chat card, the agent's models tool and the CLI say the same thing from the
// same rows; no surface composes prose from a cause code.
// ---------------------------------------------------------------------------

/** Every reason a candidate can be passed over: route-compile drops and
 * run-primary refusals (operator intent or configuration) plus the failover
 * vocabulary the fallback walk classifies dispatch failures into. */
export type TraceReason = DisplacementReason | FailoverReason;

export type TraceOutcome = "skipped" | "failed" | "served";

/** One row of the walk, in decision order. `skipped` = never dispatched
 * (compile drop, refusal, cooldown, capability); `failed` = dispatched and
 * failed; `served` = the candidate that answered (always last, no reason). */
export type TraceStep = {
  /** Provider-qualified model ref, e.g. `openai-codex/gpt-5.6-terra`. */
  ref: string;
  outcome: TraceOutcome;
  reason?: TraceReason;
  /** Earliest recovery (epoch ms) when the reason is clocked: cooldowns. */
  until?: number;
};

function formatRoughDuration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) {
    return "under a minute";
  }
  if (minutes < 60) {
    return minutes === 1 ? "about a minute" : `about ${minutes} minutes`;
  }
  const hours = Math.round(minutes / 60);
  return hours === 1 ? "about an hour" : `about ${hours} hours`;
}

/**
 * The plain-language phrase for a trace reason, as it reads after
 * "Tried <ref> — ". Lowercase fragment, no trailing stop; the sentence
 * composers add both. A clocked reason with a future `until` says how long
 * is left ("rate-limited, about 12 minutes to go") -- relative, so the text
 * is true in every time zone the card is read in.
 */
export function describeTraceReason(
  reason: TraceReason | undefined,
  opts?: { until?: number; now?: number },
): string {
  const remaining =
    opts?.until !== undefined && opts?.now !== undefined && opts.until > opts.now
      ? `, ${formatRoughDuration(opts.until - opts.now)} to go`
      : "";
  switch (reason) {
    case "provider_disabled":
    case "provider_switched_off":
      return "provider switched off by you";
    case "operator_ignored":
    case "model_ignored":
      return "ignored by you";
    case "flagged_unavailable":
    case "model_not_found":
      return "model not found";
    case "not_in_catalog":
      return "not in the model catalogue";
    case "unparseable":
      return "invalid model reference";
    case "provider_not_connected":
      return "provider not connected";
    case "not_allowed":
      return "not allowed for this agent";
    // Ruling 27: every usable account is tried before a model is left, so an
    // auth-class reason at the model level speaks for all of them.
    case "auth":
      return "signed out on every usable account, needs reconnecting";
    case "auth_permanent":
      return "every usable account was rejected, needs reconnecting";
    case "session_expired":
      return "session expired on every usable account, needs signing in again";
    case "billing":
      return "billing problem on the account";
    case "rate_limit":
      return `rate-limited${remaining}`;
    case "overloaded":
      return `provider overloaded${remaining}`;
    case "timeout":
      return "timed out";
    case "format":
      return "request rejected by the provider";
    case "context_too_small":
      return "context window too small for this conversation";
    default:
      return "failed";
  }
}

/** One sentence per row, by outcome: "Skipped <ref> — <phrase>." (passed over
 * before dispatch: your setting, a compile drop, a cooldown, a capability),
 * "Tried <ref> — <phrase>." (dispatched and failed), "Serving from <ref>." */
export function formatTraceStep(step: TraceStep, opts?: { now?: number }): string {
  if (step.outcome === "served") {
    return `Serving from ${step.ref}.`;
  }
  const verb = step.outcome === "skipped" ? "Skipped" : "Tried";
  return `${verb} ${step.ref} — ${describeTraceReason(step.reason, { until: step.until, now: opts?.now })}.`;
}

type RemedyKey =
  | "add_fallback"
  | "re_enable_provider"
  | "unignore"
  | "reconnect"
  | "billing"
  | "wait"
  | "fix_routing"
  | "connect_provider"
  | "allowed_model"
  | "compact";

const REMEDY_TEXT: Record<RemedyKey, string> = {
  add_fallback: "add a fallback under Routes so the chat can continue on another model",
  re_enable_provider: "re-enable the provider under Settings → Providers",
  unignore: "unignore the model from its info panel",
  reconnect: "reconnect the account under Settings → Providers",
  billing: "check the account's billing with the provider",
  wait: "wait for it to recover",
  fix_routing: "fix or replace the routing entry",
  connect_provider: "connect the provider under Settings → Providers",
  allowed_model: "pick a model this agent is allowed to use",
  compact: "compact the conversation or start a new chat",
};

function remedyFor(reason: TraceReason | undefined): RemedyKey | undefined {
  switch (reason) {
    case "provider_disabled":
    case "provider_switched_off":
      return "re_enable_provider";
    case "operator_ignored":
    case "model_ignored":
      return "unignore";
    case "auth":
    case "auth_permanent":
    case "session_expired":
      return "reconnect";
    case "billing":
      return "billing";
    case "rate_limit":
    case "overloaded":
    case "timeout":
      return "wait";
    case "flagged_unavailable":
    case "model_not_found":
    case "not_in_catalog":
    case "unparseable":
      return "fix_routing";
    case "provider_not_connected":
      return "connect_provider";
    case "not_allowed":
      return "allowed_model";
    case "context_too_small":
      return "compact";
    default:
      return undefined;
  }
}

/**
 * The what-you-can-do sentence, keyed to the reasons in the walk, each remedy
 * once, in walk order, always ending with the universal way out.
 */
export function formatDisplacementRemedy(
  reasons: ReadonlyArray<TraceReason | undefined>,
  opts?: {
    /** The walk ran with no configured fallback: the first remedy is to add one. */
    addFallback?: boolean;
  },
): string {
  const keys: RemedyKey[] = opts?.addFallback ? ["add_fallback"] : [];
  for (const reason of reasons) {
    const key = remedyFor(reason);
    if (key && !keys.includes(key)) {
      keys.push(key);
    }
  }
  const parts = [...keys.map((key) => REMEDY_TEXT[key]), "pick another model"];
  return `What you can do: ${parts.join(", or ")}.`;
}

/**
 * The explainer, complete: where the selection came from, the walk, what
 * serves, what stays, what you can do. Capitalised sentences, full stops; the
 * renderer prints it verbatim.
 */
export function formatDisplacementWhy(params: {
  selection: DisplacementSelection | "runtime";
  /** The model the user pinned or explicitly picked (selection pinned/explicit). */
  chosenRef?: string;
  /** Pinned only: the pin survives the bypass (operator intent: provider off,
   * ignored -- ruling 24) or was cleared (it can never serve here: not allowed,
   * not in the catalogue). Default true. */
  pinKept?: boolean;
  steps: ReadonlyArray<TraceStep>;
  now?: number;
}): string {
  const sentences: string[] = [];
  if (params.selection === "pinned" && params.chosenRef) {
    sentences.push(`You pinned ${params.chosenRef}.`);
  } else if (params.selection === "explicit" && params.chosenRef) {
    sentences.push(`You picked ${params.chosenRef} for this turn.`);
  }
  for (const step of params.steps) {
    sentences.push(formatTraceStep(step, { now: params.now }));
  }
  if (params.selection === "pinned" && params.chosenRef) {
    sentences.push(
      params.pinKept === false
        ? `The pin to ${params.chosenRef} has been cleared; the chat now follows the default.`
        : `The chat stays pinned to ${params.chosenRef}; it serves again as soon as that changes.`,
    );
  }
  sentences.push(
    formatDisplacementRemedy(
      params.steps.filter((step) => step.outcome !== "served").map((step) => step.reason),
    ),
  );
  return sentences.join(" ");
}

/**
 * The explainer for the TERMINAL walk: nothing served. The same rows and
 * phrases as a displacement, with no "Serving from" line, a plain first
 * sentence, and -- when the walk ran with zero configured fallbacks, which is
 * the operator's own instance tonight -- the remedy leads with adding one.
 */
export function formatTerminalWalkWhy(params: {
  steps: ReadonlyArray<TraceStep>;
  /** False when the chain had no fallback beyond its primary. */
  fallbackConfigured?: boolean;
  now?: number;
}): string {
  const sentences: string[] = ["No model could serve this turn."];
  for (const step of params.steps) {
    if (step.outcome !== "served") {
      sentences.push(formatTraceStep(step, { now: params.now }));
    }
  }
  if (params.fallbackConfigured === false) {
    sentences.push("No fallback is configured under Routes, so the chat stopped there.");
  }
  sentences.push(
    formatDisplacementRemedy(
      params.steps.filter((step) => step.outcome !== "served").map((step) => step.reason),
      { addFallback: params.fallbackConfigured === false },
    ),
  );
  return sentences.join(" ");
}

/** The one sentence every refused switch adds after its refusal text. */
export const REFUSAL_STAYS_SENTENCE = "The chat stays on its current model.";
