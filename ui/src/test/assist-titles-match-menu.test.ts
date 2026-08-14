import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { globSync } from "node:fs";
import { ADMIN_NAV, MAIN_NAV, type NavNode } from "@/components/nav/nav-tree";

/**
 * The assist panel heads itself with the surface's title ("Agent Models Chat"),
 * so a title that names a page must be capitalised exactly as the menu row is.
 * "Agent models Chat" beside an "Agent Models" menu row reads as a different
 * thing.
 */
function labels(tree: readonly NavNode[]): string[] {
  return tree.flatMap((node) => [node.label, ...(node.children ?? []).map((c) => c.label)]);
}

describe("assist panel titles", () => {
  it("match their menu label's capitalisation", () => {
    const byLower = new Map(
      [...labels(MAIN_NAV), ...labels(ADMIN_NAV)].map((l) => [l.toLowerCase(), l]),
    );

    const files = globSync("src/**/*.{ts,tsx}", { exclude: (p) => p.includes("/test/") });
    const wrong: string[] = [];
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      for (const [, title] of source.matchAll(/title: "([^"]+)"/g)) {
        const expected = byLower.get(title.toLowerCase());
        if (expected && expected !== title) wrong.push(`${file}: "${title}" should be "${expected}"`);
      }
    }
    expect(wrong).toEqual([]);
  });
});
