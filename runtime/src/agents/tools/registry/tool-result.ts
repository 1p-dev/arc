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
export function jsonToolResultWithBlocks(
  data: unknown,
  blocks: readonly unknown[],
) {
  return {
    content: [
      { type: "text" as const, text: JSON.stringify(data, null, 2) },
      ...blocks,
    ],
  };
}

export function toolErrorResult(
  error: string,
  message: string,
  contentText?: string,
) {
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
