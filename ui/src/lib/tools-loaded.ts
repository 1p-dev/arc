// The carried-call rule is the runtime's canon, which imports nothing (Dockerfile.ui copies the one file).
import { readCarriedToolCall } from "../../../runtime/src/canon/tools-load-call.js";

export const TOOLS_LOADED_MARKER = "[[oc:tools-loaded]]";

export interface ParsedToolsLoaded {
  toolsets: string[];
  tools: string[];
  bumpsRemaining?: number;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function resultRecord(result: unknown): Record<string, unknown> | null {
  if (typeof result === "string") {
    try {
      const parsed: unknown = JSON.parse(result);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : null;
    } catch {
      return null;
    }
  }
  return result && typeof result === "object" && !Array.isArray(result)
    ? result as Record<string, unknown>
    : null;
}

/**
 * Normalises the successful result envelope returned by `tools_load` so tool
 * activity can use the same compact widget as the automatic continuation row.
 * Failure and foreign result shapes deliberately fall back to the generic
 * result renderer, which preserves their diagnostic detail.
 */
export function parseToolsLoadResult(result: unknown): ParsedToolsLoaded | null {
  const data = resultRecord(result);
  if (!data || data.status !== "ok") return null;

  const autoBump = data.autoBump && typeof data.autoBump === "object"
    ? data.autoBump as Record<string, unknown>
    : null;
  return {
    toolsets: stringList(data.toolsets),
    tools: stringList(data.loaded),
    bumpsRemaining: typeof autoBump?.remaining === "number"
      ? autoBump.remaining
      : undefined,
  };
}

/** True when a tools_load returned a coded error or refusal envelope (`{ status: "error", ... }`). */
export function isToolsLoadErrorResult(result: unknown): boolean {
  const data = resultRecord(result);
  return data?.status === "error";
}

/** True only when a successful tools load scheduled the synthetic next turn. */
export function isScheduledToolsLoadResult(result: unknown): boolean {
  const data = resultRecord(result);
  if (!data || data.status !== "ok") return false;
  const autoBump = data.autoBump && typeof data.autoBump === "object"
    ? data.autoBump as Record<string, unknown>
    : null;
  return autoBump?.scheduled === true;
}

/**
 * Detects the auto-continuation marker on a user message and parses its
 * payload. Returns null when the message is a normal user message.
 *
 * A prefixed but damaged historical row still returns an empty payload so the
 * UI can render the plumbing as a compact marker instead of exposing it raw.
 */
export function parseToolsLoadedMarker(text: string): ParsedToolsLoaded | null {
  if (!text.startsWith(TOOLS_LOADED_MARKER)) return null;
  const rest = text.slice(TOOLS_LOADED_MARKER.length).trim();
  if (!rest) return { toolsets: [], tools: [] };
  try {
    const data: unknown = JSON.parse(rest);
    const record = data && typeof data === "object" && !Array.isArray(data)
      ? data as Record<string, unknown>
      : null;
    if (!record) return { toolsets: [], tools: [] };
    return {
      toolsets: stringList(record.toolsets),
      tools: stringList(record.tools),
      bumpsRemaining: typeof record.bumpsRemaining === "number"
        ? record.bumpsRemaining
        : undefined,
    };
  } catch {
    return { toolsets: [], tools: [] };
  }
}

/**
 * Strict marker check for structural transforms. Unlike the display parser,
 * malformed marker-looking user text must not be allowed to bridge messages.
 */
export function isValidToolsLoadedMarker(text: string): boolean {
  if (!text.startsWith(TOOLS_LOADED_MARKER)) return false;
  const rest = text.slice(TOOLS_LOADED_MARKER.length).trim();
  if (!rest) return false;
  try {
    const data: unknown = JSON.parse(rest);
    return Boolean(data && typeof data === "object" && !Array.isArray(data));
  } catch {
    return false;
  }
}

/**
 * A `tools_load` that carries a call, `tools_load({ tools: ["write"], call: {...} })`,
 * is the model's call to that tool: the runtime loads it and runs `call`, and the
 * result is that tool's. Shown as the tool it ran so the card, the progress line
 * and the result read as what happened. Anything else passes through unchanged.
 *
 * Which loads carry a call that ran is the canon's verdict (`readCarriedToolCall` in
 * runtime/src/canon/tools-load-call.ts), the same one the runtime's card rebuild and
 * live attach read, so the chat and the runtime cannot disagree about it.
 */
export function unwrapToolsLoadCall<A extends Record<string, unknown> | undefined>(
  toolName: string,
  args: A,
): { toolName: string; args: A | Record<string, unknown> } {
  const carried = readCarriedToolCall(toolName, args);
  return carried ? { toolName: carried.name, args: carried.args } : { toolName, args };
}
