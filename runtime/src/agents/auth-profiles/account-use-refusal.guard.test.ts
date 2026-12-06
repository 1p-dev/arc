import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The Use in Arc decider is asked by the routing core on every turn (Use in Arc, T-1206, review of #1020): it must not
// load the plugin runtime. This walks the leaf's static imports, every module it reaches in `src/`, and fails on any
// path under `plugins/`.

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const LEAF = path.join(SRC, "agents/auth-profiles/account-use-refusal.ts");

const STATIC_IMPORT = /^\s*(?:import|export)\s+(?!type\b)[^;]*?\sfrom\s+"(\.[^"]+)"/gm;
const SIDE_EFFECT_IMPORT = /^\s*import\s+"(\.[^"]+)"/gm;

function resolveImport(from: string, spec: string): string | undefined {
  const base = path.resolve(path.dirname(from), spec);
  for (const candidate of [base.replace(/\.js$/, ".ts"), base.replace(/\.mjs$/, ".mts"), `${base}.ts`, base]) {
    if (candidate.startsWith(SRC) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return undefined;
}

function reachable(entry: string): Map<string, string> {
  const seen = new Map<string, string>([[entry, "(leaf)"]]);
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.shift() as string;
    const text = fs.readFileSync(file, "utf8");
    for (const pattern of [STATIC_IMPORT, SIDE_EFFECT_IMPORT]) {
      for (const match of text.matchAll(pattern)) {
        const target = resolveImport(file, match[1] as string);
        if (target && !seen.has(target)) {
          seen.set(target, path.relative(SRC, file));
          queue.push(target);
        }
      }
    }
  }
  return seen;
}

describe("the Use in Arc decider is a leaf", () => {
  it("reaches no module of the plugin runtime", () => {
    const graph = reachable(LEAF);
    const plugins = [...graph.entries()]
      .map(([file, from]) => [path.relative(SRC, file), from] as const)
      .filter(([file]) => file.startsWith("plugins/"))
      .map(([file, from]) => `${file} (from ${from})`);
    expect(plugins).toEqual([]);
  });

  it("does not import the agents switch's reader", () => {
    expect([...reachable(LEAF).keys()].map((file) => path.relative(SRC, file))).not.toContain(
      "agents/auth-profiles/agent-use.ts",
    );
  });
});
