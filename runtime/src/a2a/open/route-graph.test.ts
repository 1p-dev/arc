/**
 * THE MECHANICAL PROOF OF THE TWO-HANDLERS PROPERTY.
 *
 * The design's central structural claim is that a paired publication cannot be
 * reached the open way and an open one cannot be reached the paired way,
 * because they are two handlers on two paths rather than one handler with a
 * flag. Every other test in this lane can only sample that claim one request at
 * a time. This one settles it, by walking real files from disk.
 *
 * `lanes/08r-review-open-publications.md` names this as the one thing a test can
 * prove absolutely, and the reviewer of chunk B is told to attack exactly it,
 * so it is written to be attacked: it walks REAL files, it fails if it cannot
 * find them, and it carries positive controls that would catch a walker which
 * silently visits nothing or a classifier which silently calls everything a
 * type.
 *
 * ## The claim, and why it is this claim and not the one it started as
 *
 * It started as "the open route's closure contains neither `service.ts` nor
 * `wire/envelope.ts`", bounded to `a2a/`, and it was true while the POST arm
 * was dark. It cannot survive the route reaching a handler that delivers, and
 * the reason is not a weakness in the route: the design asks for a route that
 * does not reach the envelope reader AND for a visitor's message to become a
 * turn through the one ingress, and the ingress reads the envelope
 * (`resolveA2aWireAuthor`) and asks `service.ts` whether a chat's agent runs
 * here (`dispatch/remote-execution.ts`). So does the reply stream, which writes
 * an envelope on outbound frames. A second ingress of our own would be a second
 * owner of "how a remote message becomes a turn", which `AGENTS.md` forbids by
 * name and which is worse than the test it would save.
 *
 * So the claim is the strongest one that is TRUE of a route that delivers
 * (`{a80}`, rulings of 2026-09-21), and each part fails for a real reason:
 *
 *   1  no module the open REQUEST PATH owns imports either forbidden module
 *      directly, by any kind of import;
 *   2  by VALUE import -- the only kind that can run anything -- the path
 *      reaches them through EXACTLY two named seams, and with those cut it
 *      reaches neither;
 *   3  a further seam reddens this file, which is the regression that matters:
 *      wiring `authorizeA2aRequest` into the open route would be exactly that;
 *   4  by `import type` there is EXACTLY one further edge, named rather than
 *      ignored, and it reaches the envelope's types and never the authoriser;
 *   5  the paired route reaches both by value, so none of the above is
 *      measuring a walker that finds nothing.
 *
 * ## "Owns" means the request path, and that is checked, not assumed
 *
 * The ruling was first worded "nothing under `a2a/open/`". That is false of the
 * tree and has been since chunk A: `open/lifecycle.ts` imports
 * `ensureSelfA2aPeer` and `open/manage.ts` imports `revokeA2aGrantById`
 * directly from `a2a/service.ts`, where both are DEFINED, so it is a genuine
 * dependency and not the re-export defect `http/request-url.ts` once had. They
 * are the MANAGEMENT side -- opening, suspending, rotating and closing a link,
 * reached from the gateway's RPC and the agent's tool -- and a stranger's
 * request never runs them.
 *
 * So the owned set is the route's closure intersected with the route and
 * `a2a/open/*`, and the narrowing is a FACT THIS FILE ASSERTS: both management
 * modules are absent from the route's closure. The day the route imports
 * either, its direct `service.ts` edge enters the owned set and part 1 reddens.
 *
 * ## Why type-only imports are classified and not skipped
 *
 * A walker that skipped `import type` would be one careless edit away from
 * missing a value import written beside one. So nothing is skipped: every
 * import is followed in one walk, value imports alone in another, and the
 * DIFFERENCE between the two is asserted to be exactly one named edge. The
 * classification is per STATEMENT: `import type { X } from` is type-only and
 * TypeScript erases it whatever the compiler options; `import { type X, y }
 * from` names a value and is followed as one.
 *
 * What is NOT proved here is proved behaviourally, over the real route and the
 * real store: the envelope is stripped from a stranger's body, and the author
 * is built by the server even when the strip is mutated away
 * (`open/visitor-author.test.ts`, `open/route.test.ts`).
 *
 * ## The bound
 *
 * The closure is bounded to `a2a/` and `sharing/`: a public link is a share of
 * kind `agent` since the sharing round (private-repo/1p/plans/shared-documents/ D13), so its
 * store reads the share row through `sharing/store.ts`, and the walk follows
 * it there. Measured, the unrestricted transitive
 * source graph of this route is 2,366 modules: the admission asks the canon
 * resolver whether an agent is sandboxed, that reaches the agent policy
 * surface, and from there essentially the whole runtime. Every module in the
 * tree has that property, so a test asserting its absence could only ever pass
 * for a module that does nothing, and a test correct code cannot satisfy is one
 * somebody eventually deletes.
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, "../..");
const A2A = path.join(SRC, "a2a");
const SHARING = path.join(SRC, "sharing");

const rel = (file: string): string => path.relative(SRC, file).split(path.sep).join("/");
const abs = (spec: string): string => path.join(SRC, spec);

/** The module under examination, and the paired one used as the control. */
const OPEN_ROUTE = abs("a2a/http/open-route.ts");
const PAIRED_ROUTE = abs("a2a/http/protocol-route.ts");
const OPEN_HANDLER = abs("a2a/open/request-handler.ts");

