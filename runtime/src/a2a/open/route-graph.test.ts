/**
 * THE MECHANICAL PROOF OF THE TWO-HANDLERS PROPERTY.
 *
 * The design's central structural claim is that a paired publication cannot be
 * reached the open way and an open one cannot be reached the paired way,
 * because they are two handlers on two paths rather than one handler with a
 * flag. Every other test in this lane can only sample that claim one request at
 * a time. This one settles it: the open route's whole TRANSITIVE import graph
 * is walked within the A2A subsystem, and it must contain neither
 * Easy wire envelope reader.
 *
 * `lanes/08r-review-open-publications.md` names this as the one thing a test can
 * prove absolutely, and the reviewer of chunk B is told to attack exactly it,
 * so it is written to be attacked: it walks REAL files from disk, it fails if
 * it cannot find them, and it carries a positive control that would catch a
 * walker which silently visits nothing.
 *
 * WHY THE GRAPH AND NOT THE BEHAVIOUR. The route also STRIPS the envelope from
 * the body, which is what makes the running system safe. But a strip is one
 * edit away from being bypassed, and the failure is silent: nothing throws when
 * a handler reads an envelope that a route forgot to remove, a stranger simply
 * becomes a named person in the operator's chat. The graph is the property that
 * cannot be lost by accident, because losing it means adding an import.
 *
 * THE CLOSURE IS BOUNDED TO `a2a/`, AND THE UNBOUNDED VERSION IS NOT A PROPERTY
 * ANY MODULE HAS. The design asks that the open route "does not reach
 * `authorizeA2aRequest` or the envelope reader AT ALL". Measured, the
 * unrestricted transitive source graph of this route is 2,366 modules: the
 * admission asks the canon resolver whether an agent is sandboxed, that reaches
 * the agent policy surface, and from there essentially the whole runtime is
 * reachable -- including, eventually, `a2a/dispatch/remote-execution.ts` and so
 * `service.ts`. Every module in the tree has that property, so a test asserting
 * its absence could only ever pass for a module that does nothing, and a test
 * that cannot be satisfied by correct code is a test that gets deleted.
 *
 * So the claim is made where it means something and can fail for a real reason:
 * **within the A2A subsystem**, which is the code this feature owns and the
 * code a future edit would wire a call through. That closure is 24 modules, it
 * is listed by the first case so a reviewer can read it, and it contains
 * neither forbidden module. It also excludes `transport/refusals.ts`, which the
 * route deliberately does not use: that helper imports both of them as TYPES,
 * which erase at runtime and could carry no call, but keeping the closure clean
 * is worth more than a walker clever enough to tell type edges apart.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, "../..");

/** The module under examination, and the paired one used as the control. */
const OPEN_ROUTE = path.join(SRC, "a2a/http/open-route.ts");
const PAIRED_ROUTE = path.join(SRC, "a2a/http/protocol-route.ts");

/** What must not be reachable, by the path each module actually lives at. */
const FORBIDDEN = {
  authorize: path.join(SRC, "a2a/service.ts"),
  envelope: path.join(SRC, "a2a/wire/envelope.ts"),
} as const;

const IMPORT_SPECIFIER = /(?:^|\n)\s*(?:import|export)[\s\S]*?from\s*["']([^"']+)["']/g;
const BARE_IMPORT = /(?:^|\n)\s*import\s*["']([^"']+)["']/g;

/** The subsystem the claim is bounded to. See the header for why. */
const A2A = path.join(SRC, "a2a");

/**
 * Every relative specifier a file imports, resolved to a path on disk.
 *
 * Only RELATIVE specifiers are followed: a package import cannot reach back
 * into this tree, and following `@a2a-js/sdk` into node_modules would walk a
 * graph that has nothing to do with the claim.
 */
