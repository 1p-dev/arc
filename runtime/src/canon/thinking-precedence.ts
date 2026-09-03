/**
 * Canon fact: the order in which the sources of a turn's thinking level are
 * consulted.
 *
 * Nine sources can name a level for one attempt at one model. Before
 * 2026-09-03 three hand-written ladders disagreed about them: the main runner
 * ignored the per-agent default, the messaging path put it above the per-model
 * default, and the skills documented it below the global one. This module is
 * the one place the order is written; every path gathers its inputs and asks
 * here (`agents/thinking-resolution.ts` does the gathering).
 *
 * Highest first, per the operator's rulings of 2026-09-03
 * (planning/models/routing-thinking-level.md, sections 1 to 3):
 *
 *   once            a one-off level on the command; never persisted
 *   explicit        the level on the command itself; persists to the session
 *   telephony       the phone turn's forced-off, above the chat's own level so a
 *                   caller never inherits "high" from the chat (O1); the
 *                   telephony lane removes it once a route can carry a level
 *   session         the chat's own level: the composer chip, /think, new-chat
 *                   overrides. Always beats a routing entry (R3)
 *   entry           the level written on the chain entry that names the model
 *                   being attempted, `provider/model[level]` (R1)
 *   agent-default   agents.list[].thinkingDefault (O2: this slot on every path)
 *   model-default   the Effort tab's per-model default
 *   global-default  the Effort tab's global default
 *   catalogue       the model's own default, which always exists
 *
 * Pure: inputs in, a level and its source out. No catalogue, no clock, no I/O,
 * so the table in its test IS the contract and the simulator can run the same
 * code with the session inputs left empty. The clamp against the model's
 * supported levels is deliberately NOT here: it is a fact about the model, not
 * about the order, and `reconcileThinkLevel` owns it.
 */
import type { ThinkLevel } from "../agents/model-selection.js";

export const THINKING_SOURCES = [
  "once",
  "explicit",
  "telephony",
  "session",
  "entry",
  "agent-default",
  "model-default",
  "global-default",
  "catalogue",
] as const;

export type ThinkingSource = (typeof THINKING_SOURCES)[number];

export type ThinkingPrecedenceInputs = {
  once?: ThinkLevel;
  explicit?: ThinkLevel;
  telephony?: ThinkLevel;
  session?: ThinkLevel;
  entry?: ThinkLevel;
  agentDefault?: ThinkLevel;
  modelDefault?: ThinkLevel;
  globalDefault?: ThinkLevel;
  /** The model's own default. Always present, so the ladder always answers. */
  catalogue: ThinkLevel;
};

const INPUT_FOR_SOURCE: Record<ThinkingSource, keyof ThinkingPrecedenceInputs> = {
  once: "once",
  explicit: "explicit",
  telephony: "telephony",
  session: "session",
  entry: "entry",
  "agent-default": "agentDefault",
  "model-default": "modelDefault",
  "global-default": "globalDefault",
  catalogue: "catalogue",
};

/** The first source, in precedence order, that names a level. */
export function resolveThinkingPrecedence(inputs: ThinkingPrecedenceInputs): {
  level: ThinkLevel;
  source: ThinkingSource;
} {
  for (const source of THINKING_SOURCES) {
    const level = inputs[INPUT_FOR_SOURCE[source]];
    if (level !== undefined) {
      return { level, source };
    }
  }
  // Unreachable: `catalogue` is required. Kept so the function has one exit
  // shape rather than a non-null assertion.
  return { level: inputs.catalogue, source: "catalogue" };
}
