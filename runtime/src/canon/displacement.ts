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
import { formatApproxDuration } from "./duration.js";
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
  | "not_allowed"
  /**
   * The chat is pinned to Player One AI (`player-one-provider/player-one-ai`) and this install no longer has it: its
   * plan went (own AI connected, a check found none). The pin is kept and serves again if the plan comes back.
   */
  | "plan_model_gone"
  /**
   * The chat is pinned to one of Player One Provider's own rows while a Player One AI plan holds a model, which the
   * provider then offers alone. The pin is kept and serves again when the plan goes.
   */
  | "plan_hides_model";

/** An account switched off in Arc, in the walk's and Simulate's words (Use in Arc, T-1206). */
export const NOT_USED_IN_ARC_PHRASE = "not used in Arc (switched off in its account window)";

/** The plan model's notice, before the model the chat now uses (A-1201-11). Its own name, never the real model's. */
const PLAYER_ONE_AI_GONE = "Player One AI is no longer on this install,";

/** Operator-intent reasons whose displacement is not news on a default chat. */
const SILENT_ON_DEFAULT: ReadonlySet<DisplacementReason> = new Set<DisplacementReason>([
  "operator_ignored",
  "model_ignored",
  "provider_disabled",
  "provider_switched_off",
  "account_not_routable",
  "model_not_routable",
  "not_used_in_arc",
]);