/** What must not be reachable, by the path each module actually lives at. */
const FORBIDDEN = {
  authorize: abs("a2a/service.ts"),
  envelope: abs("a2a/wire/envelope.ts"),
} as const;
const FORBIDDEN_FILES: readonly string[] = Object.values(FORBIDDEN);

type Edge = { from: string; to: string };

/**
 * THE SEAM LIST. Every VALUE edge by which the open request path leaves what it
 * owns and can reach a forbidden module. Each is a collaborator the paired
 * route already uses for the same job, and each is named rather than
 * discovered.
 *
 * Adding to this list is a decision somebody has to make on purpose, in a diff
 * a reviewer reads, which is the whole point of writing it down.
 */
const VALUE_SEAMS: ReadonlyArray<Edge & { why: string }> = [
  {
    from: "a2a/open/request-handler.ts",
    to: "a2a/conversation/ingress.ts",
    why: "the ONE path by which a remote message becomes a turn; a second would be a second owner of that fact",
  },
  {
    from: "a2a/open/request-handler.ts",
    to: "a2a/transport/reply-stream.ts",
    why: "the ONE generator that turns a conversation's replies into A2A frames, shared with paired conversations",
  },
];

/**
 * THE ONE TYPE-ONLY EDGE. `sdk-mapping.ts` names `A2aTaskArtifact` from
 * `transport/types.ts`, which names the envelope's TYPES. Both hops are
 * `import type`, so nothing on this edge survives compilation.
 */
const TYPE_ONLY_EDGES: ReadonlyArray<Edge & { why: string }> = [
  {
    from: "a2a/open/request-handler.ts",
    to: "a2a/transport/sdk-mapping.ts",
    why: "the ONE vocabulary between SDK parts and states and Player One's; it reaches the envelope's TYPES and nothing that runs",
  },
];

/**
 * One import or re-export statement with a specifier.
 *
 * THE MIDDLE CANNOT CROSS A STATEMENT, and that is what makes classifying by
 * the statement's first words sound. A lazy `[\s\S]*?` between the keyword and
 * `from` would let `export type Foo = {...};` reach forward to a later
 * `import { real } from "./x.js"` and call the pair one type-only statement,
 * hiding a value edge. An import clause never contains `;`, `=`, a quote or a
 * parenthesis, and every declaration that could sit between two imports does.
 */
