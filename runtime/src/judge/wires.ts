import type { JudgementApi } from "../catalog/curated-models.js";
import { googleDecisionsAdapter } from "./google-adapter.js";
import { openAiDecisionsAdapter } from "./openai-adapter.js";
import type { JudgementAdapter, JudgementWireSpec } from "./types.js";
import { typeSafeEnvelopeAdapter } from "./typesafe-adapter.js";

/**
 * The judge's adapter table: one factory per wire a decision provider can
 * speak (the catalogue's JUDGEMENT_APIS), and nothing keyed by provider. A
 * provider's catalogue file names its wire (`judgementApi`) and, where the wire
 * does not put it, its decisions path (`judgementPath`); its connection names
 * the base. So a provider on one of these wires is added with catalogue rows
 * alone, and a new wire is one adapter file and one line here. The `satisfies`
 * makes a wire the catalogue knows and this table does not a compile error.
 */
export const JUDGEMENT_WIRES = {
  "typesafe-decisions": typeSafeEnvelopeAdapter,
  "openai-decisions": openAiDecisionsAdapter,
  "google-decisions": googleDecisionsAdapter,
} as const satisfies Record<JudgementApi, (spec: JudgementWireSpec) => JudgementAdapter>;

/** The adapter for one provider on one wire. */
export function wireAdapter(api: JudgementApi, spec: JudgementWireSpec): JudgementAdapter {
  return JUDGEMENT_WIRES[api](spec);
}
