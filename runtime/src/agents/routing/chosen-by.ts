/**
 * What chose a chat's model, as the chat's model chip says it (the production
 * sweep, phase 1: private-repo/1p/plans/routable-model-lists/sections/06-production-sweep.md).
 * Read from the runtime's own records, never worked out in the browser: the
 * session entry's pin, its actor and Auto's record for a pinned chat, and the
 * route the router resolved for one that follows routing. The UI's words for
 * each are in ui/src/lib/modelChosenBy.ts, pinned to this list by a parity test.
 */

import type { ModelRule, SessionEntry } from "../../config/sessions/types.js";
import type { RoutingPredicate, RoutingRule } from "../../config/types.model-routing.js";
import { readModelRule } from "../../sessions/model-initiated-by.js";
import type { ResolvedRoute } from "./router.js";

/** Every answer, in the order the chip's words are listed. */
export const MODEL_CHOSEN_BY = [
  "you",
  "agent",
  "auto",
  "plan",
  "rule",
  "agent-models",
  "default-order",
  "chat-route",
  "fallback",
] as const;

export type ModelChosenBy =
  /** The operator picked the model for this chat. */
  | { by: "you" }
  /** The agent switched itself with its `models` tool. */
  | { by: "agent" }
  /** Auto chose it, as its record says: the model, and the operator's route for the work when one served. */
  | { by: "auto"; model?: string; route?: string }
  /** The pin was moved from a key's row to a plan that serves the same model, which cannot bill. */
  | { by: "plan"; from: string }
  /** The first Advanced Routing rule that matched the chat; its conditions, for the chip to name it as the page does. */
  | { by: "rule"; ruleId: string; when: RoutingPredicate[] }
  /** The agent's own models (the rule `agent-<id>`, matched last, or its routing profile). */
  | { by: "agent-models" }
  /** The Default order, or with none set, the order of the connected providers. */
  | { by: "default-order" }
  /** A route set for this chat alone (`routing set_chat`). */
  | { by: "chat-route" }
  /** The run promoted a fallback after `from`, the chat's model, failed durably; it stays until another pick. */
  | { by: "fallback"; from: string };

/**
 * The chat's own record: who pinned its model, or Auto's choice when the
 * operator's route for the run's work served it with nothing pinned.
 * Undefined when the chat follows routing, which the route then answers.
 */
export function sessionModelChosenBy(entry: SessionEntry | undefined): ModelChosenBy | undefined {
  if (!entry) {
    return undefined;
  }
  const choice = entry.autoModelChoice;
  const auto = (): ModelChosenBy => ({
    by: "auto",
    ...(choice?.model ? { model: choice.model } : {}),
    ...(choice?.route ? { route: choice.route } : {}),
  });
  if (entry.modelOverride?.trim()) {
    if (entry.modelOnPlan?.from) {
      return { by: "plan", from: entry.modelOnPlan.from };
    }
    if (entry.modelPromotedFrom) {
      return { by: "fallback", from: entry.modelPromotedFrom };
    }
    if (entry.modelInitiatedBy === "auto") {
      return auto();
    }
    if (entry.modelInitiatedBy === "rule") {
      return ruleChosenBy(readModelRule(entry.modelRule));
    }
    return entry.modelInitiatedBy === "agent" ? { by: "agent" } : { by: "you" };
  }
  return choice?.via === "route" ? auto() : undefined;
}

/**
 * Whether the chat's stored pin is the operator's own pick (their picker or `/model`): a pin with no actor stamp
 * (`modelInitiatedBy` absent, as every operator write leaves it), not Auto's, an agent's or a rule's, and not a plan's
 * model or a promoted fallback. Only such a pin names its model on purpose for the router connection (`order.ts`).
 */
export function isOperatorModelPin(entry: SessionEntry | undefined): boolean {
  return sessionModelChosenBy(entry)?.by === "you";
}

/** Whether a rule is an agent's own models: one condition, on that agent (agents/tools/routing-chain-order.ts). */
function isAgentModelsRule(rule: Pick<RoutingRule, "when">): boolean {
  return rule.when.length === 1 && rule.when[0]?.provider === "agent";
}

/** A model from a routing entry: its rule, or the agent's own models for its routing profile's entry (no rule). */
function ruleChosenBy(rule: ModelRule | undefined): ModelChosenBy {
  return !rule || isAgentModelsRule(rule)
    ? { by: "agent-models" }
    : { by: "rule", ruleId: rule.ruleId, when: rule.when };
}

/**
 * What the router's answer says chose its model. Undefined for the tiers a
 * web chat does not meet by itself (a live call's activation, a job's need, a
 * worker's capability role) and for no route at all.
 */
export function routeModelChosenBy(
  route: ResolvedRoute,
  rules: readonly RoutingRule[] | undefined,
): ModelChosenBy | undefined {
  switch (route.source) {
    case "rule": {
      const rule = rules?.find((candidate) => candidate.id === route.matchedRuleId);
      if (!rule) {
        return undefined;
      }
      return ruleChosenBy({ ruleId: rule.id, when: rule.when });
    }
    case "default":
    case "platform":
      return { by: "default-order" };
    case "session":
      return { by: "chat-route" };
    default:
      return undefined;
  }
}
