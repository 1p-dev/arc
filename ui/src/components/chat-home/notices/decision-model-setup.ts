/**
 * The chat the decision-model notice opens: the operator's first message, and
 * the skill pinned into the chat before its first turn, so main answers with it
 * from the first reply. The skill ships with the runtime
 * (runtime/assets/skill-data/decision-provider-setup); a test pins that it exists.
 */
export const DECISION_MODEL_SETUP_PROMPT = "Help me set up a decision model.";
export const DECISION_MODEL_SETUP_SKILL = "decision-provider-setup";
