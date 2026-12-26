/**
 * Text a page shows that has the shape of a known credential (`canon/token-shapes.ts`): a new API key on a provider's
 * page, a client secret, a JWT in a link. It is masked in every text snapshot, whichever browser took it and whether or
 * not it sits in a field; which fields are secret is `secret-fields.ts`.
 */

import { redactSensitiveText, TOKEN_SHAPE_PATTERNS, toRedactPatternString } from "../logging/redact.js";

const PEM_SOURCE = TOKEN_SHAPE_PATTERNS.find((source) => source.startsWith("-----BEGIN "));
const PEM_BLOCK_RE = PEM_SOURCE ? new RegExp(PEM_SOURCE, "gi") : null;
const KEY_SHAPES = {
  mode: "tools" as const,
  patterns: TOKEN_SHAPE_PATTERNS.map((source) => toRedactPatternString(source)),
  // Nothing of the key is kept: the text goes to the model and the transcript.
  fullMask: true,
};

/** The text with each credential-shaped part replaced by `***`. */
export function maskKeyShapes(text: string): string {
  // Multi-line PEM blocks span lines, so mask them before the line-by-line pass (which avoids the redactor's
  // fixed-size chunk cuts splitting a single-line key in half).
  const withoutPem = PEM_BLOCK_RE && /-----BEGIN /i.test(text) ? text.replace(PEM_BLOCK_RE, "***") : text;
  return withoutPem
    .split("\n")
    .map((line) => redactSensitiveText(line, KEY_SHAPES))
    .join("\n");
}

/** The same for raw accessibility nodes, whose text is in their name, value and description. */
export function maskNodeKeyShapes<T extends { name?: string; value?: string; description?: string }>(nodes: T[]): T[] {
  return nodes.map((node) => ({
    ...node,
    ...(node.name ? { name: maskKeyShapes(node.name) } : {}),
    ...(node.value ? { value: maskKeyShapes(node.value) } : {}),
    ...(node.description ? { description: maskKeyShapes(node.description) } : {}),
  }));
}
