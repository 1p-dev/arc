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
 * (`anthropic-request-shape.ts`) for the thinking the row refuses: a budget becomes adaptive thinking at the effort
 * the body asked for, and an off setting the row does not have becomes its own, or its lowest level where it cannot
 * switch thinking off, each put on the row's ladder as a chat turn would carry it. Thinking the row takes is left as
 * built, with only an effort off the ladder put on it, and no thinking is added to a body that had none. The shaper
 * also strips the tool types the row refuses.
 *
 * The strict endpoint adds no beta header of its own (the caller's are its capability declaration) and leaves the
 * caller's history as it was sent, so the shaper writes no thinking-binding field and strips no thinking block here,
 * on a swap as on a request served as named.
 */

import {
  type AnthropicThinkingPlan,
  planAnthropicThinking,
  shapeAnthropicPayload,
} from "../agents/pi-embedded-runner/anthropic-request-shape.js";
import { holdRequestForModel, type ModelRef, noteRequestContractHeld } from "../agents/request-contract.js";
import {
  clampEffortLevel,
  curatedRequestShape,
  EFFORT_LEVEL_ORDER,
  type EffortLevel,
  type EffortSpec,
} from "../catalog/curated-models.js";
import { isEffortRung } from "../catalog/effort-ladder.js";
import { requestViolations } from "../catalog/request-contract-check.js";
import { isJsonObject, type Json, setAt, valueAt } from "../catalog/request-wires.js";
import { effortOfThinkingBudget } from "./anthropic-wire.js";

const EFFORT_PATH = ["output_config", "effort"] as const;

const KEEP: AnthropicThinkingPlan = { kind: "keep" };

/**
 * A body's effort put on the row's ladder, as an effort Anthropic's wire takes; undefined when no rung names it (an
 * unknown word, `off`, `adaptive`). `minimal` is no Anthropic effort: the shaper writes it as effort low.
 */
function effortOnLadder(value: unknown, spec: EffortSpec): EffortLevel | undefined {
  const level = value === "minimal" ? "low" : EFFORT_LEVEL_ORDER.find((rung) => rung === value);
  if (!level || !isEffortRung(level)) {
    return undefined;
  }
  const held = clampEffortLevel(level, spec);
  return isEffortRung(held) && held !== "minimal" ? held : undefined;
}

/**
 * How the row takes the thinking `body` asked for, read from the body as it came (before the contract lowered a
 * budget under a lowered cap). A budget is adaptive thinking at the body's effort or the one the budget stands for
 * (`effortOfThinkingBudget`). An off setting is the row's own, keeping the body's effort (the shaper holds it to the
 * setting's `maxEffort`), or the row's lowest level where it cannot switch thinking off. Any other thinking, or none,
 * is kept, with only its effort put on the ladder (in `held`), or left out when no rung names it.
 */
function thinkingPlanFor(
  body: Json,
  held: Json,
  spec: EffortSpec,
  shape: ReturnType<typeof curatedRequestShape>,
): AnthropicThinkingPlan {
  const thinking = isJsonObject(body.thinking) ? body.thinking : undefined;
  const effort = effortOnLadder(valueAt(body, EFFORT_PATH), spec);
  if (thinking?.type === "enabled") {
    const budget = thinking.budget_tokens;
    const asked = effort ?? (typeof budget === "number" ? effortOfThinkingBudget(budget) : "medium");
    return planAnthropicThinking(clampEffortLevel(asked, spec), spec, shape);
  }
  if (thinking?.type === "disabled" || thinking?.type === "between_tools") {
    const plan = planAnthropicThinking(clampEffortLevel("off", spec), spec, shape);
    return plan.kind === "off" && effort ? { ...plan, effort } : plan;
  }
  if (valueAt(held, EFFORT_PATH) !== effort) {
    setAt(held, EFFORT_PATH, effort);
    if (isJsonObject(held.output_config) && Object.keys(held.output_config).length === 0) {
      delete held.output_config;
    }
  }
  return KEEP;
}

/** A body's thinking and effort, for the log line: the caller's own words, cut short. */
function thinkingOf(body: Json): string {
  const word = (value: unknown) => JSON.stringify(String(value).slice(0, 32));
  const type = isJsonObject(body.thinking) ? word(body.thinking.type) : "none";
  const budget = valueAt(body, ["thinking", "budget_tokens"]);
  const effort = valueAt(body, EFFORT_PATH);
  return `${type}${typeof budget === "number" ? ` (budget ${budget})` : ""}${effort !== undefined ? ` at ${word(effort)}` : ""}`;
}

/**
 * `body`, built for another model, held to `model`'s row: a copy, with the input left as it came. A model with no
 * catalogue row is sent the body as it was built, as on every path.
 */
export function holdSwappedAnthropicBody(model: ModelRef, body: Json): Json {
  // The top level and `output_config` are the objects edited in place here; the contract copies what it edits.
  const held: Json = {
    ...body,
    ...(isJsonObject(body.output_config) ? { output_config: { ...body.output_config } } : {}),
  };
  const contract = holdRequestForModel(model, held);
  if (!contract?.adaptiveThinking) {
    return held;
  }
  const shape = curatedRequestShape(model.provider, model.id);
  // Once the contract has held the parameters, the cap and the tool choice, what an adaptive row still refuses is its
  // thinking: a budget, an off setting it does not have, an effort off its ladder or above its off setting's ceiling
  // (request-contract-check.ts).
  const plan =
    requestViolations(contract, held).length > 0 ? thinkingPlanFor(body, held, contract.effort, shape) : KEEP;
  shapeAnthropicPayload(held, { ref: `${model.provider}/${model.id}`, plan, shape, binds: false });
  const before = thinkingOf(body);
  const after = thinkingOf(held);
  if (after !== before) {
    noteRequestContractHeld(model, [{ field: "thinking", detail: `${before} sent as ${after}` }]);
  }
  return held;
}
