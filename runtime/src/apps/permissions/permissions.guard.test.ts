import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * What an Arc app may do is decided in one folder, `apps/permissions/`, and read from one file, its `index.ts`
 * (operator, 21 Nov 2026: "centralized by a main file yes, but with parts that are private for that file").
 *
 * This reads the runtime's source and fails on two kinds of scatter, naming the file:
 *
 * - an import of one of the folder's parts from outside it: everything outside imports `apps/permissions/index.js`;
 * - an app check in a file `index.ts`'s header does not name as a door: the connection's mark (`internal.app`),
 *   `isAppClient(` or `appConnectionOf(`, the owner resolver's `fromApp`, or the reply pipeline's `SenderIsApp`.
 *   Comments are left out, so a comment may still say why a door is shut.
 *
 * Every path the header names must exist, so the list cannot go stale.
 */

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PERMISSIONS = path.join(SRC, "apps", "permissions");
const INDEX = path.join(PERMISSIONS, "index.ts");

function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules") {
        files.push(...sourceFiles(full));
      }
    } else if (/\.(ts|tsx|mts)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      files.push(full);
    }
  }
  return files;
}

const rel = (file: string) => path.relative(SRC, file).split(path.sep).join("/");
const outside = sourceFiles(SRC).filter((file) => !file.startsWith(PERMISSIONS + path.sep));
const isTest = (file: string) => /\.test\.|test-helpers|test-support|\/test\//.test(rel(file));

/** Module specifiers in static and dynamic imports, re-exports, and vitest's mocks. */
const SPECIFIER =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\bvi\.(?:mock|doMock|importActual)(?:<[^>]*>)?\(\s*)["']([^"']+)["']/g;

/** Comments out, so only code is read. A `//` inside a string (a URL) follows a non-space and is kept. */
function codeOf(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
}

// `appTurnIsOutside` reads the mark for a door that only needs that one answer (the flow runtime's run stamp).
// `isArcAppProvenance` reads a turn's provenance for an app's door, and `viaApp` is what a turn that door started
// carries: a new reader of either is named in the header, as every other app check is (A-1125-54).
const APP_CHECK =
  /\binternal\??\.app\b|\bisAppClient\(|\bappConnectionOf\(|\bappTurnIsOutside\(|\bfromApp\b|\bSenderIsApp\b|\bisArcAppProvenance\(|\bviaApp\b/;

/** The `runtime/src`-relative paths `index.ts`'s header names. */
function listedDoors(): Set<string> {
  const header = fs.readFileSync(INDEX, "utf8").split("*/")[0] ?? "";
  return new Set([...header.matchAll(/`([a-z0-9-]+(?:\/[A-Za-z0-9.-]+)+\.ts)`/g)].map((match) => match[1]));
}

/** The files outside the module that make an app check and are not among `doors`. */
function scatteredAppChecks(doors: Set<string>): string[] {
  return outside
    .filter((file) => !isTest(file) && !doors.has(rel(file)))
    .filter((file) => APP_CHECK.test(codeOf(fs.readFileSync(file, "utf8"))))
    .map(rel);
}

describe("apps/permissions is one entry with private parts", () => {
  it("is imported from outside only through its index", () => {
    const offenders: string[] = [];
    for (const file of outside) {
      for (const match of fs.readFileSync(file, "utf8").matchAll(SPECIFIER)) {
        const specifier = match[1];
        if (!specifier.startsWith(".")) {
          continue;
        }
        const target = path.resolve(path.dirname(file), specifier).replace(/\.(js|ts)$/, "");
        if (target.startsWith(PERMISSIONS + path.sep) && target !== path.join(PERMISSIONS, "index")) {
          offenders.push(`${rel(file)} imports ${specifier}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("names doors that exist", () => {
    const doors = listedDoors();
    expect(doors.size).toBeGreaterThan(0);
    expect([...doors].filter((door) => !fs.existsSync(path.join(SRC, door)))).toEqual([]);
  });

  it("is the only place an app check is made, beside the doors its header names", () => {
    expect(scatteredAppChecks(listedDoors())).toEqual([]);
  });

  it("still bites on a door with a capital letter in its name that the header does not list", () => {
    // A path class without capitals never registered `flowRuntimeGateway.ts` (review of PR #208): the guard must read
    // it as listed, and flag it the moment it is not.
    const FLOW_DOOR = "gateway/player-one-registrations/flowRuntimeGateway.ts";
    const doors = listedDoors();
    expect(doors.has(FLOW_DOOR)).toBe(true);
    doors.delete(FLOW_DOOR);
    expect(scatteredAppChecks(doors)).toContain(FLOW_DOOR);
  });

  it("leaves no handler in gateway/server-methods its own app check, the listed doors included", () => {
    // Where the scatter was: `chat-append.ts`, `agent.ts`, `memory-accounts.ts` and `chat.ts` each checked the mark
    // themselves. A handler asks a named function from `index.ts`; only the operator-only predicates ask the mark.
    const predicates = new Set(["gateway/server-methods/agent-config-writer.ts"]);
    const handlers = outside.filter((file) => rel(file).startsWith("gateway/server-methods/") && !isTest(file));
    expect(handlers.length).toBeGreaterThan(0);
    const inline = handlers
      .filter((file) => !predicates.has(rel(file)))
      .filter((file) => APP_CHECK.test(codeOf(fs.readFileSync(file, "utf8"))))
      .map(rel);
    expect(inline).toEqual([]);
  });
});
