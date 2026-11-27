import { z } from "zod";
import {
  canonicaliseParameterSpellings,
  describeUnknownParameters,
  findUnknownParameters,
  readLegacyRefsInToolArguments,
  ToolArgumentRefusalError,
} from "../agents/tools/tool-arguments.js";
import { PlatformRefusalError } from "../agents/tools/tool-refusal.js";
import { McpToolError } from "./tool-definition.js";

export type McpCheckableTool = {
  name: string;
  inputSchema: z.ZodRawShape;
  prepareArguments?: (args: unknown) => unknown;
};

export type PrepareCheckedMcpToolArgumentsOptions = {
  /** Extra sentence appended to a schema validation error (e.g. a `tools_search` hint in `tools_call`). */
  schemaErrorSuffix?: string;
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Checks and prepares raw MCP tool arguments against the tool's declared schema
 * before the tool runs, using the same rules as the agent runtime
 * (`agents/tools/tool-arguments.ts`):
 *
 * 1. Legacy provider refs (`easy`, `openclaw`) are read as `player-one`.
 * 2. The tool's own `prepareArguments` runs first (renamed-parameter aliases or
 *    tool-specific argument refusals such as `workspace_read_file` line ranges).
 * 3. Alternative spellings of declared names (`workspace_id` -> `workspaceId`)
 *    are canonicalized when the declared name is not also present.
 * 4. Any remaining undeclared top-level parameter is refused by name with the
 *    nearest declared parameter (never silently stripped by Zod).
 * 5. Declared parameters are validated with `z.object(tool.inputSchema)`.
 *    When both unknown parameters and schema errors exist, both are reported.
 */
export function prepareCheckedMcpToolArguments(
  tool: McpCheckableTool,
  rawArgs: unknown,
  options: PrepareCheckedMcpToolArgumentsOptions = {},
): Record<string, unknown> {
  const initial = rawArgs === undefined ? {} : rawArgs;
  if (!isPlainRecord(initial)) {
    throw new McpToolError("invalid_argument", `Invalid arguments for ${tool.name}: expected an object.`);
  }
  const declared = Object.keys(tool.inputSchema);
  const topLevelSchema = {
    type: "object",
    properties: Object.fromEntries(declared.map((name) => [name, {}])),
  };
  const current = readLegacyRefsInToolArguments(tool.name, initial);
  let prepared: unknown = current;
  if (tool.prepareArguments) {
    try {
      prepared = tool.prepareArguments(current);
    } catch (error) {
      if (error instanceof ToolArgumentRefusalError) {
        throw new McpToolError("invalid_argument", error.envelope.message);
      }
      if (error instanceof PlatformRefusalError) {
        throw new McpToolError("invalid_argument", error.message);
      }
      throw error;
    }
  }
  const canonical = canonicaliseParameterSpellings(topLevelSchema, prepared);
  const unknown = findUnknownParameters(topLevelSchema, canonical);
  const knownRecord =
    unknown.length > 0 && isPlainRecord(canonical)
      ? Object.fromEntries(Object.entries(canonical).filter(([name]) => !unknown.some((entry) => entry.name === name)))
      : canonical;
  const parsed = z.object(tool.inputSchema).safeParse(knownRecord);
  if (unknown.length > 0) {
    const parts = [describeUnknownParameters(tool.name, unknown, declared)];
    if (!parsed.success) {
      parts.push(`Also: Invalid arguments for ${tool.name}: ${z.prettifyError(parsed.error)}`);
    }
    throw new McpToolError("invalid_argument", parts.join("\n"));
  }
  if (!parsed.success) {
    const suffix = options.schemaErrorSuffix ? ` ${options.schemaErrorSuffix}` : "";
    throw new McpToolError(
      "invalid_argument",
      `Invalid arguments for ${tool.name}: ${z.prettifyError(parsed.error)}.${suffix}`,
    );
  }
  return parsed.data;
}
