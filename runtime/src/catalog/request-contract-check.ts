// What a request carries that its row says the model refuses, read against the
// request contract (request-contract.ts).
//
// requestViolations is the one check: the runtime's sweep tests hold the
// requests every path really builds to it, for every row in the catalogue,
// and the publish gate (scripts/models-catalogue/check.mjs) holds each row's
// worst-case request to it after the contract (sweepRowRequestContract), so a
// revision cannot publish a row the contract cannot serve: a row on a wire the
// contract does not know, or whose facts leave something refused in place.
//
// Pure, like the contract, so the gate loads it as the runtime does.

import { type CuratedModel, EFFORT_LEVEL_ORDER, type EffortLevel, type EffortSpec } from "./catalogue-format.js";
import { isEffortAdjustable, isEffortRung } from "./effort-ladder.js";
import {
  GOOGLE_THINKING_LEVEL_PATH,
  holdRequest,
  OPENAI_EFFORT_PATHS,
  type RequestContract,
  requestContractOf,
  rowListsWireEffort,
  sendsThinkingOffItCannotTake,
} from "./request-contract.js";
import { isJsonObject, type Json, requestWire, setAt, valueAt } from "./request-wires.js";

function effortViolations(spec: EffortSpec, request: Json): string[] {
  const found: string[] = [];
  for (const path of OPENAI_EFFORT_PATHS) {
    const value = valueAt(request, path);
    if (value === undefined) {
      continue;
    }
    if (!isEffortAdjustable(spec)) {
      found.push(`reasoning effort ${JSON.stringify(value)}, where the row takes no effort`);
    } else if (!(typeof value === "string" && rowListsWireEffort(spec, value))) {
      found.push(
        `reasoning effort ${JSON.stringify(value)}, which is not on the row's levels (${spec.levels.join(", ")})`,
      );
    }
  }
  return found;
}

function googleThinkingViolations(spec: EffortSpec, request: Json): string[] {
  const value = valueAt(request, GOOGLE_THINKING_LEVEL_PATH);
  if (typeof value !== "string" || value === "THINKING_LEVEL_UNSPECIFIED" || !isEffortAdjustable(spec)) {
    return [];
  }
  return value === value.toUpperCase() && rowListsWireEffort(spec, value.toLowerCase())
    ? []
    : [
        `thinkingLevel ${JSON.stringify(value)}, which is not one of the row's levels (${spec.levels.join(", ")}) as Google spells it`,
      ];
}

/** An adaptive Claude row's thinking, as its shaper writes it (agents/pi-embedded-runner/anthropic-request-shape.ts). */
function adaptiveThinkingViolations(contract: RequestContract, request: Json): string[] {
  const type = valueAt(request, ["thinking", "type"]);
  const offType = contract.adaptiveThinking?.offType;
  const found: string[] = [];
  if (type === "enabled") {
    found.push("a thinking budget, which an adaptive row is never sent");
  } else if ((type === "disabled" || type === "between_tools") && type !== offType) {
    found.push(
      `thinking ${type}, which is not the row's off setting (${offType ?? "none: it cannot switch thinking off"})`,
    );
  }
  const effort = valueAt(request, ["output_config", "effort"]);
  // `off` and `adaptive` are thinking settings, never an effort value, whatever the row lists, and `minimal` is the
  // shaper's off setting at effort low: Anthropic's efforts are the rungs above it.
  if (
    effort !== undefined &&
    !(
      (contract.effort.levels as readonly unknown[]).includes(effort) &&
      isEffortRung(effort as EffortLevel) &&
      effort !== "minimal"
    )
  ) {
    found.push(
      `effort ${JSON.stringify(effort)}, which is not on the row's levels (${contract.effort.levels.join(", ")})`,
    );
  }
  const maxEffort = contract.adaptiveThinking?.maxEffort;
  const rank = (level: unknown) => EFFORT_LEVEL_ORDER.indexOf(level as EffortLevel);
  if (type !== undefined && type === offType && maxEffort && rank(effort) > rank(maxEffort)) {
    found.push(
      `effort ${JSON.stringify(effort)} with thinking ${JSON.stringify(type)}, above the highest its off setting accepts (${maxEffort})`,
    );
  }
  return found;
}

