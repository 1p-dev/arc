// The catalogue's request contract: what a request to a row may carry, read
// from the row alone and held on every request, whatever path built it.
//
// One rule per field a model can refuse, placed by wire (the request's api):
//   - reasoning effort on the OpenAI-shaped wires (`reasoning_effort`,
//     `reasoning.effort`): none at all for a row whose effort is not adjustable
//     (isEffortAdjustable); otherwise a value the row does not list is put on
//     its ladder (clampEffortLevel), so the "none" pi-ai writes for a call with
//     no level reaches a row that cannot switch thinking off as its lowest rung,
//     and a proxied "medium" reaches a row of low and high as high. Google's
//     thinking level is held to the ladder the same way, in Google's spelling.
//     The Anthropic, Bedrock and Ollama wires carry effort in shapes of their
//     own, written from the row by their own shapers;
//   - thinking switched off, where no shaper writes it (Anthropic's budget
//     thinking): left out for a row that cannot switch thinking off, so the
//     model thinks as it does by default;
//   - the parameters the row says its model refuses (`refusedParams`): left out;
//   - the output cap: no more than the row's `maxTokens`, the most the model
//     serves on that surface;
//   - a forced tool choice, where the row says the model refuses one
//     (`forcedToolChoice: false`): sent as auto.
//
// A request's own fields are held both before it is built (holdOptions, which
// is how the Ollama stream, which has no payload hook, is held) and once built
// (holdRequest), so no layer can put a refused value back. request-contract-check.ts
// says what a request carries that its row refuses, for the tests that sweep
// every row over every path and for the publish gate.
//
// Where each wire carries those fields is request-wires.ts. Pure, with no
// import but the catalogue format, so the publish gate
// (scripts/models-catalogue/check.mjs) loads it as the runtime does. The
// runtime applies it at the transport seam (agents/request-contract.ts).

import type {
  CuratedModel,
  EffortLevel,
  EffortSpec,
  RefusableRequestParam,
  ThinkingOffType,
} from "./catalogue-format.js";
import { clampEffortLevel, isEffortAdjustable } from "./effort-ladder.js";
import { isJsonObject, type Json, requestWire, setAt, valueAt, type Wire } from "./request-wires.js";

/** What a request to one row may carry, on the wire the request is built for. */
export interface RequestContract {
  /** The request's api: the model's own, which a custom route may give another name than the row's. */
  api: string;
  effort: EffortSpec;
  refusedParams: readonly RefusableRequestParam[];
  /** The row's `maxTokens`; absent when the row does not say. */
  maxOutputTokens?: number;
  /** False where the row says the model refuses a forced tool choice. */
  forcedToolChoice: boolean;
  /**
   * An adaptive Claude row, with its off setting where it has one (`thinkingOff.type`) and the highest effort that
   * setting accepts (`thinkingOff.maxEffort`).
   */
  adaptiveThinking?: { offType?: ThinkingOffType; maxEffort?: EffortLevel };
}

type ContractRow = Pick<CuratedModel, "maxTokens" | "refusedParams" | "forcedToolChoice" | "compat" | "thinkingOff">;

export function requestContractOf(row: ContractRow, effort: EffortSpec, api: string): RequestContract {
  return {
    api,
    effort,
    refusedParams: [...(row.refusedParams ?? [])],
    ...(typeof row.maxTokens === "number" && row.maxTokens > 0 ? { maxOutputTokens: row.maxTokens } : {}), // secret-scan-ok: output-token limit
    forcedToolChoice: row.forcedToolChoice !== false,
    ...(row.compat?.anthropicAdaptiveThinking === true
      ? {
          adaptiveThinking: row.thinkingOff
            ? {
                offType: row.thinkingOff.type,
                ...(row.thinkingOff.maxEffort ? { maxEffort: row.thinkingOff.maxEffort } : {}),
              }
            : {},
        }
      : {}),
  };
}

/** One field the contract changed in a request, for the caller's log line. */
export interface ContractChange {
  field: string;
  detail: string;
}

/** A wire effort as the level it names: OpenAI spells `off` "none". */
export const levelOfWireEffort = (value: string): string => (value === "none" ? "off" : value);

/** Whether the row lists this wire effort: a rung, or "none" on a row that lists `off`. */
export function rowListsWireEffort(spec: EffortSpec, value: string): boolean {
  const level = levelOfWireEffort(value);
  return level !== "adaptive" && (spec.levels as readonly string[]).includes(level);
}

