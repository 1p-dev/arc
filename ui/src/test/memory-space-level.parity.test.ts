import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MEMORY_SPACE_LEVELS, MEMORY_SPACE_LEVEL_LABELS } from "@/lib/memory-space-level";

/**
 * The level ids and their words are the runtime's (`runtime/src/memory-providers/space-facts.ts`); the UI keeps a
 * copy because it cannot import across the wire. This fails when the copy drifts.
 */
const source = readFileSync("../runtime/src/memory-providers/space-facts.ts", "utf8");

describe("the space levels", () => {
  it("are the runtime's, in the runtime's order, with its words", () => {
    const levels = /SPACE_LEVELS\s*=\s*\[([^\]]*)\]/.exec(source)?.[1].match(/"(\w+)"/g)?.map((word) => word.slice(1, -1));
    expect(MEMORY_SPACE_LEVELS).toEqual(levels);
    const labels = Object.fromEntries(
      [...(/SPACE_LEVEL_LABELS[^{]*\{([^}]*)\}/.exec(source)?.[1] ?? "").matchAll(/(\w+):\s*"([^"]+)"/g)].map((match) => [match[1], match[2]]),
    );
    expect(MEMORY_SPACE_LEVEL_LABELS).toEqual(labels);
  });
});
