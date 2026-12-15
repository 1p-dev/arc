export function collectTextContentBlocks(content: unknown): string[] {
  if (!Array.isArray(content)) {
    return [];
  }
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") {
      continue;
    }
    const rec = block as { type?: unknown; text?: unknown };
    if (rec.type === "text" && typeof rec.text === "string") {
      parts.push(rec.text);
    }
  }
  return parts;
}

/**
 * Prepend a leading header line to the first text block of a message's content
 * (or insert a leading text block when none exists), normalising string content
 * to a single text block without mutating the input array.
 */
export function withContentHeader(content: unknown, header: string): unknown[] {
  const blocks = Array.isArray(content)
    ? [...content]
    : typeof content === "string"
      ? [{ type: "text", text: content }]
      : [];
  const textIndex = blocks.findIndex(
    (block) =>
      !!block &&
      typeof block === "object" &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string",
  );
  if (textIndex === -1) {
    return [{ type: "text", text: header }, ...blocks];
  }
  const block = blocks[textIndex] as { text: string };
  blocks[textIndex] = { ...block, text: `${header}\n${block.text}` };
  return blocks;
}