/** The operator's own decision (calm substitution framing), as opposed to a fault. */
export function isOperatorIntentDisplacement(reason: DisplacementReason): boolean {
  return (
    reason === "operator_ignored" ||
    reason === "model_ignored" ||
    reason === "provider_disabled" ||
    reason === "provider_switched_off" ||
    reason === "account_not_routable" ||
    reason === "model_not_routable" ||
    reason === "not_used_in_arc"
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
  /** Provider-qualified model ref, `<provider>/<model>`. */
  from: string;
  /** With `account_not_routable`: the model is allowed, but its account bills and was never allowed for chat. */
  needsOk?: boolean;
  /** With `plan_model_gone`: the model the chat now uses, `<provider>/<model>`. */
  to?: string;
}): string | undefined {
  if (params.reason === "account_not_routable" && params.needsOk) {
    return `You allowed ${params.from} for chat, but its account bills and was never allowed for chat, so it needs your OK first: Allow on Routing & Models → Chat & Rules`;
  }
  switch (params.reason) {
    case "operator_ignored":
    case "model_ignored":
      return `You've ignored ${params.from}`;
    case "provider_disabled":
    case "provider_switched_off":
      return `You've switched off the provider of ${params.from}`;
    case "account_not_routable":
      return `The accounts of ${params.from}'s provider are used for chat only when you pick them`;
    case "not_used_in_arc":
      return `The accounts of ${params.from}'s provider are not used in Arc (switched off in their account window)`;
    case "model_not_routable":
      return `You've switched ${params.from} off for chat`;
    case "plan_model_gone":
      return `${PLAYER_ONE_AI_GONE} so this chat now uses ${params.to ?? "the default model"}`;
    case "plan_hides_model":
      return `${params.from} is not offered while Player One AI is on this install, so this chat now uses ${params.to ?? "the default model"}`;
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
  /** Provider-qualified model ref, `<provider>/<model>`. */
  ref: string;
  outcome: TraceOutcome;
  reason?: TraceReason;
  /** Earliest recovery (epoch ms) when the reason is clocked: cooldowns. */
  until?: number;
  /** A measured detail for the reason, rendered in parentheses after the
   * phrase -- e.g. the context-fit measurement "context window 400k can't hold
   * this thread (~611k tokens)". Additive; renderers may ignore it. */
  note?: string;
  /** With `account_not_routable`: allowed by the operator, but its account bills and was never allowed for chat. */
  needsOk?: true;
};

/** The phrase for a held row (canon `needsOk`), after "Skipped <ref> — ". */
export const NEEDS_OK_TRACE_PHRASE =
  "needs your OK: you allowed it, but its account bills and was never allowed for chat";

/**
 * The plain-language phrase for a trace reason, as it reads after
 * "Tried <ref> — ". Lowercase fragment, no trailing stop; the sentence
 * composers add both. A clocked reason with a future `until` says how long
 * is left ("rate-limited, about 12 minutes to go") -- relative, so the text
 * is true in every time zone the card is read in.
 */
export function describeTraceReason(
  reason: TraceReason | undefined,
  opts?: { until?: number; now?: number; needsOk?: boolean },
): string {
  if (reason === "account_not_routable" && opts?.needsOk) {
    return NEEDS_OK_TRACE_PHRASE;
  }
  const remaining =
    opts?.until !== undefined && opts?.now !== undefined && opts.until > opts.now
      ? `, ${formatApproxDuration(opts.until - opts.now)} to go`
      : "";
  switch (reason) {
    case "provider_disabled":
    case "provider_switched_off":
      return "provider switched off by you";
    case "operator_ignored":
    case "model_ignored":
      return "ignored by you";
    case "account_not_routable":
      return "its accounts are used only when you pick them";
    case "not_used_in_arc":
      return NOT_USED_IN_ARC_PHRASE;
    case "model_not_routable":
      return "switched off for chat by you";
    case "account_removed":
      return "its account was removed";
    case "router_name":
      return "it names the router, not one of its accounts";
    case "flagged_unavailable":
    case "model_not_found":
      return "model not found";
    case "plan_model_gone":
      return "no longer on this install";
    case "plan_hides_model":
      return "not offered while Player One AI is on this install";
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
    // The vendor refuses the service, the sign-in is fine: reconnecting cannot help.
    case "suspended":
      return "suspended by the provider, the account owner can appeal";
    case "session_expired":
      return "session expired on every usable account, needs signing in again";
    case "no_usable_account":
      return "no usable account (switched off or cooling down)";
    // Ruling 27 again: every connected account was asked, so the plain reading
    // of one card line is true of all of them. Never "Codex" -- consumers know
    // openai-codex as the ChatGPT subscription (operator, 2026-09-14).
    case "model_unavailable_on_account":
      return "not included in any connected account's plan";
    case "gateway_restarting":
      return "this instance is restarting";
    case "invalid_config":
      return "this instance is misconfigured";
    case "own_fault":
      return "a fault in Arc itself";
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
      return "too large for its context window (compaction)";
    default:
      return "failed";
  }
}

/**
 * The same reason as a STANDALONE capitalised clause about the model that was
 * selected -- the operator's own form for this position ("Should be 'Selected
 * model ..'", 2026-08-21). `describeTraceReason` cannot serve here: its phrases
 * are written to follow "Tried <ref> — ", so several of them ("model not
 * found", "provider overloaded") do not read as a sentence about a subject.
 *
 * Two surfaces over ONE union, and the vocabulary test drives every member
 * through both, so a reason added to the walk cannot reach a card unworded.
 * `context_too_small` and the unknown default keep the exact bytes the card
 * used before this function existed.
 */
function describeSelectedModelReason(
  reason: TraceReason | undefined,
  opts?: { until?: number; now?: number; needsOk?: boolean },
): string {
  if (reason === "account_not_routable" && opts?.needsOk) {
    return "Selected model needs your OK: its account bills and was never allowed for chat";
  }
  const remaining =
    opts?.until !== undefined && opts?.now !== undefined && opts.until > opts.now
      ? `, ${formatApproxDuration(opts.until - opts.now)} to go`
      : "";
  switch (reason) {
    case "provider_disabled":
    case "provider_switched_off":
      return "Selected model's provider switched off by you";
    case "operator_ignored":
    case "model_ignored":
      return "Selected model ignored by you";
    case "account_not_routable":
      return "Selected model's accounts are used only when you pick them";
    case "not_used_in_arc":
      return "Selected model's accounts are not used in Arc (switched off in their account window)";
    case "model_not_routable":
      return "Selected model switched off for chat by you";
    case "account_removed":
      return "Selected model's account was removed";
    case "router_name":
      return "Selected model names the router, not one of its accounts";
    case "flagged_unavailable":
    case "model_not_found":
      return "Selected model not found";
    case "not_in_catalog":
      return "Selected model not in the model catalogue";
    case "plan_model_gone":
      return "Selected model is no longer on this install";
    case "plan_hides_model":
      return "Selected model is not offered while Player One AI is on this install";
    case "unparseable":
      return "Selected model reference invalid";
    case "provider_not_connected":
      return "Selected model's provider not connected";
    case "not_allowed":
      return "Selected model not allowed for this agent";
    case "auth":
      return "Selected model signed out on every usable account";
    case "auth_permanent":
      return "Selected model rejected on every usable account";
    case "suspended":
      return "Selected model's account is suspended by the provider";
    case "session_expired":
      return "Selected model's session expired on every usable account";
    case "no_usable_account":
      return "Selected model has no usable account";
    case "model_unavailable_on_account":
      return "Selected model is not included in any connected account's plan";
    case "gateway_restarting":
      return "This instance is restarting";
    case "invalid_config":
      return "This instance is misconfigured";
    case "own_fault":
      return "Arc couldn't finish this message";
    case "billing":
      return "Selected model has a billing problem on the account";
    case "rate_limit":
      return `Selected model rate-limited${remaining}`;
    case "overloaded":
      return `Selected model's provider overloaded${remaining}`;
    case "timeout":
      return "Selected model timed out";
    case "format":
      return "Selected model rejected the request";
    case "context_too_small":
      return "Selected model context too small";
    default:
      return "Selected model unavailable";
  }
}

/**
 * The fallback card's HEADLINE reason -- the half after "Fallen back to
 * <served> — " -- for a displacement whose selected model was never dispatched.
 *
 * It reads the SAME row the Why-detail leads with (`rankErrors` puts the chosen
 * model's rows first, matched by ref), so the two lines cannot name different
 * causes. Live defect (operator, 2026-08-31, verbatim: "I always see 'model
 * context too small' as the error, but it's really just a failover"): the card
 * hard-coded "Selected model context too small" for every never-dispatched
 * displacement, because "nothing was dispatched" was read as "the primary was
 * deferred on context fit". True while the fit queue was the only pre-dispatch
 * skip; false once cooldown, capability and compile skips joined it, so a
 * rate-limited model announced a context-size problem while its own Why said
 * "rate-limited, about 23 days to go" (mai, session 073803f1).
 */
export function formatSelectedModelDisplacementReason(params: {
  steps: ReadonlyArray<TraceStep>;
  /** The model that was supposed to serve: the requested chain head. */
  chosenRef: string;
  now?: number;
}): string {
  const step = params.steps.find((candidate) => candidate.ref === params.chosenRef && candidate.outcome !== "served");
  const phrase = describeSelectedModelReason(step?.reason, {
    ...(step?.until !== undefined ? { until: step.until } : {}),
    ...(params.now !== undefined ? { now: params.now } : {}),
    ...(step?.needsOk ? { needsOk: true } : {}),
  });
  const note = step?.note?.trim();
  return note ? `${phrase} (${note})` : phrase;
}

/** One sentence per row, by outcome: "Skipped <ref> — <phrase>." (passed over
 * before dispatch: your setting, a compile drop, a cooldown, a capability),
 * "Tried <ref> — <phrase>." (dispatched and failed), "Serving from <ref>." */
export function formatTraceStep(step: TraceStep, opts?: { now?: number }): string {
  if (step.outcome === "served") {
    return `Serving from ${step.ref}.`;
  }
  const verb = step.outcome === "skipped" ? "Skipped" : "Tried";
  const phrase = describeTraceReason(step.reason, {
    until: step.until,
    now: opts?.now,
    needsOk: step.needsOk === true,
  });
  const note = step.note?.trim();
  return `${verb} ${step.ref} — ${phrase}${note ? ` (${note})` : ""}.`;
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
  | "compact"
  | "account"
  | "retry_shortly"
  | "fix_config"
  | "plan_includes"
  | "make_routable"
  | "make_model_routable"
  | "router_account"
  | "appeal";

const REMEDY_TEXT: Record<RemedyKey, string> = {
  add_fallback: "add a fallback under Routes so the chat can continue on another model",
  re_enable_provider: "re-enable the provider under Admin → Accounts & Pools",
  unignore: "unignore the model from its info panel",
  reconnect: "reconnect the account under Admin → Accounts & Pools",
  billing: "check the account's billing with the provider",
  wait: "wait for it to recover",
  fix_routing: "fix or replace the routing entry",
  connect_provider: "connect the provider under Admin → Accounts & Pools",
  allowed_model: "pick a model this agent is allowed to use",
  compact: "compact the conversation or start a new chat",
  account: "re-enable or reconnect an account under Admin → Accounts & Pools",
  retry_shortly: "wait for the restart to finish and send it again",
  fix_config: "ask an operator to fix this instance's configuration — no model or account is at fault",
  plan_includes: "pick another model, or connect an account whose plan includes this one",
  make_routable: "switch Chat on for an account of the provider, in its Used for panel under Admin → Accounts & Pools",
  make_model_routable: "switch the model on under Also used automatically, on Admin → Routing & Models → Chat & Rules",
  router_account: "choose the model on one of the router's accounts, on Admin → Routing & Models → Chat & Rules",
  appeal: "pick another model; the account owner can appeal the suspension with the provider",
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
    case "suspended":
      return "appeal";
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
    case "no_usable_account":
      return "account";
    case "model_unavailable_on_account":
      return "plan_includes";
    case "account_not_routable":
      return "make_routable";
    case "not_used_in_arc":
      return "account";
    case "model_not_routable":
      return "make_model_routable";
    case "account_removed":
      return "fix_routing";
    case "router_name":
      return "router_account";
    case "gateway_restarting":
      return "retry_shortly";
    case "invalid_config":
      return "fix_config";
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
 * The one sentence for "the whole walk failed and nothing served". Owned here
 * because three surfaces say it: the terminal explainer's headline and lead,
 * the no-served branch of a displacement, and the terminal failure card's
 * title (`agents/model-fallback-failure.ts`). Without the stop, so a caller
 * that needs the sentence form adds one and a caller that needs a title does
 * not have to strip one.
 */
export const TERMINAL_WALK_HEADLINE = "No model could serve this turn";

/** One clause of the WHY: a model that did not serve, and its reason in plain words. */
export type DisplacementError = {
  ref: string;
  reason?: TraceReason;
  /** `${ref}: ${phrase}` -- ready to render, one line per model. */
  text: string;
  /** True when this row is a CAUSE of the displacement (the chosen model, or a
   * dispatched failure) rather than an incidental skip along the chain. */
  cause: boolean;
};

export type DisplacementExplanation = {
  /** The visible card line: "Fallen back to <served ref>." (or the terminal lead). */
  headline: string;
  /** WHY: ranked causes first, incidental skips after, each in plain words. */
  errors: DisplacementError[];
  /** TO WHAT: the chain in walk order, e.g. "a → b → c (serving)". */
  chain: string;
  /** What you can do, derived from the real failures (not incidental skips). */
  remedy: string;
  /** The whole explainer as one paragraph: lead, Why, To, stays, remedy. */
  why: string;
};

function plainClause(step: Pick<TraceStep, "ref" | "reason" | "until" | "note" | "needsOk">, now?: number): string {
  const phrase = describeTraceReason(step.reason, { until: step.until, now, needsOk: step.needsOk === true });
  const note = step.note?.trim();
  return `${step.ref}: ${phrase}${note ? ` — ${note}` : ""}`;
}

/**
 * Rank the non-served rows: the chosen model first (the pin / pick / chain
 * head that was SUPPOSED to serve), then dispatched failures, then incidental
 * skips -- each group in walk order. A chosen model that the walk never
 * recorded is still named (operator, 2026-08-21: the card blamed an incidental
 * catalogue skip because the model that actually failed left no row).
 */
function rankErrors(steps: ReadonlyArray<TraceStep>, chosenRef: string | undefined, now?: number): DisplacementError[] {
  const nonServed = steps.filter((step) => step.outcome !== "served");
  const chosen = chosenRef ? nonServed.filter((step) => step.ref === chosenRef) : [];
  const failed = nonServed.filter((step) => step.outcome === "failed" && !chosen.includes(step));
  const skipped = nonServed.filter((step) => !chosen.includes(step) && !failed.includes(step));
  const rows: DisplacementError[] = [];
  if (chosenRef && chosen.length === 0) {
    rows.push({
      ref: chosenRef,
      text: `${chosenRef}: could not serve (no reason recorded)`,
      cause: true,
    });
  }
  for (const step of chosen) {
    rows.push({ ref: step.ref, reason: step.reason, text: plainClause(step, now), cause: true });
  }
  for (const step of failed) {
    rows.push({ ref: step.ref, reason: step.reason, text: plainClause(step, now), cause: true });
  }
  for (const step of skipped) {
    rows.push({ ref: step.ref, reason: step.reason, text: plainClause(step, now), cause: false });
  }
  return rows;
}

function formatChain(steps: ReadonlyArray<TraceStep>): string {
  return steps.map((step) => (step.outcome === "served" ? `${step.ref} (serving)` : step.ref)).join(" → ");
}

function remedyFromErrors(errors: ReadonlyArray<DisplacementError>, opts?: { addFallback?: boolean }): string {
  const causes = errors.filter((error) => error.cause);
  const source = causes.length > 0 ? causes : errors;
  return formatDisplacementRemedy(
    source.map((error) => error.reason),
    opts,
  );
}

/**
 * The explainer for a displacement that SERVED (operator, 2026-08-21, verbatim:
 * "it should simply say 'fallen back to the model' and the explain should be a
 * combination of the errors"; structure "why: compaction / to what: model
 * chain"). Capitalised sentences, full stops; renderers print verbatim.
 */
export function explainDisplacement(params: {
  selection: DisplacementSelection | "runtime";
  /** The model that was supposed to serve: the pin / pick / requested chain head. */
  chosenRef?: string;
  /** Pinned only: the pin survives the bypass (default) or was cleared. */
  pinKept?: boolean;
  steps: ReadonlyArray<TraceStep>;
  now?: number;
}): DisplacementExplanation {
  const served = params.steps.find((step) => step.outcome === "served");
  const errors = rankErrors(params.steps, params.chosenRef, params.now);
  const chain = formatChain(params.steps);
  const remedy = remedyFromErrors(errors);
  const headline = served ? `Fallen back to ${served.ref}.` : `${TERMINAL_WALK_HEADLINE}.`;
  const sentences: string[] = [];
  if (params.selection === "pinned" && params.chosenRef) {
    sentences.push(`You pinned ${params.chosenRef}.`);
  } else if (params.selection === "explicit" && params.chosenRef) {
    sentences.push(`You picked ${params.chosenRef} for this turn.`);
  }
  if (errors.length > 0) {
    sentences.push(`Why: ${errors.map((error) => error.text).join("; ")}.`);
  }
  sentences.push(`To: ${chain}.`);
  if (params.selection === "pinned" && params.chosenRef) {
    sentences.push(
      params.pinKept === false
        ? `The pin to ${params.chosenRef} has been cleared; the chat now follows the default.`
        : `The chat stays pinned to ${params.chosenRef}; it serves again as soon as that changes.`,
    );
  }
  sentences.push(remedy);
  return { headline, errors, chain, remedy, why: sentences.join(" ") };
}

/** Thin wrapper kept for callers that only want the paragraph. */
export function formatDisplacementWhy(params: Parameters<typeof explainDisplacement>[0]): string {
  return explainDisplacement(params).why;
}

/**
 * Route-compile drops as explainer trace rows, in chain order (the walk's
 * first leg). Shared by the web chat path (`commands/agent.ts`) and the
 * channel auto-reply path (`auto-reply/reply/get-reply-run.ts`,
 * `agent-runner-utils.ts`, `followup-runner.ts`).
 */
export function routeDroppedTraceSteps(
  dropped: ReadonlyArray<{ ref: string; reason: TraceStep["reason"]; needsOk?: true }> | undefined,
  normalizeRef?: (ref: string) => string,
): TraceStep[] {
  return (dropped ?? []).map((entry) => ({
    ref: normalizeRef ? normalizeRef(entry.ref) : entry.ref,
    outcome: "skipped" as const,
    ...(entry.reason ? { reason: entry.reason } : {}),
    ...(entry.needsOk ? { needsOk: true as const } : {}),
  }));
}

/**
 * The channel fallback notice (`auto-reply/fallback-state.ts`), composed from
 * the same `explainDisplacement` output the web chat card renders so channels
 * and the web card say one thing.
 */
export function formatFallbackNotice(params: {
  chosenRef: string;
  activeRef: string;
  steps: ReadonlyArray<TraceStep>;
  now?: number;
}): string | null {
  if (params.chosenRef === params.activeRef) {
    return null;
  }
  const hasServed = params.steps.some((step) => step.outcome === "served");
  const steps: ReadonlyArray<TraceStep> = hasServed
    ? params.steps
    : [...params.steps, { ref: params.activeRef, outcome: "served" }];
  const explained = explainDisplacement({
    selection: "runtime",
    chosenRef: params.chosenRef,
    steps,
    now: params.now,
  });
  return `↪️ ${explained.headline} ${explained.why}`;
}

/**
 * The explainer for the TERMINAL walk: nothing served. Same WHY / TO shape; the
 * lead says so, and -- when the walk ran with zero configured fallbacks -- the
 * remedy leads with adding one.
 */
export function explainTerminalWalk(params: {
  steps: ReadonlyArray<TraceStep>;
  /** The model that was supposed to serve, if known. */
  chosenRef?: string;
  /** False when the chain had no fallback beyond its primary. */
  fallbackConfigured?: boolean;
  now?: number;
}): DisplacementExplanation {
  const errors = rankErrors(params.steps, params.chosenRef, params.now);
  const chain = params.steps.length > 0 ? `${formatChain(params.steps)} (none served)` : "(nothing tried)";
  const remedy = remedyFromErrors(errors, { addFallback: params.fallbackConfigured === false });
  const sentences: string[] = [`${TERMINAL_WALK_HEADLINE}.`];
  if (errors.length > 0) {
    sentences.push(`Why: ${errors.map((error) => error.text).join("; ")}.`);
  }
  sentences.push(`To: ${chain}.`);
  if (params.fallbackConfigured === false) {
    sentences.push("No fallback is configured under Routes, so the chat stopped there.");
  }
  sentences.push(remedy);
  return {
    headline: `${TERMINAL_WALK_HEADLINE}.`,
    errors,
    chain,
    remedy,
    why: sentences.join(" "),
  };
}

/** Thin wrapper kept for callers that only want the paragraph. */
export function formatTerminalWalkWhy(params: Parameters<typeof explainTerminalWalk>[0]): string {
  return explainTerminalWalk(params).why;
}

/** The one sentence every refused switch adds after its refusal text. */
export const REFUSAL_STAYS_SENTENCE = "The chat stays on its current model.";

// ---------------------------------------------------------------------------
// Context-overflow notices (operator, 2026-08-21: "make that a more customer
// friendly explanation"). One owner for the sentences a chat user reads when a
// turn cannot fit the model: the impossible-fit result, the generic overflow
// line, and the channel recovery line. Raw reason codes ride in the result's
// `kind` slot, never in these sentences.
//
// The "Context overflow:" lead is load-bearing: `isContextOverflowError`
// recognises our own notices by it on every reply surface (webchat, channels,
// CLI), so it stays on the generic and impossible-fit sentences.

export type ImpossibleFitReason = "base_prompt_exceeds_model_window" | "newest_turn_exceeds_model_window";

/** "16k", "1.2M", "900": the short token figure the operator's vocabulary uses. */
function formatTokensShort(value: number): string {
  if (!Number.isFinite(value) || value <= 0) {
    return "";
  }
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (value >= 1_000) {
    return `${Math.round(value / 1_000)}k`;
  }
  return String(Math.round(value));
}

/**
 * The impossible-fit notice: the chat cannot fit the model at all, so no
 * compaction or retry will help. Names the model in plain words, gives the
 * measurement when known, and says what to do. Leads with "Context overflow:"
 * so the overflow detectors still recognise it (see above).
 */
export function formatImpossibleFitNotice(params: {
  /** Friendly model name when known, else the provider/model ref. */
  modelLabel: string;
  reason: ImpossibleFitReason;
  contextWindowTokens?: number;
  promptTokens?: number;
}): string {
  const model = params.modelLabel.trim() || "the model";
  const window = params.contextWindowTokens ? formatTokensShort(params.contextWindowTokens) : "";
  const size = params.promptTokens ? formatTokensShort(params.promptTokens) : "";
  const windowText = window ? `its context window (${window})` : "its context window";
  const sizeText = size ? ` (~${size} tokens)` : "";
  if (params.reason === "newest_turn_exceeds_model_window") {
    return (
      `Context overflow: this chat is too large for ${model}: ${windowText} can't hold the ` +
      `latest message and its replies${sizeText} whole, so compacting can't help. ` +
      "Start a new chat, remove the large message, or pick a model with a bigger window."
    );
  }
  return (
    `Context overflow: this chat is too large for ${model}: ${windowText} can't hold the ` +
    `conversation${sizeText}, and compacting can't make it fit. ` +
    "Start a new chat or pick a model with a bigger window."
  );
}

/** The generic overflow line when nothing more specific is known. */
export const CONTEXT_OVERFLOW_NOTICE =
  "Context overflow: this chat is too large for the model's context window. " +
  "Start a new chat, compact this one, or pick a model with a bigger window.";

/** Channel reply when automatic recovery from an overflow failed but the thread was kept. */
export const CONTEXT_RECOVERY_PRESERVED_NOTICE =
  "⚠️ This chat is too large for the model and could not be compacted automatically. " +
  "Your conversation is preserved: try /compact, start a new chat, or switch to a model with a larger context window.";