/** Where an OpenAI-shaped request carries its effort: Chat Completions' top level, and the `reasoning` object. */
export const OPENAI_EFFORT_PATHS: readonly (readonly string[])[] = [["reasoning_effort"], ["reasoning", "effort"]];

/** The effort a row is sent in place of `value`, a wire effort it does not list; undefined to leave the effort out. */
function effortInPlaceOf(spec: EffortSpec, value: string): string | undefined {
  // A row that lists no rung takes no effort, and `adaptive` (the model's own
  // depth, where a clamp can land) is a level no wire value names: both are
  // sent with the effort left out.
  const target = isEffortAdjustable(spec)
    ? clampEffortLevel(levelOfWireEffort(value) as EffortLevel, spec)
    : "adaptive";
  return target === "adaptive" ? undefined : target === "off" ? "none" : target;
}

function holdOpenAiEffort(spec: EffortSpec, r: Json, changes: ContractChange[]): void {
  for (const path of OPENAI_EFFORT_PATHS) {
    const value = valueAt(r, path);
    if (typeof value !== "string" || (isEffortAdjustable(spec) && rowListsWireEffort(spec, value))) {
      continue;
    }
    const wire = effortInPlaceOf(spec, value);
    if (wire === value) {
      continue;
    }
    setAt(r, path, wire);
    if (isJsonObject(r.reasoning) && Object.keys(r.reasoning).length === 0) {
      delete r.reasoning;
    }
    changes.push({ field: "effort", detail: wire ? `${value} sent as ${wire}` : `${value} left out` });
  }
}

/** Where Google's request carries its thinking level, spelt as Google's enum (`LOW`). */
export const GOOGLE_THINKING_LEVEL_PATH: readonly string[] = ["config", "thinkingConfig", "thinkingLevel"];

/**
 * Google's thinking level, held to the row's ladder as the chat turn's Google
 * wrapper holds it (google-stream-wrappers.ts), for every other path: pi-ai
 * picks a level from the model id, and the protocol proxy passes the caller's
 * word through as it came. A level the row lists is sent in Google's own
 * spelling; one it does not list is put on its ladder; `adaptive` leaves the
 * level to Google's own default.
 */
function holdGoogleThinkingLevel(spec: EffortSpec, r: Json, changes: ContractChange[]): void {
  const value = valueAt(r, GOOGLE_THINKING_LEVEL_PATH);
  if (typeof value !== "string" || value === "THINKING_LEVEL_UNSPECIFIED" || !isEffortAdjustable(spec)) {
    return;
  }
  const level = value.toLowerCase();
  const target = rowListsWireEffort(spec, level) ? level : clampEffortLevel(level as EffortLevel, spec);
  const wire = target === "adaptive" ? undefined : (target === "off" ? "minimal" : target).toUpperCase();
  if (wire === value) {
    return;
  }
  setAt(r, GOOGLE_THINKING_LEVEL_PATH, wire);
  changes.push({ field: "thinkingLevel", detail: wire ? `${value} sent as ${wire}` : `${value} left out` });
}

/**
 * Whether `request` switches thinking off on its wire for a row that cannot: one whose levels have no `off`. Only where
 * no shaper writes thinking from the row: an adaptive Claude row's is its shaper's, held to the row's own off setting
 * (`adaptiveThinking`).
 */
export function sendsThinkingOffItCannotTake(contract: RequestContract, wire: Wire, request: Json): boolean {
  const off = wire.thinkingDisabled;
  return (
    off !== undefined &&
    !contract.adaptiveThinking &&
    !contract.effort.levels.includes("off") &&
    valueAt(request, [...off.at, "type"]) === off.type
  );
}

/**
 * Thinking switched off for a row that cannot switch it off is left out, so the model thinks as it does when a request
 * names no setting, as the Kimi API's own wrapper does (moonshot-stream-wrappers.ts). pi-ai writes the off setting for
 * any call with no level to a reasoning row on Anthropic's wire, and Kimi Code's K3.1 Pro answers it with a 400. The
 * lowest rung is not sent in its place: on budget thinking a rung is a budget the row does not state, and one that
 * must stay under the request's own output cap.
 */
function holdThinkingOff(contract: RequestContract, wire: Wire, r: Json, changes: ContractChange[]): void {
  if (!wire.thinkingDisabled || !sendsThinkingOffItCannotTake(contract, wire, r)) {
    return;
  }
  setAt(r, wire.thinkingDisabled.at, undefined);
  changes.push({ field: "thinking", detail: `${wire.thinkingDisabled.type} left out` });
}

