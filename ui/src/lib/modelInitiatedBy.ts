/**
 * Who chose a chat's model when it was not the operator: the agent, through
 * its own `models` tool (#331), Auto, for a chat started on Auto, or the
 * routing entry a chat on a coding harness started with. The
 * runtime owns the vocabulary (runtime/src/sessions/model-initiated-by.ts);
 * this copy is pinned to it by a parity test there.
 */
export type ModelInitiatedBy = "agent" | "auto" | "rule";

/** The divider's words for each actor. */
export const MODEL_SWITCH_ACTOR_WORDS: Readonly<Record<ModelInitiatedBy, string>> = {
  agent: "by the agent",
  auto: "chosen by Auto",
  rule: "from your routing",
};

/** The `sessions.changed` reason the runtime sends when Auto pins a chat's model: re-read the pin. */
export const AUTO_MODEL_PINNED_REASON = "auto-model";

/** The actor a model-change record carries, or undefined for the operator and anything unknown. */
export function readModelInitiatedBy(value: unknown): ModelInitiatedBy | undefined {
  return value === "agent" || value === "auto" || value === "rule" ? value : undefined;
}
