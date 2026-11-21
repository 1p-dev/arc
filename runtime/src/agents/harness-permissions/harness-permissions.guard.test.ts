import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Who may start, message, drive, make or change a harness agent, and give it
 * keys and MCP servers, is decided in one folder, `agents/harness-permissions/`,
 * and read from one file, its `index.ts` (Frank, 21 Nov 2026: "make sure all
 * that permissions code is properly centralized btw, so we dont have bits and
 * pieces of it everywhere"). Modelled on `apps/permissions/permissions.guard.test.ts`.
 *
 * This reads the runtime's source and fails on three kinds of scatter, naming the file:
 *
 * - an import of one of the folder's parts from outside it: everything outside imports `index.js`;
 * - a file outside that asks the rules (imports `index.js`) and that `index.ts`'s header does not name as a door;
 * - a rule read by hand outside the folder: the operator's list of allowed harnesses (`acp.allowedAgents`) outside the
 *   config's own schema and types, or the coding-harness mark (`TOOLS_ACP_HARNESS`) outside the tool groups that
 *   define it. Comments are left out, so a comment may still say why.
 *
 * Every path the header names must exist, so the list cannot go stale.
 */

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const RULES = path.join(SRC, "agents", "harness-permissions");
const INDEX = path.join(RULES, "index.ts");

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
const outside = sourceFiles(SRC).filter((file) => !file.startsWith(RULES + path.sep));
const isTest = (file: string) => /\.test\.|test-helpers|test-support|test-fixtures|\/test\//.test(rel(file));

/** Module specifiers in static and dynamic imports, re-exports, and vitest's mocks. */
const SPECIFIER =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\bvi\.(?:mock|doMock|importActual)(?:<[^>]*>)?\(\s*)["']([^"']+)["']/g;

/** Comments out, so only code is read. A `//` inside a string (a URL) follows a non-space and is kept. */
function codeOf(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
}

/** Where each relative specifier of a file points, without its extension. */
function targetsOf(file: string): string[] {
  const targets: string[] = [];
  for (const match of fs.readFileSync(file, "utf8").matchAll(SPECIFIER)) {
    const specifier = match[1];
    if (specifier.startsWith(".")) {
      targets.push(path.resolve(path.dirname(file), specifier).replace(/\.(js|ts)$/, ""));
    }
  }
  return targets;
}

/** The `runtime/src`-relative paths `index.ts`'s header names. */
function listedDoors(): Set<string> {
  const header = fs.readFileSync(INDEX, "utf8").split("*/")[0] ?? "";
  return new Set([...header.matchAll(/`([a-z0-9-]+(?:\/[a-z0-9.-]+)+\.ts)`/g)].map((match) => match[1]));
}

/** The config's own schema, types and help, which name the field; everything else asks the rules. */
const CONFIG_SCHEMA = /^config\/(zod-schema|schema\.|types\.)/;
/** The tool groups that define the coding-harness mark and spread it into the role groups. */
const TOOL_GROUPS = new Set(["agents/tools/policy/agent-tool-groups.ts", "agents/tools/policy/agent-groups-access.ts"]);

describe("agents/harness-permissions is one entry with private parts", () => {
  it("is imported from outside only through its index", () => {
    const offenders: string[] = [];
    for (const file of outside) {
      for (const target of targetsOf(file)) {
        if (target.startsWith(RULES + path.sep) && target !== path.join(RULES, "index")) {
          offenders.push(`${rel(file)} imports ${path.relative(SRC, target)}`);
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

  it("is asked only by the doors its header names", () => {
    const doors = listedDoors();
    const unlisted = outside
      .filter((file) => !isTest(file) && !doors.has(rel(file)))
      .filter((file) => targetsOf(file).includes(path.join(RULES, "index")))
      .map(rel);
    expect(unlisted).toEqual([]);
  });

  it("is the only place the allowed harnesses and the coding-harness mark are read", () => {
    const byHand = outside
      .filter((file) => !isTest(file))
      .filter((file) => {
        const code = codeOf(fs.readFileSync(file, "utf8"));
        const allowed = /\bacp\??\.allowedAgents\b/.test(code) && !CONFIG_SCHEMA.test(rel(file));
        const mark = /\bTOOLS_ACP_HARNESS\b/.test(code) && !TOOL_GROUPS.has(rel(file));
        return allowed || mark;
      })
      .map(rel);
    expect(byHand).toEqual([]);
  });
});
