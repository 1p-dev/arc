import type { ToolCall } from "@earendil-works/pi-ai";
import { ProtocolRequestError } from "./protocol-proxy-errors.js";
import { isObject, type JsonObject } from "./protocol-proxy-shared.js";

/**
 * Chat Completions' `custom` tools on the route that translates.
 *
 * A custom tool takes free text instead of JSON arguments. GitHub Copilot CLI offers its `apply_patch` that way to every
 * GPT-5 and later model, on the chat-completions wire too, while the provider layer behind this route carries function
 * tools only. So such a tool goes to the model as a function with one text field, and the model's call goes back to the
 * caller as the custom call it declared. A grammar cannot be enforced on a function's argument, so it is told to the
 * model in the tool's description instead; the caller's own tool still refuses text that does not follow it.
 */

const INPUT_FIELD = "input";

const INPUT_SCHEMA = {
  type: "object",
  properties: { [INPUT_FIELD]: { type: "string", description: "The tool's whole input, as plain text." } },
  required: [INPUT_FIELD],
  additionalProperties: false,
};

/** A custom tool, call or choice keeps its fields under `custom`, as a function's are under `function`. */
function customFields(raw: JsonObject): JsonObject {
  return isObject(raw.custom) ? raw.custom : raw;
}

function describeCustomTool(custom: JsonObject): string {
  const parts = [
    ...(typeof custom.description === "string" && custom.description ? [custom.description] : []),
    `Put the text this tool takes in \`${INPUT_FIELD}\`, exactly as the tool expects it.`,
  ];
  const format = isObject(custom.format) ? custom.format : undefined;
  const grammar = format?.type === "grammar" ? (isObject(format.grammar) ? format.grammar : format) : undefined;
  if (typeof grammar?.definition === "string") {
    const syntax = typeof grammar.syntax === "string" ? `${grammar.syntax} ` : "";
    parts.push(`It must follow this ${syntax}grammar:\n${grammar.definition}`);
  }
  return parts.join("\n\n");
}

/** `tools` with each custom tool as a function tool, and the names of those, to turn the model's calls back. */
export function customToolsAsFunctions(tools: unknown): { tools: unknown; customNames: ReadonlySet<string> } {
  const customNames = new Set<string>();
  if (!Array.isArray(tools)) {
    return { tools, customNames };
  }
  const translated = tools.map((tool: unknown) => {
    if (!isObject(tool) || tool.type !== "custom") {
      return tool;
    }
    const custom = customFields(tool);
    if (typeof custom.name === "string") {
      customNames.add(custom.name.trim());
    }
    return {
      type: "function",
      function: { name: custom.name, description: describeCustomTool(custom), parameters: INPUT_SCHEMA },
    };
  });
  return { tools: translated, customNames };
}

/** A `tool_choice` that names a custom tool, as one that names its function. */
export function customToolChoiceAsFunction(choice: unknown): unknown {
  return isObject(choice) && choice.type === "custom"
    ? { type: "function", function: { name: customFields(choice).name } }
    : choice;
}

/** A tool call replayed in the history: a custom one as the function call the model made. */
export function customCallAsFunction(call: unknown, label: string): unknown {
  if (!isObject(call) || call.type !== "custom") {
    return call;
  }
  const custom = customFields(call);
  if (typeof custom.input !== "string") {
    throw new ProtocolRequestError(400, `Missing required field: \`${label}.custom.input\`.`);
  }
  return { id: call.id, type: "function", function: { name: custom.name, arguments: { [INPUT_FIELD]: custom.input } } };
}

/** The model's call as the caller reads it: a custom call for a tool it declared as one, a function call otherwise. */
export function chatToolCall(call: ToolCall, customNames: ReadonlySet<string>): JsonObject {
  if (!customNames.has(call.name)) {
    return {
      id: call.id,
      type: "function",
      function: { name: call.name, arguments: JSON.stringify(call.arguments) },
    };
  }
  const input: unknown = call.arguments[INPUT_FIELD];
  // Arguments without the text go back whole: the caller's tool refuses them and the model reads why.
  return {
    id: call.id,
    type: "custom",
    custom: { name: call.name, input: typeof input === "string" ? input : JSON.stringify(call.arguments) },
  };
}
