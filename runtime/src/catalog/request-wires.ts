// Where each wire carries the fields the request contract holds
// (request-contract.ts): the effort, each refusable parameter, the output cap
// and the tool choice, by api, with the small path helpers that read and edit
// a request at those places. A wire is a request format, never a provider: a
// provider's own quirks are row facts.
//
// Pure, with no import but the catalogue format, so the publish gate loads it
// as the runtime does.

import type { CuratedModelApi, RefusableRequestParam } from "./catalogue-format.js";

export type Json = Record<string, unknown>;
type Path = readonly string[];

export const isJsonObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The value at `path`, or undefined. */
export function valueAt(request: Json, path: Path): unknown {
  let at: unknown = request;
  for (const key of path) {
    if (!isJsonObject(at)) {
      return undefined;
    }
    at = at[key];
  }
  return at;
}

/**
 * Sets (or, with undefined, removes) the value at `path`. Every object on the
 * way is copied, never edited: a caller's nested objects may be shared with
 * the body it was given (the Responses forward route copies only the top).
 */
export function setAt(request: Json, path: Path, value: unknown): void {
  const [key, ...rest] = path;
  if (rest.length === 0) {
    if (value === undefined) {
      delete request[key];
    } else {
      request[key] = value;
    }
    return;
  }
  const child = request[key];
  if (!isJsonObject(child)) {
    return;
  }
  const copy = { ...child };
  setAt(copy, rest, value);
  request[key] = copy;
}

/** How one wire carries the fields the contract holds. */
export interface Wire {
  /**
   * How the wire carries a reasoning effort the contract holds: OpenAI's
   * `reasoning_effort` or `reasoning.effort`, or Google's
   * `config.thinkingConfig.thinkingLevel`. Absent: the wire's shaper writes
   * effort from the row (Anthropic, Bedrock) or the stream does (Ollama's `think`).
   */
  effort?: "openai" | "google";
  /** Where each refusable parameter sits; a parameter with no place here is never sent on this wire. */
  params: Partial<Record<RefusableRequestParam, readonly Path[]>>;
  /**
   * Where the wire switches thinking off, as the object holding its type and the type that means off, when no shaper
   * writes it from the row: Anthropic's `thinking: {type: "disabled"}`, which pi-ai writes for a call with no level.
   */
  thinkingDisabled?: { at: Path; type: string };
  /** Where the output cap sits. */
  maxOutput: readonly Path[];
  /** Whether a request forces a tool choice, how to send it as auto, and a forced one (for the gate's sweep). */
  toolChoice?: { forced: (request: Json) => boolean; relax: (request: Json) => void; force: (request: Json) => void };
}

const top = (...keys: string[]): Path[] => keys.map((key) => [key]);

/**
 * A forced choice is "required", one named tool, or a list of allowed tools in
 * required mode; the list is kept when it is relaxed, in auto mode.
 */
const OPENAI_TOOL_CHOICE: NonNullable<Wire["toolChoice"]> = {
  forced: (r) =>
    r.tool_choice === "required" ||
    (isJsonObject(r.tool_choice) && ("mode" in r.tool_choice ? r.tool_choice.mode === "required" : true)),
  relax: (r) => {
    r.tool_choice =
      isJsonObject(r.tool_choice) && "mode" in r.tool_choice ? { ...r.tool_choice, mode: "auto" } : "auto";
  },
  force: (r) => {
    r.tool_choice = "required";
  },
};

const OPENAI_RESPONSES: Wire = {
  effort: "openai",
  params: {
    temperature: top("temperature"),
    top_p: top("top_p"),
    parallel_tool_calls: top("parallel_tool_calls"),
    verbosity: [["text", "verbosity"]],
  },
  maxOutput: top("max_output_tokens"),
  toolChoice: OPENAI_TOOL_CHOICE,
};

/**
 * The wires the contract knows: every api a row can name (so a new one in the
 * format is a compile error until it has a wire here), and Azure's Responses
 * wire, which a configured provider can use.
 */
const WIRES: Readonly<Record<CuratedModelApi | "azure-openai-responses", Wire>> = {
  "openai-completions": {
    effort: "openai",
    params: {
      temperature: top("temperature"),
      top_p: top("top_p"),
      top_k: top("top_k"),
      parallel_tool_calls: top("parallel_tool_calls"),
      verbosity: top("verbosity"),
    },
    maxOutput: top("max_tokens", "max_completion_tokens"),
    toolChoice: OPENAI_TOOL_CHOICE,
  },
  "openai-responses": OPENAI_RESPONSES,
  "openai-codex-responses": OPENAI_RESPONSES,
  "azure-openai-responses": OPENAI_RESPONSES,
  "anthropic-messages": {
    params: { temperature: top("temperature"), top_p: top("top_p"), top_k: top("top_k") },
    thinkingDisabled: { at: ["thinking"], type: "disabled" },
    maxOutput: top("max_tokens"),
    toolChoice: {
      forced: (r) => isJsonObject(r.tool_choice) && (r.tool_choice.type === "any" || r.tool_choice.type === "tool"),
      relax: (r) => {
        const { name: _name, ...rest } = r.tool_choice as Json;
        r.tool_choice = { ...rest, type: "auto" };
      },
      force: (r) => {
        r.tool_choice = { type: "any" };
      },
    },
  },
  "google-generative-ai": {
    effort: "google",
    params: { temperature: [["config", "temperature"]], top_p: [["config", "topP"]], top_k: [["config", "topK"]] },
    maxOutput: [["config", "maxOutputTokens"]],
    toolChoice: {
      forced: (r) => valueAt(r, ["config", "toolConfig", "functionCallingConfig", "mode"]) === "ANY",
      relax: (r) => setAt(r, ["config", "toolConfig", "functionCallingConfig"], { mode: "AUTO" }),
      force: (r) => {
        r.config = {
          ...(isJsonObject(r.config) ? r.config : {}),
          toolConfig: { functionCallingConfig: { mode: "ANY" } },
        };
      },
    },
  },
  "bedrock-converse-stream": {
    params: {
      temperature: [["inferenceConfig", "temperature"]],
      top_p: [["inferenceConfig", "topP"]],
      top_k: [["additionalModelRequestFields", "top_k"]],
    },
    maxOutput: [["inferenceConfig", "maxTokens"]],
    toolChoice: {
      forced: (r) => {
        const choice = valueAt(r, ["toolConfig", "toolChoice"]);
        return isJsonObject(choice) && ("any" in choice || "tool" in choice);
      },
      relax: (r) => setAt(r, ["toolConfig", "toolChoice"], { auto: {} }),
      force: (r) => {
        r.toolConfig = { ...(isJsonObject(r.toolConfig) ? r.toolConfig : {}), toolChoice: { any: {} } };
      },
    },
  },
  // The Ollama stream (agents/ollama-stream.ts) sends no tool choice.
  ollama: {
    params: { temperature: [["options", "temperature"]], top_p: [["options", "top_p"]], top_k: [["options", "top_k"]] },
    maxOutput: [["options", "num_predict"]],
  },
};

/** How requests on `api` carry the contract's fields; undefined for an api the contract does not know. */
export function requestWire(api: string): Wire | undefined {
  return Object.hasOwn(WIRES, api) ? WIRES[api as keyof typeof WIRES] : undefined;
}
