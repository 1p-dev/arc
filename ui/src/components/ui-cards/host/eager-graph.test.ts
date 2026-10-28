// The cards chunk stays out of the entry and the chat page (DESIGN.md 3): the
// chat eager graph carries the mount under ui-cards/chat/ and nothing else of
// ui-cards, and no `@a2ui/web_core` subpath, while the chunk's own closure
// (host/cards-chunk.ts, the dynamic import the mount makes) carries the engine,
// the surface and the views, so the absence is not an accident of the files
// not being built.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

type Closure = { files: string[]; packages: string[] };
type EagerGraph = { entry: Closure; routes: Record<string, Closure>; lazy: string[] };

const uiRoot = path.resolve(__dirname, "../../../..");
const HOME = "src/pages/Index.tsx";
const CHUNK = "src/components/ui-cards/host/cards-chunk.ts";
const ENGINE = "src/components/ui-cards/host/engine.ts";
const SURFACE = "src/components/ui-cards/UiSurface.tsx";
const MOUNT = "src/components/ui-cards/chat/UiCardEntry.tsx";
const REGISTRATION = "src/components/assistant-ui/thread/AssistantMessage.tsx";
const GATE = "src/components/ui-cards/host/gates/mount.tsx";
const GATE_SAMPLE = "src/components/ui-cards/host/gates/sample.ts";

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
/** The mount and its helpers are the only ui-cards files a page may load eagerly. */
const isMount = (file: string) => file.startsWith("src/components/ui-cards/chat/");
/**
 * The cards' motion primitives, which the chat's todo card shares for its folding detail
 * (8bb88149dd): no engine, surface or view, so the chat page may load them.
 */
const SHARED_MOTION = new Set(["src/components/ui-cards/components/motion.ts", "src/components/ui-cards/components/reveal.ts"]);
const isEngine = (name: string) => name.startsWith("@a2ui/");

describe("the cards chunk and the eager graph", () => {
  const graph = eagerGraph([HOME, CHUNK, GATE]);

  it("finds the chunk, the surface, the views and the adapter in the build, so the checks below cannot pass by missing them", () => {
    expect(graph.lazy).toContain(CHUNK);
    expect(graph.lazy).toContain(ENGINE);
    expect(graph.lazy).toContain(SURFACE);
    const chunk = graph.routes[CHUNK];
    expect(chunk.files).toContain(ENGINE);
    expect(chunk.files).toContain(SURFACE);
    expect(chunk.files).toContain("src/components/ui-cards/host/registry.ts");
    expect(chunk.files).toContain("src/components/ui-cards/components/Button.tsx");
    // The applier works on the engine's state model directly: no `./processing`, whose version-adapter
    // factory pulls the v0.8 and v1.0 adapters and message schemas, the RPC handler and the capability generator.
    expect(chunk.packages.filter(isEngine)).toEqual([
      "@a2ui/web_core/catalog",
      "@a2ui/web_core/errors",
      "@a2ui/web_core/reactivity",
      "@a2ui/web_core/resolution",
      "@a2ui/web_core/state",
      "@a2ui/web_core/validation",
    ]);
  });

  it("keeps the gates' page out of the chunk, in a chunk of its own that imports nothing of the cards", () => {
    // Only the headless gates open it (gates/serve-dist.mjs); a chat that draws a card never loads it.
    expect(graph.lazy).toContain(GATE);
    expect(graph.routes[CHUNK].files).not.toContain(GATE);
    expect(graph.routes[CHUNK].files).not.toContain(GATE_SAMPLE);
    // It is handed the surface, the entrance and the catalogue's version: a static import of any of them would make
    // the cards chunk a shared chunk with minified export names, and the gates could not call it by name.
    expect(graph.routes[GATE].files.filter(isCards).sort()).toEqual([GATE, GATE_SAMPLE]);
    expect(graph.routes[GATE].packages.filter(isEngine)).toEqual([]);
  });

  it("keeps the engine out of the entry", () => {
    expect(graph.entry.files.filter((file) => isCards(file) && !isMount(file))).toEqual([]);
    expect(graph.entry.packages.filter(isEngine)).toEqual([]);
  });

  it("mounts the card in the chat page through the mount alone, with no engine, surface or view beside it", () => {
    const home = graph.routes[HOME];
    expect(home.files).toContain(REGISTRATION);
    expect(home.files).toContain(MOUNT);
    expect(home.files.filter((file) => isCards(file) && !isMount(file) && !SHARED_MOTION.has(file))).toEqual([]);
    expect(home.packages.filter(isEngine)).toEqual([]);
  });

  it("imports the package from the adapter and nowhere else in ui/src, but for the applier's parity test", () => {
    const importers = sourceFiles(path.join(uiRoot, "src"))
      .filter((file) => /\bfrom\s*["']@a2ui\/|import\s*\(\s*["']@a2ui\//.test(fs.readFileSync(file, "utf8")))
      .map((file) => path.relative(uiRoot, file))
      .sort();
    // engine.parity.test.ts runs the engine's own MessageProcessor (Lit-free `./processing`) as the
    // reference the lean applier is held to; it is a test and never reaches a chunk.
    expect(importers).toEqual(["src/components/ui-cards/host/engine.parity.test.ts", ENGINE]);
  });

  it("imports the canon catalogue from host/canon.ts and nowhere else in ui/src", () => {
    const importers = sourceFiles(path.join(uiRoot, "src"))
      .filter((file) => /["']@canon\//.test(fs.readFileSync(file, "utf8")))
      .map((file) => path.relative(uiRoot, file))
      .sort();
    expect(importers).toEqual(["src/components/ui-cards/host/canon.ts"]);
  });
});
