/**
 * The one place a catalogue row's request facts become an Anthropic request.
 *
 * Every path that sends a request to an adaptive Claude row (a chat turn, a
 * simple completion such as a title or the provider-health probe, and the
 * protocol proxies) shapes it here, from what the row declares
 * (`curatedRequestShape`): how thinking is switched off, the parameters and tool
 * types the model refuses, whether it takes a forced tool choice, and what its
 * thinking blocks are bound to. A new model's quirk is then a catalogue change,
 * not a release: a code change is only for a quirk no field can say, and then
 * the field comes with it (dev-skills/models-runbook, "Request shape").
 *
 * Refusals fail closed: what the row says the model refuses is stripped or
 * rewritten, with one log line per model and kind, rather than sent for a 400.
 *
 * A row from a catalogue published before these fields reads by the rules they
 * replaced: off is `disabled` when the provider thinks by default and is left
 * out otherwise, minimal is `disabled`, and sampling parameters go whenever a
 * thinking mode is written.
 */
import {
  type CuratedRequestShape,
  EFFORT_LEVEL_ORDER,
  type EffortLevel,
  type EffortSpec,
  type ThinkingOffType,
} from "../../catalog/curated-models.js";
import { log } from "./logger.js";

/** The sampling parameters a row from before `refusedParams` never sent with a thinking mode. */
const LEGACY_REFUSED_WITH_THINKING = ["temperature", "top_p", "top_k"] as const;

/** The thinking a request carries at one effort level. */
export type AnthropicThinkingPlan =
  /** `thinking: {type: "adaptive"}`, with an effort unless the level is `adaptive`. */
  | { kind: "adaptive"; effort?: EffortLevel }
  /** The row's off setting, with the effort it runs at (none: the provider's default). */
  | { kind: "off"; type: ThinkingOffType; effort?: EffortLevel; maxEffort?: EffortLevel }
  /** No thinking field: a row whose provider does not think by default. */
  | { kind: "omit" }
  /** Thinking as the caller's request built it: a proxied request that asked for no effort. */
  | { kind: "keep" };

/**
 * The thinking a request to an adaptive row carries at `level`, a level the
 * row's spec offers (the caller has clamped it).
 */
export function planAnthropicThinking(
  level: EffortLevel,
  spec: EffortSpec,
  shape: CuratedRequestShape | undefined,
): AnthropicThinkingPlan {
  const off = shape?.thinkingOff;
  if (level === "off") {
    const type = off?.type ?? (spec.native === "adaptive" && spec.levels.includes("off") ? "disabled" : undefined);
    return type ? { kind: "off", type, ...(off?.maxEffort ? { maxEffort: off.maxEffort } : {}) } : { kind: "omit" };
  }
  if (level === "minimal") {
    return {
      kind: "off",
      type: off?.type ?? "disabled",
      effort: "low",
      ...(off?.maxEffort ? { maxEffort: off.maxEffort } : {}),
    };
  }
  return level === "adaptive" ? { kind: "adaptive" } : { kind: "adaptive", effort: level };
}

const rank = (level: EffortLevel): number => EFFORT_LEVEL_ORDER.indexOf(level);

/** One log line per model and kind of change, for the life of the process. */
const noted = new Set<string>();

function note(ref: string, what: string): void {
  const key = `${ref}\u0000${what}`;
  if (noted.has(key)) {
    return;
  }
  noted.add(key);
  log.info(`anthropic request shape: ${ref}: ${what}`);
}

/** Test hook: forget which changes were logged. */
export function resetAnthropicRequestShapeNotesForTest(): void {
  noted.clear();
}

/** What the provider does with a thinking block whose prefix changed. */
export type ThinkingPrefixMismatchBehavior = "drop_block" | "error";

/**
 * The binding field every request to a binding model carries on adaptive
 * thinking: drop a block whose prefix changed rather than refuse the request,
 * so an edit the runtime could not avoid degrades to lost reasoning instead of
 * a 400. `PLAYER_ONE_THINKING_BINDING_MISMATCH=error` asks for the refusal instead,
 * where an edit can only mean a bug: tests and test instances (#888). The one
 * place the value is decided, for the shaper and the stopgap beside it.
 */
export function thinkingBlockBinding(env: NodeJS.ProcessEnv = process.env): {
  prefix_mismatch_behavior: ThinkingPrefixMismatchBehavior;
} {
  const behavior = env.PLAYER_ONE_THINKING_BINDING_MISMATCH?.trim().toLowerCase() === "error" ? "error" : "drop_block";
  return { prefix_mismatch_behavior: behavior };
}