const FROM_STATEMENT = /(?:^|\n)[ \t]*(?:import|export)\s+(type\s+(?!from\b))?[^;='"()]*?\bfrom\s*["']([^"']+)["']/g;
const BARE_IMPORT = /(?:^|\n)[ \t]*import\s*["']([^"']+)["']/g;

/** Every relative specifier a source text imports, and whether the statement is type-only. */
function importStatements(source: string): Array<{ specifier: string; typeOnly: boolean }> {
  const found: Array<{ specifier: string; typeOnly: boolean }> = [];
  FROM_STATEMENT.lastIndex = 0;
  for (let match = FROM_STATEMENT.exec(source); match; match = FROM_STATEMENT.exec(source)) {
    if (match[2]) {
      found.push({ specifier: match[2], typeOnly: Boolean(match[1]) });
    }
  }
  BARE_IMPORT.lastIndex = 0;
  for (let match = BARE_IMPORT.exec(source); match; match = BARE_IMPORT.exec(source)) {
    if (match[1]) {
      // A bare import exists only for its side effects, so it is a value edge.
      found.push({ specifier: match[1], typeOnly: false });
    }
  }
  // Only RELATIVE specifiers: a package import cannot reach back into this tree.
  return found.filter((entry) => entry.specifier.startsWith("."));
}

type Walk = "every-import" | "value-only";

function importedFiles(file: string, walk: Walk): string[] {
  return importStatements(readFileSync(file, "utf8"))
    .filter((entry) => walk === "every-import" || !entry.typeOnly)
    .map((entry) => path.resolve(path.dirname(file), entry.specifier.replace(/\.js$/, ".ts")));
}

const inA2a = (file: string): boolean =>
  file.startsWith(`${A2A}${path.sep}`) || file.startsWith(`${SHARING}${path.sep}`);

/** The transitive closure within `a2a/` and `sharing/`, minus any edge the caller has cut. */
function a2aModuleGraph(entry: string, walk: Walk, cut: ReadonlyArray<Edge> = []): Set<string> {
  const isCut = (from: string, to: string): boolean =>
    cut.some((edge) => abs(edge.from) === from && abs(edge.to) === to);
  const seen = new Set<string>([entry]);
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop();
    if (!file) {
      continue;
    }
    let imports: string[];
    try {
      imports = importedFiles(file, walk);
    } catch {
      // A specifier that does not resolve to a file on disk: a directory index
      // or something this walk cannot read. Not followed, and not fatal.
      continue;
    }
    for (const imported of imports) {
      if (inA2a(imported) && !seen.has(imported) && !isCut(file, imported)) {
        seen.add(imported);
        queue.push(imported);
      }
    }
  }
  return seen;
}

function reachesForbidden(entry: string, walk: Walk, cut: ReadonlyArray<Edge> = []): string[] {
  const graph = a2aModuleGraph(entry, walk, cut);
  return FORBIDDEN_FILES.filter((file) => graph.has(file))
    .map(rel)
    .toSorted();
}

/**
 * Every module the open REQUEST PATH owns: the route, and whatever under
 * `a2a/open/` the route's closure reaches. Read from disk and from the walk
 * rather than listed, so a new module joins the claim by being imported rather
 * than by somebody remembering to add it. The closure is the EVERY-IMPORT one,
 * which is the larger, so a module reached only for its types is still held to
 * part 1.
 */
function openOwnedModules(): string[] {
  const dir = path.join(A2A, "open");
  const shipped = new Set(
    readdirSync(dir)
      .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith(".test-helpers.ts"))
      .map((name) => path.join(dir, name)),
  );
  const closure = a2aModuleGraph(OPEN_ROUTE, "every-import");
  return [OPEN_ROUTE, ...[...closure].filter((file) => shipped.has(file))].toSorted();
}

