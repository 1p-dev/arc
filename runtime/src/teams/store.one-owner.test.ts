import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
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
 * `team_members` anywhere in code, the store's two constants, and `teams` where
 * SQL names a table. The word "teams" alone is everywhere (team chat, an arc's
 * team), so only its SQL positions count.
 */
const NAMES_A_TABLE =
  /\bteam_members\b|\bTEAMS_TABLE\b|\bTEAM_MEMBERS_TABLE\b|\b(?:FROM|INTO|UPDATE|JOIN|REFERENCES|TABLE(?:\s+IF\s+NOT\s+EXISTS)?)\s+teams\b/i;

/**
 * Whether a file names a table in code. Read a line at a time: a comment line
 * is skipped and a trailing comment cut, as `agent-profiles/store.one-owner.test.ts` does.
 */
function namesATableInCode(source: string): boolean {
  return source.split("\n").some((line) => {
    const code = line.trim();
    if (code.startsWith("//") || code.startsWith("*") || code.startsWith("/*")) {
      return false;
    }
    return NAMES_A_TABLE.test(code.replace(/\s\/\/.*$/, ""));
  });
}

describe("the teams tables have one owner", () => {
  it("are named in code by the store, their schema and the backup census, and nowhere else", () => {
    const files = [path.join(runtimeRoot, "src"), path.join(runtimeRoot, "extensions")].flatMap((dir) =>
      sourceFiles(dir),
    );
    // The walk found the tree, and the owner is in it.
    expect(files.length).toBeGreaterThan(1000);
    const naming = files
      .filter((file) => namesATableInCode(fs.readFileSync(file, "utf8")))
      .map((file) => path.relative(runtimeRoot, file).split(path.sep).join("/"))
      .toSorted();
    expect(naming).toEqual([...MAY_NAME_THE_TABLES].toSorted());
  });

  it("spells the names the schema creates", () => {
    const schema = fs.readFileSync(path.join(runtimeRoot, "src/player-one-db/teams-schema.ts"), "utf8");
    expect(schema).toContain(`CREATE TABLE IF NOT EXISTS ${TEAMS_TABLE} (`);
    expect(schema).toContain(`CREATE TABLE IF NOT EXISTS ${TEAM_MEMBERS_TABLE} (`);
  });

  it("catches a second module's SQL on either table", () => {
    expect(namesATableInCode('db.prepare("DELETE FROM teams WHERE id = ?")')).toBe(true);
    expect(namesATableInCode('db.prepare("UPDATE team_members SET role = ?")')).toBe(true);
    expect(namesATableInCode('const label = "teams";')).toBe(false);
    expect(namesATableInCode("// SELECT * FROM teams")).toBe(false);
  });
});
