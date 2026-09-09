import { TOOL_REFUSAL_RESULT_FIELD } from "../tool-refusal.js";

export function jsonToolResult(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  };
}

/**
 * A JSON payload plus extra content blocks, for a tool whose result is partly
 * something a model looks at rather than reads.
 *
 * `jsonToolResult` serialises everything into a single text block, so an image
 * cannot travel as a field of the payload -- base64 in a text block is billed
 * as tokens and is invisible. The metadata stays in the text block, where
 * every existing reader still finds it, and the image follows as its own
 * block.
 */
export function jsonToolResultWithBlocks(data: unknown, blocks: readonly unknown[]) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }, ...blocks],
  };
}

export function toolErrorResult(error: string, message: string, contentText?: string) {
  const details = { status: "error" as const, error, message };
  return {
    content: [
      {
        type: "text" as const,
        text: contentText ?? JSON.stringify(details, null, 2),
      },
    ],
    details,
  };
}

/**
 * The RETURN path's twin of `PlatformRefusalError`, and the reason the
 * vocabulary no longer has to grow for every new refusal.
 *
 * A tool that THROWS a deliberate refusal marks it at birth
 * (`PlatformRefusalError`), and the boundary reads the mark rather than the
 * sentence. A tool that RETURNS one had no such thing: the boundary could only
 * recognise it by looking the code up in `PLATFORM_REFUSAL_CODES`, so every
 * refusal the list had not been told about became a turn failure. That is the
 * defect five commits fixed one producer at a time -- `d1bd0f67a`, then
 * `39367d8d3` / `db1f144b6`, then `c1f3f4de6`, then `24ca5c197` -- and the mai
 * probe of 0.3.213 (abnormality 1) found the sixth producer waiting:
 * `protected_path`, from the Workspace structural guard, behind the full
 * save_memory banner.
 *
 * So the return path gets the same structural mark. A refusal built here is a
 * refusal to every downstream reader WITHOUT the vocabulary being consulted,
 * which is what stops the list from being the single point of failure. The
 * vocabulary stays for the envelopes this runtime does not build -- a plugin
 * tool's result, the Vault's `reason` -- and the guard beside `tool-refusal.ts`
 * keeps the two in step.
 *
 * The text block is deliberately identical to `toolErrorResult`'s: the mark is
 * a fact about the envelope, for the platform, and the model reads exactly what
 * the tool wrote.
 */
export function toolRefusalResult(error: string, message: string, contentText?: string) {
  const wire = { status: "error" as const, error, message };
  return {
    content: [
      {
        type: "text" as const,
        text: contentText ?? JSON.stringify(wire, null, 2),
      },
    ],
    details: { ...wire, [TOOL_REFUSAL_RESULT_FIELD]: true },
  };
}
