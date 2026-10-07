// The engine chunk stays out of the entry and the chat page (DESIGN.md 3): no
// first-party ui-cards file and no `@a2ui/web_core` subpath in either closure,
// while the spike page's own closure does carry them, so the absence is not an
// accident of the files not being built.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

type Closure = { files: string[]; packages: string[] };
type EagerGraph = { entry: Closure; routes: Record<string, Closure>; lazy: string[] };

const uiRoot = path.resolve(__dirname, "../../../..");
const HOME = "src/pages/Index.tsx";
const SPIKE = "src/components/ui-cards/spike/SpikePage.tsx";
const ENGINE = "src/components/ui-cards/host/engine.ts";

function eagerGraph(routes: string[]): EagerGraph {
  const args = [path.join(uiRoot, "scripts", "eager-graph.mjs"), ...routes.flatMap((route) => ["--route", route])];
  return JSON.parse(execFileSync(process.execPath, args, { cwd: uiRoot, encoding: "utf8" })) as EagerGraph;
}

/** Every .ts and .tsx file under a directory, tests included, so a stray import in a test fails too. */
function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx|mjs)$/.test(entry.name) ? [full] : [];
  });
}

const isCards = (file: string) => file.startsWith("src/components/ui-cards/");
const isEngine = (name: string) => name.startsWith("@a2ui/");

describe("the engine chunk and the eager graph", () => {
  const graph = eagerGraph([HOME, SPIKE]);

  it("finds the spike page and the adapter in the build, so the checks below cannot pass by missing them", () => {
    expect(graph.lazy).toContain(SPIKE);
    expect(graph.lazy).toContain(ENGINE);
    const spike = graph.routes[SPIKE];
    expect(spike.files).toContain(ENGINE);
    expect(spike.packages.filter(isEngine)).toEqual([
      "@a2ui/web_core/catalog",
      "@a2ui/web_core/processing",
      "@a2ui/web_core/reactivity",
      "@a2ui/web_core/resolution",
    ]);
  });

  it("keeps the engine out of the entry", () => {
    expect(graph.entry.files.filter(isCards)).toEqual([]);
    expect(graph.entry.packages.filter(isEngine)).toEqual([]);
  });

  it("keeps the engine off the home and chat page", () => {
    const home = graph.routes[HOME];
    expect(home.files.filter(isCards)).toEqual([]);
    expect(home.packages.filter(isEngine)).toEqual([]);
  });

  it("imports the package from the adapter and nowhere else in ui/src", () => {
    const importers = sourceFiles(path.join(uiRoot, "src"))
      .filter((file) => /\bfrom\s*["']@a2ui\/|import\s*\(\s*["']@a2ui\//.test(fs.readFileSync(file, "utf8")))
      .map((file) => path.relative(uiRoot, file))
      .sort();
    expect(importers).toEqual([ENGINE]);
  });
});