/** Holds a built request to the contract, in place, and says what it changed. */
export function holdRequest(contract: RequestContract, request: unknown): ContractChange[] {
  const wire = requestWire(contract.api);
  if (!wire || !isJsonObject(request)) {
    return [];
  }
  const changes: ContractChange[] = [];
  if (wire.effort === "openai") {
    holdOpenAiEffort(contract.effort, request, changes);
  } else if (wire.effort === "google") {
    holdGoogleThinkingLevel(contract.effort, request, changes);
  }
  holdThinkingOff(contract, wire, request, changes);
  for (const param of contract.refusedParams) {
    for (const path of wire.params[param] ?? []) {
      if (valueAt(request, path) !== undefined) {
        setAt(request, path, undefined);
        changes.push({ field: param, detail: "left out" });
      }
    }
  }
  const cap = contract.maxOutputTokens;
  for (const path of cap === undefined ? [] : wire.maxOutput) {
    const asked = valueAt(request, path);
    if (typeof asked === "number" && cap !== undefined && asked > cap) {
      setAt(request, path, cap);
      changes.push({ field: path.join("."), detail: `${asked} sent as ${cap}` });
      keepThinkingBudgetUnder(request, cap);
    }
  }
  if (!contract.forcedToolChoice && wire.toolChoice?.forced(request)) {
    wire.toolChoice.relax(request);
    changes.push({ field: "tool_choice", detail: "forced choice sent as auto" });
  }
  return changes;
}

/** Anthropic's smallest thinking budget. */
const MIN_THINKING_BUDGET = 1024;

/**
 * Anthropic's thinking budget must stay below `max_tokens`, so a lowered cap
 * lowers a budget at or above it; under a cap too small for the smallest
 * budget the request goes without thinking rather than for a 400.
 */
function keepThinkingBudgetUnder(request: Json, cap: number): void {
  const budget = valueAt(request, ["thinking", "budget_tokens"]);
  if (typeof budget !== "number" || budget < cap) {
    return;
  }
  if (cap - 1 >= MIN_THINKING_BUDGET) {
    setAt(request, ["thinking", "budget_tokens"], cap - 1);
  } else {
    delete request.thinking;
  }
}

/** The stream options a caller passes before the request is built: the fields every adapter writes from them. */
export interface ContractOptions {
  temperature?: number;
  /** The OpenAI WebSocket stream's `top_p`. */
  topP?: number;
  maxTokens?: number;
  toolChoice?: unknown;
}

/**
 * A forced tool choice as stream options spell it on any api: `required`,
 * `any`, one named tool, or a list of allowed tools in required mode.
 */
function isForcedToolChoiceOption(choice: unknown): boolean {
  if (choice === "required" || choice === "any") {
    return true;
  }
  if (!isJsonObject(choice)) {
    return false;
  }
  return "mode" in choice ? choice.mode === "required" : choice.type !== "auto" && choice.type !== "none";
}

/** The same choice unforced: auto, keeping a list of allowed tools in auto mode. */
const relaxedToolChoiceOption = (choice: unknown): unknown =>
  isJsonObject(choice) && "mode" in choice ? { ...choice, mode: "auto" } : "auto";

/** The options with the contract held, a copy when anything changed, and what changed. */
export function holdOptions<T extends ContractOptions>(
  contract: RequestContract,
  options: T | undefined,
): { options: T | undefined; changes: ContractChange[] } {
  if (!options) {
    return { options, changes: [] };
  }
  const held: ContractOptions = { ...options };
  const changes: ContractChange[] = [];
  if (held.temperature !== undefined && contract.refusedParams.includes("temperature")) {
    delete held.temperature;
    changes.push({ field: "temperature", detail: "left out" });
  }
  if (held.topP !== undefined && contract.refusedParams.includes("top_p")) {
    delete held.topP;
    changes.push({ field: "top_p", detail: "left out" });
  }
  const cap = contract.maxOutputTokens;
  if (typeof held.maxTokens === "number" && cap !== undefined && held.maxTokens > cap) {
    changes.push({ field: "maxTokens", detail: `${held.maxTokens} sent as ${cap}` });
    held.maxTokens = cap;
  }
  if (!contract.forcedToolChoice && isForcedToolChoiceOption(held.toolChoice)) {
    held.toolChoice = relaxedToolChoiceOption(held.toolChoice);
    changes.push({ field: "tool_choice", detail: "forced choice sent as auto" });
  }
  return changes.length > 0 ? { options: held as T, changes } : { options, changes };
}
