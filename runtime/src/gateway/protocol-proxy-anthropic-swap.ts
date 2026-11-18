/**
 * A strict Anthropic request served as another model than it names: its body is held to the row it reaches.
 *
 * The strict endpoint forwards a body as its caller built it (`protocol-proxy-anthropic-strict.ts`), which is right
 * while the body was built for the model it reaches. The harness safety net is the one place that is not so: a
 * harness's key that names a model the endpoint does not serve is served its session's model in its place
 * (`harness-pool/model-id.ts`), and the body Claude Code built for the model it named goes with it. A body built for
 * a model that thinks on a budget carries `thinking: {type: "enabled", budget_tokens}`, which an adaptive row refuses
 * with a 400, and a body built for another row can carry an effort, a sampling parameter, an output cap or a tool
 * type the row it reaches refuses.
 *
 * So on a swap, and only then, the body is held to the served row the way every other path holds a request to it,
 * from the row alone: the catalogue's request contract (`catalog/request-contract.ts`) for the parameters, the output
 * cap and the tool choice, and, on a row that takes Anthropic's adaptive thinking, the Anthropic shaper
 * (`anthropic-request-shape.ts`) for its thinking, at the level the body asked for put on the row's ladder, as a chat
 * turn at that level would carry it. Thinking the row takes as built is left as built; the shaper then only strips
 * the tool types the row refuses.
 *
 * The strict endpoint adds no beta header of its own (the caller's are its capability declaration), so the shaper
 * writes no thinking-binding field here, on a swap as on a request served as named.
 */

import type { Api, Model } from "@earendil-works/pi-ai";
import {
  type AnthropicThinkingPlan,
  planAnthropicThinking,
  shapeAnthropicPayload,
} from "../agents/pi-embedded-runner/anthropic-request-shape.js";
import { holdRequestForModel, noteRequestContractHeld } from "../agents/request-contract.js";
import {
  clampEffortLevel,
  curatedRequestShape,
  EFFORT_LEVEL_ORDER,
  type EffortLevel,
} from "../catalog/curated-models.js";
import { requestViolations } from "../catalog/request-contract-check.js";
import { isJsonObject, type Json, valueAt } from "../catalog/request-wires.js";
import { effortOfThinkingBudget } from "./anthropic-wire.js";

type ModelRef = Pick<Model<Api>, "api" | "provider" | "id">;

const isEffortLevel = (value: unknown): value is EffortLevel =>
  typeof value === "string" && (EFFORT_LEVEL_ORDER as readonly string[]).includes(value);

/**
 * The level an Anthropic body asks for, in the runtime's own words: its effort where it names one, read with its
 * thinking (an off setting with an effort is `minimal`, as the shaper writes it), or what its thinking alone says. A
 * budget reads as the effort it stands for (`effortOfThinkingBudget`). Undefined when the body says nothing of either.
 */
function askedLevel(body: Json): EffortLevel | undefined {
  const effort = valueAt(body, ["output_config", "effort"]);
  const named = isEffortLevel(effort) ? effort : undefined;
  const thinking = isJsonObject(body.thinking) ? body.thinking : undefined;
  switch (thinking?.type) {
    case "disabled":
    case "between_tools":
      return named ? "minimal" : "off";
    case "enabled":
      return (
        named ??
        (typeof thinking.budget_tokens === "number" ? effortOfThinkingBudget(thinking.budget_tokens) : "medium")
      );
    case "adaptive":
      return named ?? "adaptive";
    default:
      return named;
  }
}

/** A body's thinking and effort, for the log line. */
function thinkingOf(body: Json): string {
  const type = isJsonObject(body.thinking) ? String(body.thinking.type) : "none";
  const budget = valueAt(body, ["thinking", "budget_tokens"]);
  const effort = valueAt(body, ["output_config", "effort"]);
  return `${type}${typeof budget === "number" ? ` (budget ${budget})` : ""}${typeof effort === "string" ? ` at ${effort}` : ""}`;
}

/**
 * `body`, built for another model, held to `model`'s row: a copy, with the input left as it came. A model with no
 * catalogue row is sent the body as it was built, as on every path.
 */
export function holdSwappedAnthropicBody(model: ModelRef, body: Json): Json {
  // The top level and `output_config` are the objects the shaper edits in place; the contract copies what it edits.
  const held: Json = {
    ...body,
    ...(isJsonObject(body.output_config) ? { output_config: { ...body.output_config } } : {}),
  };
  const contract = holdRequestForModel(model, held);
  if (!contract?.adaptiveThinking) {
    return held;
  }
  const ref = `${model.provider}/${model.id}`;
  const shape = curatedRequestShape(model.provider, model.id);
  // Once the contract has held the parameters, the cap and the tool choice, what an adaptive row still refuses is its
  // thinking: a budget, an off setting it does not have, or an effort off its ladder (request-contract-check.ts). It
  // is then written as the row takes the level the body asked for; an effort no level names reads as the row's default.
  let plan: AnthropicThinkingPlan = { kind: "keep" };
  if (requestViolations(contract, held).length > 0) {
    const asked = askedLevel(held) ?? contract.effort.default;
    plan = planAnthropicThinking(clampEffortLevel(asked, contract.effort), contract.effort, shape);
  }
  const before = thinkingOf(held);
  shapeAnthropicPayload(held, { ref, plan, shape, binds: false });
  const after = thinkingOf(held);
  if (after !== before) {
    noteRequestContractHeld(model, [{ field: "thinking", detail: `${before} sent as ${after}` }]);
  }
  return held;
}
