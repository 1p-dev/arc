import type { PurposeAnswer } from "@/gateway/modelPurposesApi";

/**
 * Whether Player One has a decision model it can use, read from the runtime's
 * `models.purposes` answer for the `judgement` purpose (Admin > Judgement
 * Models draws the same answer).
 *
 * The judge takes the saved pick while its provider is usable, and otherwise
 * the catalogue's default on the first usable provider that has one
 * (runtime/src/judge/service.ts). So there is one exactly when a usable
 * provider has a saved pick or a default; a usable provider with neither (an
 * OpenAI key, whose Decisions API is never automatic) is not enough.
 *
 * `unknown` when there is no answer yet, so nothing is claimed before the
 * runtime has said.
 */
export type DecisionModelReadiness = "ready" | "missing" | "unknown";

export function decisionModelReadiness(answer: PurposeAnswer | undefined): DecisionModelReadiness {
  if (!answer) return "unknown";
  const ready = answer.providers.some(
    (provider) => provider.usable && (provider.default !== undefined || provider.current?.row !== undefined),
  );
  return ready ? "ready" : "missing";
}
