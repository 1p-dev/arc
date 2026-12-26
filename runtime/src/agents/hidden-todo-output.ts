/**
 * What of a `todo` call's raw output a channel may show. Full verbose output
 * sends every tool's result to the chat, and a hidden TODO list is one the
 * person is not shown, so a result that carries one is left out, and an index
 * of the lists loses the hidden ones.
 */
import { readCarriedToolCall } from "../canon/tools-load-call.js";
import { extractToolResultText, sanitizeToolResult } from "./pi-embedded-subscribe.tools.js";

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** The arguments of a `todo` call, called by name or carried by a `tools_load`. */
function todoCallArgs(toolName: string, args: unknown): Record<string, unknown> | undefined {
  const call = readCarriedToolCall(toolName, args) ?? { name: toolName, args: record(args) ?? {} };
  return call.name === "todo" ? call.args : undefined;
}

/**
 * The output text to send for a finished call, or undefined to send none. Any
 * other tool's text, and a `todo` result with nothing hidden in it, comes back
 * as it was given. A result that cannot be read is left out when its call named
 * a list, since that list may be a hidden one.
 */
export function outputWithoutHiddenTodos(params: {
  toolName: string;
  args: unknown;
  result: unknown;
  outputText: string;
}): string | undefined {
  const args = todoCallArgs(params.toolName, params.args);
  if (!args) {
    return params.outputText;
  }
  const payload = record(record(params.result)?.details);
  if (!payload) {
    return args.list === undefined ? params.outputText : undefined;
  }
  if (payload.hiddenList !== undefined || record(payload.current)?.hiddenList !== undefined) {
    return undefined;
  }
  if (!Array.isArray(payload.lists)) {
    return params.outputText;
  }
  const { lists, ...rest } = payload;
  const shown = (lists as unknown[]).filter((list) => record(list)?.hidden === false);
  if (shown.length === (lists as unknown[]).length) {
    return params.outputText;
  }
  const text = JSON.stringify(shown.length > 0 ? { ...rest, lists: shown } : rest, null, 2);
  return extractToolResultText(sanitizeToolResult({ content: [{ type: "text", text }] }));
}
