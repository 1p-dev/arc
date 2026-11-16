import { describe, expect, it } from "vitest";
import { assignVendorGroups, groupRank, packageOf } from "../../scripts/vendor-chunks";

/**
 * The vendor chunks (scripts/vendor-chunks.ts) take only what the entry loads statically, and their groups are
 * ordered so that no vendor chunk imports a later one or the entry: a cycle between chunks leaves their evaluation
 * order to Rollup's guess. The first build with three plain groups had one (`vaul` in `vendor` imported Radix in
 * `vendor-ui`, whose `react-remove-scroll` imported `tslib` back from `vendor`). The second walked through
 * `lucide-react`'s re-export barrel and put the icons only lazy pages draw into `vendor-ui`.
 */

const nm = (pkg: string, file = "index.js") => `/ui/node_modules/${pkg}/${file}`;
const ENTRY = "/ui/index.html";
const GRAPH: Record<string, string[]> = {
  [ENTRY]: ["/ui/src/main.tsx"],
  "/ui/src/main.tsx": [nm("react-dom"), "/ui/src/App.tsx"],
  "/ui/src/App.tsx": [nm("react"), nm("vaul"), nm("@radix-ui/react-dialog"), "/ui/src/components/Layout.tsx", nm("lucide-react")],
  // The icon set's entry file only re-exports: the build keeps none of its code.
  [nm("lucide-react")]: [nm("lucide-react", "icons/x.js"), nm("lucide-react", "icons/chart.js")],
  "/ui/src/components/Layout.tsx": [nm("react")],
  [nm("react-dom")]: [nm("react"), nm("scheduler"), "\0commonjsHelpers.js"],
  [nm("react")]: ["\0commonjsHelpers.js"],
  [nm("vaul")]: [nm("@radix-ui/react-dialog"), "/ui/src/shims/events.ts"],
  [nm("@radix-ui/react-dialog")]: [nm("react"), nm("react-remove-scroll")],
  [nm("react-remove-scroll")]: [nm("tslib")],
  // Only a lazy page imports this one.
  "/ui/src/pages/Usage.tsx": [nm("recharts"), nm("lucide-react")],
};
const NO_CODE = new Set([ENTRY, nm("lucide-react")]);
const imports = (id: string) => GRAPH[id] ?? [];

describe("the vendor chunks", () => {
  const ranks = assignVendorGroups({ entryIds: [ENTRY], importedIds: imports, hasCode: (id) => !NO_CODE.has(id) });

  it("names packages, scoped ones included, and leaves the app's own files out", () => {
    expect(packageOf(nm("@radix-ui/react-dialog", "dist/index.mjs"))).toBe("@radix-ui/react-dialog");
    expect(packageOf(`\0${nm("react")}?commonjs-proxy`)).toBe("react");
    expect(packageOf("/ui/src/App.tsx")).toBeNull();
    expect(groupRank("react-dom")).toBe(0);
    expect(groupRank("@radix-ui/react-dialog")).toBe(1);
    expect(groupRank("zod")).toBe(2);
  });

  it("groups the entry's packages, and leaves the app's code and lazy libraries to Rollup", () => {
    expect(ranks.get(nm("react"))).toBe(0);
    expect(ranks.get(nm("@radix-ui/react-dialog"))).toBe(1);
    expect(ranks.get(nm("vaul"))).toBe(2);
    expect(ranks.has("/ui/src/App.tsx")).toBe(false);
    expect(ranks.has("/ui/src/components/Layout.tsx")).toBe(false);
    expect(ranks.has(nm("recharts"))).toBe(false);
  });

  it("puts what a vendor chunk imports in its group or an earlier one: helpers, tslib and the app's shims", () => {
    expect(ranks.get("\0commonjsHelpers.js")).toBe(0);
    expect(ranks.get(nm("tslib"))).toBe(1);
    expect(ranks.get("/ui/src/shims/events.ts")).toBe(2);
  });

  it("neither names a re-export barrel nor walks through it, so the icons a lazy page draws stay with it", () => {
    // Rollup takes a named module's static imports into its chunk, so naming the barrel would carry every icon.
    expect(ranks.has(nm("lucide-react"))).toBe(false);
    expect(ranks.has(nm("lucide-react", "icons/chart.js"))).toBe(false);
    expect(ranks.has(nm("lucide-react", "icons/x.js"))).toBe(false);
  });

  it("never lets a grouped module import a later group, or an ungrouped module with code", () => {
    for (const [id, rank] of ranks) {
      for (const next of imports(id)) {
        if (NO_CODE.has(next)) continue;
        expect(ranks.get(next), `${id} -> ${next}`).toBeLessThanOrEqual(rank);
      }
    }
  });
});
