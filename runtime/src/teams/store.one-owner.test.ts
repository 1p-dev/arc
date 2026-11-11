import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import { TEAM_MEMBERS_TABLE, TEAMS_TABLE } from "./store.js";

/**
 * One owner for the `teams` and `team_members` tables of 1p.db: `store.ts`
 * makes every read and write of them.
 *
 * The roster rules (one row an agent, a `reports_to` that names a member and
 * closes no loop, a removed member's reporters cleared) run inside the store's
 * write lock. A second module with SQL of its own would write rows past them:
 * a dangling `reports_to`, a loop the chart cannot draw. A source check,
 * because a behaviour test covers only the writers somebody wrote a case for.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const runtimeRoot = path.resolve(here, "..", "..");

/** The files that may spell the tables' names in code, and why. */
const MAY_NAME_THE_TABLES = new Set([
  // Every read and write.
  "src/teams/store.ts",
  // The tables and their index, called from the 1p.db migration.
  "src/player-one-db/teams-schema.ts",
  // Which backup scope each table of 1p.db belongs to; it reads no row.
  "src/backup/census.ts",
]);

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      sourceFiles(full, out);
    } else if (/\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/.test(entry.name) && !/\.(?:test|e2e)\.|\.test-/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

/**
 * `team_members` anywhere in code, the store's two constants, and `teams`
 * where SQL names a table: after `FROM`, `INTO`, `UPDATE`, `JOIN`,
 * `REFERENCES`, `TABLE` (with `IF [NOT] EXISTS`) or an index's `ON`, bare,
 * schema-qualified or quoted in any of SQL's three ways (escaped too, as it
 * is inside a JS string), and across line breaks, since a query is often
 * split over lines. The word "teams" alone is everywhere (team chat, an arc's
 * team), so only its SQL positions count.
 */
const NAMES_A_TABLE = new RegExp(
  [
    String.raw`\bteam_members\b`,
    String.raw`\bTEAMS_TABLE\b`,
    String.raw`\bTEAM_MEMBERS_TABLE\b`,
    String.raw`\b(?:FROM|INTO|UPDATE|JOIN|REFERENCES|TABLE(?:\s+IF\s+(?:NOT\s+)?EXISTS)?)\s+(?:main\.)?(?:\\?["\x60[])?teams\b`,
    String.raw`\bON\s+(?:main\.)?(?:\\?["\x60[])?teams(?:\\?["\x60\]])?\s*\(`,
  ].join("|"),
  "i",
);

/**
 * Whether a file names a table in code. The whole file is matched as one
 * text, so a query split across lines is still a query. Comments do not
 * count: the TypeScript printer reprints the file without them, which knows a
 * `/*` inside a string (a glob, say) from one that opens a comment, and keeps
 * every string and template exactly as written. Taking comments away only
 * ever takes text away, so the raw text is matched first, and only a file
 * that matches there is reprinted.
 */
function namesATableInCode(source: string, fileName = "probe.ts"): boolean {
  if (!NAMES_A_TABLE.test(source)) {
    return false;
  }
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, false);
  return NAMES_A_TABLE.test(ts.createPrinter({ removeComments: true }).printFile(file));
}

/** The files under these directories whose code names a table, relative to `root`. */
function filesNamingTheTables(root: string, dirs: string[]): string[] {
  return dirs
    .flatMap((dir) => sourceFiles(dir))
    .filter((file) => namesATableInCode(fs.readFileSync(file, "utf8"), file))
    .map((file) => path.relative(root, file).split(path.sep).join("/"))
    .toSorted();
}

let scratch = "";

afterEach(() => {
  if (scratch) {
    fs.rmSync(scratch, { recursive: true, force: true });
    scratch = "";
  }
});

describe("the teams tables have one owner", () => {
  it("are named in code by the store, their schema and the backup census, and nowhere else", () => {
    const dirs = [path.join(runtimeRoot, "src"), path.join(runtimeRoot, "extensions")];
    // The walk found the tree, and the owner is in it.
    expect(dirs.flatMap((dir) => sourceFiles(dir)).length).toBeGreaterThan(1000);
    expect(filesNamingTheTables(runtimeRoot, dirs)).toEqual([...MAY_NAME_THE_TABLES].toSorted());
  });

  it("spells the names the schema creates", () => {
    const schema = fs.readFileSync(path.join(runtimeRoot, "src/player-one-db/teams-schema.ts"), "utf8");
    expect(schema).toContain(`CREATE TABLE IF NOT EXISTS ${TEAMS_TABLE} (`);
    expect(schema).toContain(`CREATE TABLE IF NOT EXISTS ${TEAM_MEMBERS_TABLE} (`);
  });

  it.each([
    ["bare", 'db.prepare("DELETE FROM teams WHERE id = ?")'],
    ["the members' table", 'db.prepare("UPDATE team_members SET role = ?")'],
    ["double-quoted", 'db.prepare(`SELECT * FROM "teams" WHERE id = ?`)'],
    ["double-quoted inside a string", 'db.prepare("SELECT * FROM \\"teams\\" WHERE id = ?")'],
    ["back-quoted", 'db.prepare("INSERT INTO `teams` (id) VALUES (?)")'],
    ["bracketed", 'db.prepare("UPDATE [teams] SET name = ?")'],
    ["schema-qualified", 'db.prepare("SELECT id FROM main.teams")'],
    ["split across lines", "db.prepare(`\n  SELECT id\n  FROM\n    teams\n  WHERE id = ?`)"],
    ["dropped", 'db.exec("DROP TABLE IF EXISTS teams")'],
    ["indexed", 'db.exec("CREATE INDEX idx_x ON teams (name)")'],
    ["after a glob in a string", 'const glob = "src/**/*.ts"; db.exec("DELETE FROM teams"); /* end */'],
  ])("catches a second module's SQL on a table, %s", (_label, source) => {
    expect(namesATableInCode(source)).toBe(true);
  });

  it.each([
    ["a string that is only the word", 'const label = "teams";'],
    ["a line comment", "// SELECT * FROM teams"],
    ["a trailing comment", 'const x = 1; // DELETE FROM "teams"'],
    ["a block comment split across lines", "/* the old query:\n  SELECT * FROM\n  teams\n*/ const y = 2;"],
    ["a comment after a glob in a string", 'const glob = "src/**/*.ts"; /* SELECT * FROM teams */'],
    ["a URL in a string", 'const url = "https://example.com/from/teams";'],
    ["prose about joining a team", 'const hint = "Ask to join a team, or switch teams.";'],
  ])("does not take %s for SQL", (_label, source) => {
    expect(namesATableInCode(source)).toBe(false);
  });

  it("the walk finds a quoted query and a split one in a file, and passes over test files and comments", () => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "teams-one-owner-"));
    const write = (name: string, body: string) => fs.writeFileSync(path.join(scratch, name), body);
    write("quoted.ts", 'export const q = `DELETE FROM "teams" WHERE id = ?`;\n');
    write("split.ts", "export const q = `\n  UPDATE\n    teams\n  SET name = ?`;\n");
    write("commented.ts", "/**\n * SELECT * FROM\n *   teams\n */\nexport const q = 1;\n");
    write("own.test.ts", 'export const q = "DELETE FROM teams";\n');
    expect(filesNamingTheTables(scratch, [scratch])).toEqual(["quoted.ts", "split.ts"]);
  });
});
