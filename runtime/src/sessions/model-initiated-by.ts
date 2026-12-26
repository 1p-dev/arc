/**
 * Who chose a chat's model when it was not the operator, as the session entry,
 * the runner's model snapshot and both transcript readers carry it
 * (`SessionEntry.modelInitiatedBy`, old tracker #331). One reader of the
 * stored value and one wording for the switch divider, so the readers cannot
 * drift apart.
 */

import type { ModelInitiatedBy, ModelRule } from "../config/sessions/types.js";

export type { ModelInitiatedBy };

/** The stored actor, or undefined for the operator, for records before #331 and for anything unknown. */
export function readModelInitiatedBy(value: unknown): ModelInitiatedBy | undefined {
  return value === "agent" || value === "auto" || value === "rule" ? value : undefined;
}

/** The stored rule, or undefined for none and for anything that isn't one: a chat's backup can bring any shape. */
export function readModelRule(value: unknown): ModelRule | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const { ruleId, when } = value as { ruleId?: unknown; when?: unknown };
  const isPredicate = (item: unknown): boolean => {
    const { provider, value: wanted } = (item ?? {}) as { provider?: unknown; value?: unknown };
    return typeof provider === "string" && (typeof wanted === "string" || Array.isArray(wanted));
  };
  return typeof ruleId === "string" && ruleId && Array.isArray(when) && when.every(isPredicate)
    ? { ruleId, when }
    : undefined;
}

/** The divider's words for each actor. The UI draws its own divider from ui/src/lib/modelInitiatedBy.ts, pinned to these by a parity test. */
export const MODEL_SWITCH_ACTOR_WORDS: Readonly<Record<ModelInitiatedBy, string>> = {
  agent: "by the agent",
  auto: "chosen by Auto",
  rule: "from your routing",
};

/**
 * The `sessions.changed` reason the run path sends when Auto pins a chat's
 * model, so an open chat re-reads its pin at once rather than at its next full
 * read (the UI reads it in hooks/useChatSync.ts, pinned by a parity test).
 */
export const AUTO_MODEL_PINNED_REASON = "auto-model";

/** What the switch divider adds after the model and effort for each actor. */
export function modelSwitchActorSuffix(initiatedBy: ModelInitiatedBy | undefined): string {
  return initiatedBy ? ` · ${MODEL_SWITCH_ACTOR_WORDS[initiatedBy]}` : "";
}
