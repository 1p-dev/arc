/**
 * One line for each model decision (routable model lists, production sweep,
 * phase 1, step 1.4; private-repo/1p/plans/routable-model-lists/sections/06-production-sweep.md):
 * the model a run starts on and what decided it, so "why did it use X?" has an
 * answer in the log. Auto's own choice keeps its line (`auto-route-decision`,
 * agents/auto-model/precedence.ts) and the fallback walk keeps
 * `model_fallback_decision`; these are the decisions that logged nothing.
 *
 * One field builder serves the three chat-family paths (a turn through the
 * agent command, a turn through the reply pipeline, a scheduled job's first
 * model), so the three lines agree. Routing metadata only: ids, model keys,
 * reasons. An account is logged as its redacted id, never its name.
 */

import { redactIdentifier } from "../../logging/redact-identifier.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { createTaggedLogger, type LogFields, type TaggedLogger } from "../../logging/tagged-log.js";
import type { PluginLogger } from "../../plugins/types.js";
import type { KindOrder, ListedKind } from "./kind-resolver.js";
import type { ResolvedRoute } from "./router.js";

/** The `evt` of the line a chat-family run logs for the model it starts on. */
export const MODEL_ROUTE_DECISION_EVT = "model-route-decision";
/** The `evt` of the line a call of another kind logs for the order it tries. */
export const KIND_ROUTE_DECISION_EVT = "kind-route-decision";
/** The `evt` of the line logged when a chat's pin on a per-token key moves to a subscription. */
export const PIN_MOVED_TO_PLAN_EVT = "pin-moved-to-plan";
export const PIN_RETURNED_FROM_PLAN_EVT = "pin-returned-from-plan";
/** A scheduled job that no longer takes `subagents.model` (Frank, 2026-11-16), once per job per process. */
export const JOB_SUBAGENTS_MODEL_IGNORED_EVT = "job-subagents-model-ignored";

/** Which path ran the decision: the agent command (web chats, workers, teammates), the reply pipeline (messaging channels, chat.send), or a scheduled job. */
export type ModelDecisionPath = "turn" | "channel" | "job";

/**
 * What decided the model a run starts on. `pin` is the chat's own model, with
 * `pinBy` saying who pinned it; `route` is the router's answer, with its tier
 * in `route=`. The rest are each path's own levels above the router.
 */
export type ModelDecidedBy =
  /** A model the caller named for this run alone. */
  | "caller"
  | "pin"
  /** A route that targets live voice, which passes over the chat's pin for a voice turn. */
  | "voice-route"
  /** A channel's model override (`channels.modelByChannel`), with nothing pinned. */
  | "channel-override"
  /** The heartbeat's own model. */
  | "heartbeat"
  /** A scheduled job's own pin: the model named on the job, the Gmail hook's model for that hook's runs, or a pin on the job's own session. */
  | "job-pin"
  /** The pin of the chat a scheduled job was aimed at, which the job has none of its own to put before. */
  | "chat-pin"
  | "route";

export type ModelPinnedBy = "you" | "agent" | "auto";

let baseForTest: PluginLogger | undefined;
let logger: TaggedLogger | undefined;

function decisionLogger(): TaggedLogger {
  logger ??= createTaggedLogger(baseForTest ?? createSubsystemLogger("model-router"), "model-route");
  return logger;
}

/** `reason:count` pairs in first-seen order, for the rows a decision passed over. */
function reasonCounts(reasons: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const reason of reasons) {
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  return [...counts].map(([reason, count]) => `${reason}:${count}`).join(",");
}

function refKey(ref: { provider: string; model: string } | undefined): string | undefined {
  return ref ? `${ref.provider}/${ref.model}` : undefined;
}

export type ModelRouteDecision = {
  path: ModelDecisionPath;
  session?: string;
  agent?: string;
  run?: string;
  job?: string;
  /** The model the run starts on; undefined when nothing names one. */
  model: { provider: string; model: string } | undefined;
  by: ModelDecidedBy;
  /** Who pinned the chat's model, when `by` is `pin`. */
  pinBy?: ModelPinnedBy;
  /** The route the router resolved for the run, whether or not it decided. */
  route?: ResolvedRoute;
  /** A named account the run is held to (a chat's chosen account), as stored. */
  account?: string;
};

/**
 * The fields of a chat-family decision line: the model, what decided it, the
 * route's tier and rule (and the route's own model when something above it
 * decided), the named account, and how many configured rows the route passed
 * over, with each reason counted.
 */