export interface AnthropicShapeInput {
  /** `<provider>/<id>`, for the log. */
  ref: string;
  plan: AnthropicThinkingPlan;
  /** The row's facts; undefined only for a row the catalogue no longer carries mid-request. */
  shape: CuratedRequestShape | undefined;
  /** The row binds its thinking blocks to the prefix (`thinkingBinding`, or the #888 stopgap). */
  binds: boolean;
}

function setEffort(payload: Record<string, unknown>, effort: EffortLevel | undefined): void {
  const existing =
    payload.output_config && typeof payload.output_config === "object" && !Array.isArray(payload.output_config)
      ? (payload.output_config as Record<string, unknown>)
      : {};
  if (effort) {
    payload.output_config = { ...existing, effort };
    return;
  }
  delete existing.effort;
  if (Object.keys(existing).length > 0) {
    payload.output_config = existing;
  } else {
    delete payload.output_config;
  }
}

/** Removes every thinking block from the assistant turns of a payload's messages; returns how many went. */
function stripThinkingBlocks(payload: Record<string, unknown>): number {
  if (!Array.isArray(payload.messages)) {
    return 0;
  }
  let stripped = 0;
  for (const message of payload.messages as Array<{ role?: unknown; content?: unknown }>) {
    if (message?.role !== "assistant" || !Array.isArray(message.content)) {
      continue;
    }
    const kept = message.content.filter((block) => {
      const type = (block as { type?: unknown } | null)?.type;
      return type !== "thinking" && type !== "redacted_thinking";
    });
    stripped += message.content.length - kept.length;
    message.content = kept;
  }
  return stripped;
}

/**
 * Shapes a payload pi-ai built for an adaptive Anthropic row, in place.
 *
 * - thinking and effort per the plan; on adaptive thinking a binding row asks
 *   the provider to drop a block whose prefix changed, and an off setting
 *   (which takes no binding field) replays none of the row's thinking blocks;
 * - an off setting's effort held to its ceiling;
 * - the refused parameters and tool types stripped;
 * - a forced tool choice the row refuses degraded to `auto`.
 */
export function shapeAnthropicPayload(payload: Record<string, unknown>, input: AnthropicShapeInput): void {
  const { plan, shape, binds, ref } = input;
  if (plan.kind === "keep") {
    // Nothing to write: the caller's request says what thinking it wants.
  } else if (plan.kind === "omit") {
    delete payload.thinking;
    setEffort(payload, undefined);
  } else if (plan.kind === "off") {
    payload.thinking = { type: plan.type };
    setEffort(payload, plan.effort);
    const effort = (payload.output_config as { effort?: EffortLevel } | undefined)?.effort;
    if (plan.maxEffort && effort && rank(effort) > rank(plan.maxEffort)) {
      setEffort(payload, plan.maxEffort);
      note(ref, `effort ${effort} clamped to ${plan.maxEffort}, the highest its off setting accepts`);
    }
    if (binds) {
      const stripped = stripThinkingBlocks(payload);
      if (stripped > 0) {
        note(ref, "thinking blocks left out of the history, since its off setting takes no binding field");
      }
    }
  } else {
    payload.thinking = {
      type: "adaptive",
      // The adaptive generation hides thinking by default ("omitted"), which
      // reads as "changing effort does nothing" and silences the progress
      // notes some models write between tool calls. Billing is the same either way.
      display: "summarized",
      ...(binds ? { block_binding: thinkingBlockBinding() } : {}),
    };
    setEffort(payload, plan.effort);
  }

  const declared = shape?.refusedParams ?? [];
  const wroteThinking = plan.kind === "adaptive" || plan.kind === "off";
  const refused = declared.length > 0 ? declared : wroteThinking ? LEGACY_REFUSED_WITH_THINKING : [];
  for (const param of refused) {
    if (param in payload) {
      delete payload[param];
      if (declared.length > 0) {
        note(ref, `${param} left out, which the model refuses`);
      }
    }
  }

  const refusedTools = shape?.refusedToolTypes ?? [];
  if (refusedTools.length > 0 && Array.isArray(payload.tools)) {
    const tools = payload.tools as Array<{ type?: unknown }>;
    const kept = tools.filter((tool) => !(typeof tool?.type === "string" && refusedTools.includes(tool.type)));
    if (kept.length !== tools.length) {
      for (const tool of tools) {
        if (!kept.includes(tool)) {
          note(ref, `tool type ${String(tool.type)} left out, which the model refuses`);
        }
      }
      payload.tools = kept;
    }
  }

  if (shape && !shape.forcedToolChoice) {
    const choice = payload.tool_choice as { type?: unknown; name?: unknown } | undefined;
    if (choice && (choice.type === "any" || choice.type === "tool")) {
      const { name: _name, ...rest } = choice;
      payload.tool_choice = { ...rest, type: "auto" };
      note(ref, `forced tool_choice ${String(choice.type)} sent as auto, since the model refuses a forced tool choice`);
    }
  }
}