/** Each thing `request` carries that the contract says its model refuses; empty when it is clean. */
export function requestViolations(contract: RequestContract, request: unknown): string[] {
  const wire = requestWire(contract.api);
  if (!wire || !isJsonObject(request)) {
    return [];
  }
  const found =
    wire.effort === "openai"
      ? effortViolations(contract.effort, request)
      : wire.effort === "google"
        ? googleThinkingViolations(contract.effort, request)
        : [];
  if (contract.api === "anthropic-messages" && contract.adaptiveThinking) {
    found.push(...adaptiveThinkingViolations(contract, request));
  }
  if (sendsThinkingOffItCannotTake(contract, wire, request)) {
    found.push(
      `thinking ${wire.thinkingDisabled?.type}, where the row cannot switch thinking off (${contract.effort.levels.join(", ")})`,
    );
  }
  for (const param of contract.refusedParams) {
    for (const path of wire.params[param] ?? []) {
      if (valueAt(request, path) !== undefined) {
        found.push(`${path.join(".")}, which the row refuses`);
      }
    }
  }
  const cap = contract.maxOutputTokens;
  for (const path of cap === undefined ? [] : wire.maxOutput) {
    const asked = valueAt(request, path);
    if (typeof asked === "number" && cap !== undefined && asked > cap) {
      found.push(`${path.join(".")} ${asked}, above the row's maxTokens ${cap}`);
    }
  }
  if (!contract.forcedToolChoice && wire.toolChoice?.forced(request)) {
    found.push("a forced tool choice, which the row refuses");
  }
  return found;
}

/** Every effort value a path writes on an OpenAI-shaped wire: pi-ai's "none" for no level, and each level by name. */
const WIRE_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** Far past any model's output cap. */
const UNBOUNDED_OUTPUT = 2 ** 31 - 1;

/**
 * The requests a path can build on this wire, at their worst: every refusable
 * parameter set, an output cap past any model's, a forced tool choice, and on
 * an OpenAI-shaped wire each effort value in each place it is written.
 */
function worstCaseRequests(api: string): Json[] {
  const wire = requestWire(api);
  if (!wire) {
    return [];
  }
  const base: Json = {};
  for (const path of Object.values(wire.params).flat()) {
    if (path.length > 1 && !isJsonObject(base[path[0]])) {
      base[path[0]] = {};
    }
    setAt(base, path, 1);
  }
  for (const path of wire.maxOutput) {
    if (path.length > 1 && !isJsonObject(base[path[0]])) {
      base[path[0]] = {};
    }
    setAt(base, path, UNBOUNDED_OUTPUT);
  }
  wire.toolChoice?.force(base);
  if (wire.effort === "google") {
    // Each level Google spells, and the proxy's lowercase word as it used to send it.
    return ["MINIMAL", "LOW", "MEDIUM", "HIGH", "medium"].map((thinkingLevel) => ({
      ...base,
      config: { ...(base.config as Json), thinkingConfig: { includeThoughts: true, thinkingLevel } },
    }));
  }
  if (wire.effort !== "openai") {
    return [base];
  }
  return WIRE_EFFORTS.flatMap((effort) => [
    { ...base, reasoning_effort: effort },
    { ...base, reasoning: { effort, summary: "auto" } },
  ]);
}

/**
 * What the contract cannot serve for one row: each problem, as `provider/id:
 * what is sent`, that its worst-case requests still carry once held to the
 * row's contract, and an output cap above the row's window, which the
 * requests that ask for the row's own cap (pi-ai's Anthropic default, the
 * compactor's ceiling) could never fit. A row with no api is never requested
 * and has none.
 */
export function sweepRowRequestContract(provider: string, row: CuratedModel): string[] {
  if (!row.api) {
    return [];
  }
  const ref = `${provider}/${row.id}`;
  if (!requestWire(row.api)) {
    return [
      `${ref}: api "${row.api}" has no request contract (src/catalog/request-contract.ts), so nothing holds its requests to the row`,
    ];
  }
  // The gate refuses a row without an effort spec, so this stand-in never decides a published row.
  const contract = requestContractOf(row, row.effort ?? { levels: ["off"], native: "off", default: "off" }, row.api);
  const problems = new Set<string>();
  if (row.maxTokens !== undefined && row.contextWindow !== undefined && row.maxTokens > row.contextWindow) {
    problems.add(`${ref}: maxTokens ${row.maxTokens} is above its contextWindow ${row.contextWindow}`);
  }
  for (const request of worstCaseRequests(row.api)) {
    holdRequest(contract, request);
    for (const violation of requestViolations(contract, request)) {
      problems.add(`${ref}: a request still carries ${violation}`);
    }
  }
  return [...problems];
}
