/**
 * The model's tool-call arguments, checked once for every tool before the tool
 * runs.
 *
 * AN ARGUMENT ERROR READ AS A FAULT (v0.3.280 shakedown on the Kubernetes dev
 * tenant). The model runner validates arguments before `execute` and turns a
 * failure into a bare sentence ("Validation failed for tool ..."), so the
 * save_memory nudge treated the agent's own malformed call as a lesson to
 * distil, and main went off to write a memory about a mistyped
 * `context_search` argument. The runner keeps only `error.message` from
 * whatever it catches, so a class or a field on the error cannot reach a
 * reader. The refusal therefore travels as the coded envelope every other
 * refusal uses, `{status:"error", tool, error:"invalid_argument", message}`,
 * serialised into that message: `tool-refusal.ts` reads the code from a text
 * block, and `invalid_argument` is in its refusal set. The verdict is the code,
 * never the sentence.
 *
 * The schema check is the runner's own (`validateToolArguments`), run here
 * first so its answer is coded too. When it passes here it passes again in the
 * runner, on the same arguments, with the same coercions.
 */

import { validateToolArguments } from "@earendil-works/pi-ai";

/** The refusal code an argument the tool cannot take is answered with. In
 *  `PLATFORM_REFUSAL_CODES`, so it never arms the save_memory nudge. */
export const TOOL_ARGUMENT_REFUSAL_CODE = "invalid_argument";

/** The validator's message ends with the whole call echoed back; the model
 *  already has its call, and a long `content` would make the envelope too big
 *  for the refusal reader to parse. */
const MAX_VALIDATOR_MESSAGE_CHARS = 2_000;

type SchemaRecord = Record<string, unknown>;

function asSchema(value: unknown): SchemaRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as SchemaRecord) : undefined;
}

function validatorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  // Drop the echoed call (see MAX_VALIDATOR_MESSAGE_CHARS). Display only: the
  // verdict was taken when the validator threw.
  const echo = raw.indexOf("\n\nReceived arguments:");
  const kept = (echo >= 0 ? raw.slice(0, echo) : raw).trim();
  return kept.length > MAX_VALIDATOR_MESSAGE_CHARS ? `${kept.slice(0, MAX_VALIDATOR_MESSAGE_CHARS)}...` : kept;
}

/** The thrown form of an argument refusal: the coded envelope, serialised. */
export function toolArgumentRefusalError(toolName: string, message: string): Error {
  return new Error(
    JSON.stringify({ status: "error", tool: toolName, error: TOOL_ARGUMENT_REFUSAL_CODE, message }, null, 2),
  );
}

export interface CheckableTool {
  name: string;
  description?: string;
  parameters?: unknown;
}

/**
 * Refuse a call the tool cannot take; return nothing when it can.
 *
 * Throws `toolArgumentRefusalError`.
 */
export function assertToolArguments(tool: CheckableTool, args: unknown): void {
  if (!asSchema(tool.parameters)) {
    return;
  }
  try {
    validateToolArguments(
      { name: tool.name, description: tool.description ?? "", parameters: tool.parameters as never },
      { type: "toolCall", id: "", name: tool.name, arguments: (args ?? {}) as Record<string, unknown> },
    );
  } catch (error) {
    throw toolArgumentRefusalError(
      tool.name,
      `${validatorMessage(error)}\nThe call did not run. Correct the arguments and call it again.`,
    );
  }
}

/**
 * The `prepareArguments` every tool is given: the tool's own preparation
 * (aliases, legacy shapes), then the check. The check sees what the tool
 * would see, so an alias the tool maps is never refused.
 */
export function prepareCheckedToolArguments(
  tool: CheckableTool & { prepareArguments?: (args: unknown) => unknown },
  args: unknown,
): unknown {
  const prepared = tool.prepareArguments ? tool.prepareArguments(args) : args;
  assertToolArguments(tool, prepared);
  return prepared;
}