export function modelRouteDecisionFields(input: ModelRouteDecision): LogFields {
  const route = input.route;
  const model = refKey(input.model);
  const routed = refKey(route?.primary);
  const dropped = route?.dropped ?? [];
  return {
    evt: MODEL_ROUTE_DECISION_EVT,
    ...(input.session ? { session: input.session } : {}),
    ...(input.run ? { run: input.run } : {}),
    ...(input.job ? { job: input.job } : {}),
    path: input.path,
    ...(input.agent ? { agent: input.agent } : {}),
    model: model ?? "none",
    by: input.by,
    ...((input.by === "pin" || input.by === "chat-pin") && input.pinBy ? { pinBy: input.pinBy } : {}),
    ...(route ? { route: route.source } : {}),
    ...(route?.matchedRuleId ? { rule: route.matchedRuleId } : {}),
    ...(route?.autoPick ? { autoPick: route.autoPick.ruleId ?? "default" } : {}),
    ...(route?.voiceSpecific ? { voice: "on" } : {}),
    ...(routed && routed !== model ? { routed } : {}),
    ...(input.account ? { account: redactIdentifier(input.account) } : {}),
    passed: dropped.length,
    ...(dropped.length > 0 ? { passedWhy: reasonCounts(dropped.map((row) => row.reason)) } : {}),
  };
}

/** Logs the model a chat-family run starts on, once per run, at info. */
export function logModelRouteDecision(input: ModelRouteDecision): void {
  decisionLogger().info(modelRouteDecisionFields(input));
}

/**
 * Logs the order a call of another kind tries: the first row, how many it has
 * and what it passed over. The resolver is pure and pages read it too, so the
 * line is logged by each kind's call path, not the resolver. A kind can be
 * called many times a turn (a decision per browser step, a search per query),
 * so an unchanged order logs again only after five minutes: the line marks
 * each change of what a kind runs on.
 */
export function logKindRouteDecision(
  kind: ListedKind,
  order: Pick<KindOrder, "candidates" | "passedOver">,
  ids: { session?: string; agent?: string } = {},
): void {
  const first = order.candidates[0]?.key ?? "none";
  const passedWhy = reasonCounts(order.passedOver.map((row) => row.drop));
  decisionLogger().infoDedup({
    evt: KIND_ROUTE_DECISION_EVT,
    ...(ids.session ? { session: ids.session } : {}),
    kind,
    ...(ids.agent ? { agent: ids.agent } : {}),
    first,
    candidates: order.candidates.length,
    passed: order.passedOver.length,
    ...(passedWhy ? { passedWhy } : {}),
    sig: `${kind}|${order.candidates.map((row) => row.key).join(",")}|${passedWhy}`,
  });
}

/**
 * Logs a chat's pin moved from a per-token key to a subscription serving the same model, once the move is stored. At
 * warn: the provider a person or a rule chose is no longer the one serving, so the line must stand out (T-01ba3cb8b672).
 */
export function logPinMovedToPlan(params: {
  session: string;
  from: { provider: string; model: string };
  to: { provider: string; model: string };
}): void {
  decisionLogger().warn(
    {
      evt: PIN_MOVED_TO_PLAN_EVT,
      session: params.session,
      from: refKey(params.from),
      to: refKey(params.to),
    },
    "the operator's provider order puts that subscription first",
  );
}

/**
 * Logs a moved pin sent back to the row it was picked as, once stored: no account of the plan is on the routing list
 * for chat any more (T-01ba3cb8b672). At warn, as the move is.
 */
export function logPinReturnedFromPlan(params: {
  session: string;
  from: { provider: string; model: string };
  to: { provider: string; model: string };
}): void {
  decisionLogger().warn(
    {
      evt: PIN_RETURNED_FROM_PLAN_EVT,
      session: params.session,
      from: refKey(params.from),
      to: refKey(params.to),
    },
    "no account of the plan is on the routing list for chat",
  );
}

const jobsToldSubagentsModelIgnored = new Set<string>();

/**
 * Logs, once per job per process, that a scheduled job ran on its route while
 * `subagents.model` is set: until 2026-11-16 that setting chose a job's model
 * when nothing on the job or its session did, so this says why a nightly
 * model changed. Bounded by the number of jobs.
 */
export function logJobIgnoresSubagentsModel(params: { job: string; agent: string; setting: string }): void {
  if (jobsToldSubagentsModelIgnored.has(params.job)) {
    return;
  }
  jobsToldSubagentsModelIgnored.add(params.job);
  decisionLogger().info(
    {
      evt: JOB_SUBAGENTS_MODEL_IGNORED_EVT,
      job: params.job,
      agent: params.agent,
      setting: params.setting,
    },
    "subagents.model is for an agent's sub-agents; a scheduled job runs on its agent's models or a rule for scheduled jobs",
  );
}

export const __testing = {
  /** Sends every decision line to `base` until reset with undefined; a fresh logger, so dedup starts empty. */
  setBaseForTest(base: PluginLogger | undefined): void {
    baseForTest = base;
    logger = undefined;
    jobsToldSubagentsModelIgnored.clear();
  },
};