/** Edges that LEAVE the owned set for a module whose own closure reaches a forbidden one. */
function seamsOut(walk: Walk, cut: ReadonlyArray<Edge> = []): string[] {
  const owned = new Set(openOwnedModules());
  const found = new Set<string>();
  for (const file of owned) {
    for (const imported of importedFiles(file, walk)) {
      if (!inA2a(imported) || owned.has(imported)) {
        continue;
      }
      if (cut.some((edge) => abs(edge.from) === file && abs(edge.to) === imported)) {
        continue;
      }
      if (reachesForbidden(imported, walk).length > 0) {
        found.add(`${rel(file)} -> ${rel(imported)}`);
      }
    }
  }
  return [...found].toSorted();
}

const named = (edges: ReadonlyArray<Edge>): string[] => edges.map((edge) => `${edge.from} -> ${edge.to}`).toSorted();

describe("the instrument, before anything it measures", () => {
  // Most assertions below are a `not` or an "exactly", and both pass against a
  // classifier that calls everything a type. So the classifier is pinned on
  // text whose answer is known, the dangerous direction first.
  it("never reads a value import as type-only because an `export type` came before it", () => {
    const source = [
      'import { a } from "./a.js";',
      "export type Foo = { b: string };",
      'import { real } from "./x.js";',
      "export type Bar = Foo | null;",
      'export { again } from "./y.js";',
    ].join("\n");
    expect(importStatements(source)).toEqual([
      { specifier: "./a.js", typeOnly: false },
      { specifier: "./x.js", typeOnly: false },
      { specifier: "./y.js", typeOnly: false },
    ]);
  });

  it("classifies by the statement: `import { type X, y }` names a value and is followed as one", () => {
    const source = [
      'import type { OnlyAType } from "./types.js";',
      'export type { Reexported } from "./more-types.js";',
      'import { type Mixed, value } from "./mixed.js";',
      'import {\n  type Spread,\n  overLines,\n} from "./lines.js";',
      'import "./side-effect.js";',
      'import type from "./a-default-import-named-type.js";',
      'import { pkg } from "some-package";',
    ].join("\n");
    expect(importStatements(source)).toEqual([
      { specifier: "./types.js", typeOnly: true },
      { specifier: "./more-types.js", typeOnly: true },
      { specifier: "./mixed.js", typeOnly: false },
      { specifier: "./lines.js", typeOnly: false },
      { specifier: "./a-default-import-named-type.js", typeOnly: false },
      { specifier: "./side-effect.js", typeOnly: false },
    ]);
  });

  it("agrees with two edges in the real tree whose kind is known", () => {
    // The ingress CALLS the envelope reader; `transport/types.ts` only names its types.
    expect(importedFiles(abs("a2a/conversation/ingress.ts"), "value-only")).toContain(FORBIDDEN.envelope);
    expect(importedFiles(abs("a2a/transport/types.ts"), "every-import")).toContain(FORBIDDEN.envelope);
    expect(importedFiles(abs("a2a/transport/types.ts"), "value-only")).not.toContain(FORBIDDEN.envelope);
  });
});