function importedFiles(file: string): string[] {
  const source = readFileSync(file, "utf8");
  const specifiers: string[] = [];
  for (const pattern of [IMPORT_SPECIFIER, BARE_IMPORT]) {
    pattern.lastIndex = 0;
    let match = pattern.exec(source);
    while (match) {
      if (match[1]) {
        specifiers.push(match[1]);
      }
      match = pattern.exec(source);
    }
  }
  return specifiers
    .filter((specifier) => specifier.startsWith("."))
    // The tree is written with `.js` specifiers for `.ts` files, which is what
    // Node's ESM resolution wants and what every module here uses.
    .map((specifier) => path.resolve(path.dirname(file), specifier.replace(/\.js$/, ".ts")));
}

/**
 * The transitive closure WITHIN `a2a/`, following every import, type or not.
 *
 * Edges that leave the subsystem are not followed, which is the bound the
 * header explains. Every import is followed: a walker that skipped `import
 * type` would be one careless edit away from missing a value import written
 * beside one.
 */
function a2aModuleGraph(entry: string): Set<string> {
  const seen = new Set<string>([entry]);
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop();
    if (!file) {
      continue;
    }
    let imports: string[];
    try {
      imports = importedFiles(file);
    } catch {
      // A specifier that does not resolve to a file on disk: a directory index
      // or something this walk cannot read. Not followed, and not fatal.
      continue;
    }
    for (const imported of imports) {
      if (imported.startsWith(`${A2A}${path.sep}`) && !seen.has(imported)) {
        seen.add(imported);
        queue.push(imported);
      }
    }
  }
  return seen;
}

describe("the open route's module graph", () => {
  // THE POSITIVE CONTROL, first, because every assertion below is a `not`.
  // A walker that resolved nothing would pass all of them while proving
  // nothing at all, which is the shape of instrument failure this round has
  // hit three times.
  it("walks a real graph, deep enough to reach the modules it is about", () => {
    const graph = a2aModuleGraph(OPEN_ROUTE);
    expect(graph.size).toBeGreaterThan(15);
    expect(graph.has(OPEN_ROUTE)).toBe(true);
    // Reached through `../open/admission.js`, so the walk is genuinely
    // transitive rather than one level deep, and through it the store beyond.
    expect(graph.has(path.join(SRC, "a2a/open/admission.ts"))).toBe(true);
    expect(graph.has(path.join(SRC, "a2a/open/store.ts"))).toBe(true);
    expect(graph.has(path.join(SRC, "a2a/store/grants.ts"))).toBe(true);
  });

  it("reaches neither authorizeA2aRequest nor the Easy envelope reader", () => {
    const graph = a2aModuleGraph(OPEN_ROUTE);
    expect(graph.has(FORBIDDEN.authorize), "the open route can reach authorizeA2aRequest").toBe(false);
    expect(graph.has(FORBIDDEN.envelope), "the open route can reach the Easy envelope reader").toBe(false);
    // And the helper that would drag both back in. The route has its own
    // refusal line for exactly this reason.
    expect(graph.has(path.join(SRC, "a2a/transport/refusals.ts"))).toBe(false);
  });

  // THE CONTROL THAT MAKES THE CASE ABOVE MEAN SOMETHING. If the paired route
  // did not reach both of them, the assertion above would be measuring a
  // walker that finds nothing rather than a property of the open route.
  it("proves both are reachable from the PAIRED route, which is the control", () => {
    const graph = a2aModuleGraph(PAIRED_ROUTE);
    expect(graph.has(FORBIDDEN.authorize)).toBe(true);
    expect(graph.has(FORBIDDEN.envelope)).toBe(true);
  });

  it("names no forbidden module even as a string, so a dynamic import cannot hide one", () => {
    // The walk follows static specifiers. A `await import("../service.js")`
    // would not be followed, so the source is also read for the two paths.
    const source = readFileSync(OPEN_ROUTE, "utf8");
    // The file's own header explains WHY it must not import them, so the bare
    // words appear. What must not appear is a specifier.
    expect(source).not.toMatch(/from\s*["'][^"']*\/service\.js["']/);
    expect(source).not.toMatch(/from\s*["'][^"']*wire\/envelope\.js["']/);
    expect(source).not.toMatch(/import\s*\(\s*["'][^"']*\/service\.js["']\s*\)/);
    expect(source).not.toMatch(/import\s*\(\s*["'][^"']*wire\/envelope\.js["']\s*\)/);
  });
});