describe("the open route's module graph", () => {
  it("walks a real graph, deep enough to reach the modules it is about", () => {
    const graph = a2aModuleGraph(OPEN_ROUTE, "value-only");
    expect(graph.size).toBeGreaterThan(15);
    expect(graph.has(OPEN_ROUTE)).toBe(true);
    // Reached through `../open/admission.js`, so the walk is genuinely
    // transitive rather than one level deep, and through it the store beyond.
    expect(graph.has(abs("a2a/open/admission.ts"))).toBe(true);
    expect(graph.has(abs("a2a/open/store.ts"))).toBe(true);
    expect(graph.has(abs("a2a/store/grants.ts"))).toBe(true);
    // AND THE HANDLER, BY VALUE, FROM THE ROUTE. This is what makes every claim
    // below about a route that answers rather than one that refuses: a handler
    // nothing imports would satisfy all of them by not being there.
    expect(graph.has(OPEN_HANDLER)).toBe(true);
    expect(openOwnedModules()).toContain(OPEN_HANDLER);
  });

  it("reads the share row through the share store, and reaches no other part of sharing", () => {
    // The positive control first: the bound was widened for this edge, and a
    // walk that never followed it would pass the negative half vacuously.
    const closure = a2aModuleGraph(OPEN_ROUTE, "every-import");
    expect(closure.has(abs("sharing/store.ts"))).toBe(true);
    const reached = [...closure].map(rel).filter((file) => file.startsWith("sharing/"));
    for (const file of reached) {
      expect(file, `${file} is on a stranger's request path`).not.toMatch(
        /^sharing\/(service|member-auth|rpc|link|join|requests|answer|http\/)/,
      );
    }
  });

  it("owns the REQUEST PATH, and the management side is provably not on it", () => {
    const closure = a2aModuleGraph(OPEN_ROUTE, "every-import");
    const management = [abs("a2a/open/lifecycle.ts"), abs("a2a/open/manage.ts")];
    for (const file of management) {
      // The narrowing of "owned" rests on this line. The day the route reaches
      // either, its direct `service.ts` import joins the owned set and the next
      // case reddens, which is the intent.
      expect(closure.has(file), `${rel(file)} is now on a stranger's request path`).toBe(false);
      expect(openOwnedModules()).not.toContain(file);
    }
    // And the reason the narrowing exists is still true. If this fails because
    // neither imports `service.ts` any more, that is an improvement: widen
    // `openOwnedModules` to all of `a2a/open/`, as the ruling was first worded,
    // and delete this assertion.
    const direct = management.filter((file) => importedFiles(file, "every-import").includes(FORBIDDEN.authorize));
    expect(direct.map(rel)).toEqual(["a2a/open/lifecycle.ts", "a2a/open/manage.ts"]);
  });

  it("owns no module that imports the authoriser or the envelope reader directly, by any kind of import", () => {
    const offenders: string[] = [];
    for (const file of openOwnedModules()) {
      for (const imported of importedFiles(file, "every-import")) {
        if (FORBIDDEN_FILES.includes(imported)) {
          offenders.push(`${rel(file)} -> ${rel(imported)}`);
        }
      }
    }
    // A direct import is how this would actually be lost: somebody needs a name
    // and reaches for the module that has it. The seams below are transitive
    // and deliberate; a direct edge is neither, and not even a type is excused.
    expect(offenders).toEqual([]);
  });

  it("reaches them by value through EXACTLY the two named seams", () => {
    expect(seamsOut("value-only")).toEqual(named(VALUE_SEAMS));
  });

  it("reaches neither once the two seams are cut, and both while they are not", () => {
    // Without the cut both are reachable, which is the honest statement of what
    // a route that delivers looks like.
    expect(reachesForbidden(OPEN_ROUTE, "value-only")).toEqual(["a2a/service.ts", "a2a/wire/envelope.ts"]);
    // With them cut, neither is. Anything else reaching them survives this cut.
    expect(reachesForbidden(OPEN_ROUTE, "value-only", VALUE_SEAMS)).toEqual([]);
    expect(reachesForbidden(OPEN_HANDLER, "value-only", VALUE_SEAMS)).toEqual([]);
    // And each is load-bearing rather than a leftover: cut every seam BUT one,
    // and something is still reachable through the one that remains.
    for (const seam of VALUE_SEAMS) {
      const others = VALUE_SEAMS.filter((other) => other !== seam);
      expect(
        reachesForbidden(OPEN_ROUTE, "value-only", others).length,
        `${seam.from} -> ${seam.to} is not load-bearing`,
      ).toBeGreaterThan(0);
    }
  });

  it("has EXACTLY one further edge by `import type`, named, and it never reaches the authoriser", () => {
    // Every import followed, the two value seams cut: what is left is what only
    // a type import reaches.
    expect(seamsOut("every-import", VALUE_SEAMS)).toEqual(named(TYPE_ONLY_EDGES));
    for (const edge of TYPE_ONLY_EDGES) {
      // TYPE-ONLY IS CHECKED, NOT DECLARED: by value this module reaches neither.
      expect(reachesForbidden(abs(edge.to), "value-only"), `${edge.to} reaches a forbidden module by VALUE`).toEqual(
        [],
      );
      // And by type it reaches the envelope's types alone. An SDK vocabulary
      // that could name `authorizeA2aRequest` is one edit from calling it.
      expect(reachesForbidden(abs(edge.to), "every-import")).toEqual(["a2a/wire/envelope.ts"]);
    }
  });

  // THE CONTROL THAT MAKES THE CASES ABOVE MEAN SOMETHING. If the paired route
  // did not reach both of them, they would be measuring a walker that finds
  // nothing rather than a property of the open path.
  it("proves both are reachable BY VALUE from the PAIRED route, which is the control", () => {
    const graph = a2aModuleGraph(PAIRED_ROUTE, "value-only");
    expect(graph.has(FORBIDDEN.authorize)).toBe(true);
    expect(graph.has(FORBIDDEN.envelope)).toBe(true);
    // And it reaches them WITHOUT any of the open seams, so the cut above is
    // not silently disarming the control too.
    expect(reachesForbidden(PAIRED_ROUTE, "value-only", VALUE_SEAMS)).toEqual([
      "a2a/service.ts",
      "a2a/wire/envelope.ts",
    ]);
    // It imports both DIRECTLY, which is the thing part 1 forbids the open path.
    expect(importedFiles(PAIRED_ROUTE, "value-only")).toEqual(expect.arrayContaining([...FORBIDDEN_FILES]));
  });

  it("names no forbidden module even as a string, so a dynamic import cannot hide one", () => {
    // The walk follows static specifiers. A `await import("../service.js")`
    // would not be followed, so every owned module's source is read for the two
    // paths as well.
    for (const file of openOwnedModules()) {
      const source = readFileSync(file, "utf8");
      expect(source, `${rel(file)} imports the authoriser`).not.toMatch(/from\s*["'][^"']*\/service\.js["']/);
      expect(source, `${rel(file)} imports the envelope reader`).not.toMatch(/from\s*["'][^"']*wire\/envelope\.js["']/);
      expect(source, `${rel(file)} dynamically imports the authoriser`).not.toMatch(
        /import\s*\(\s*["'][^"']*\/service\.js["']\s*\)/,
      );
      expect(source, `${rel(file)} dynamically imports the envelope reader`).not.toMatch(
        /import\s*\(\s*["'][^"']*wire\/envelope\.js["']\s*\)/,
      );
    }
  });

  it("has no dynamic import at all in a module the request path owns", () => {
    // The case above looks for the two forbidden files BY NAME, so a dynamic
    // import of anything that reaches them, the paired handler for one, would
    // pass it, and the walk follows static specifiers only (the public endpoint
    // review's N7). None of these modules needs one, so none may have one, and
    // the walk above stays the whole truth about what they reach.
    const dynamicImport = /\bimport\s*\(/;
    // THE CONTROLS: the pattern finds the shapes it must, and the owned set is
    // the request path, not an empty list that passes by finding nothing.
    for (const shape of ['await import("../transport/server-handler.js")', "import (specifier)", "import(\n  x)"]) {
      expect(shape).toMatch(dynamicImport);
    }
    expect(dynamicImport.test('import type { A2aContext } from "../store/types.js";')).toBe(false);
    const owned = openOwnedModules().map(rel);
    expect(owned).toEqual(expect.arrayContaining(["a2a/http/open-route.ts", "a2a/open/request-handler.ts"]));

    for (const file of openOwnedModules()) {
      expect(readFileSync(file, "utf8"), `${rel(file)} has a dynamic import`).not.toMatch(dynamicImport);
    }
  });
});
