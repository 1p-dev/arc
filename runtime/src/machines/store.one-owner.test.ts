import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * One owner for the `machines` table of 1p.db: `store.ts` makes every read and
 * write of it. Every agent that reads a record trusts it for where to
 * connect, and the store's change runs the decision inside the write lock; a
 * second module with SQL of its own would store an address the boundary
 * (`validate.ts`) never saw, or add the same name twice. A source check,
 * because a behavior test covers only the writers somebody wrote a case for.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const runtimeRoot = path.resolve(here, "..", "..");

const MAY_NAME_THE_TABLE = new Set([
  // Every read and write.
  "src/machines/store.ts",
  // The table, called from the 1p.db migration.
  "src/player-one-db/machines-schema.ts",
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

/** `machines` where SQL names a table, bare, schema-qualified or quoted, or the store's constant. */
const NAMES_THE_TABLE = new RegExp(
  [
    String.raw`\bMACHINES_TABLE\b`,
    String.raw`\b(?:FROM|INTO|UPDATE|JOIN|REFERENCES|TABLE(?:\s+IF\s+(?:NOT\s+)?EXISTS)?)\s+(?:main\.)?(?:\\?["\x60[])?machines\b`,
    String.raw`\bON\s+(?:main\.)?(?:\\?["\x60[])?machines(?:\\?["\x60\]])?\s*\(`,
    String.raw`table\(\s*"1p\.db",\s*"machines"`,
  ].join("|"),
  "i",
);

/** Whether a file names the table in code, comments not counted (the printer drops them). */
function namesTheTableInCode(source: string, fileName: string): boolean {
  if (!NAMES_THE_TABLE.test(source)) {
    return false;
  }
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, false);
  return NAMES_THE_TABLE.test(ts.createPrinter({ removeComments: true }).printFile(file));
}

describe("the machines table has one owner", () => {
  it("is named in code only by the store, its schema step and the backup census", () => {
    const found = ["src", "extensions"]
      .map((dir) => path.join(runtimeRoot, dir))
      .filter((dir) => fs.existsSync(dir))
      .flatMap((dir) => sourceFiles(dir))
      .filter((file) => namesTheTableInCode(fs.readFileSync(file, "utf8"), file))
      .map((file) => path.relative(runtimeRoot, file).split(path.sep).join("/"))
      .toSorted();
    expect(found).toEqual([...MAY_NAME_THE_TABLE].toSorted());
  });

  it("would catch a second writer, a query split over lines, and ignores a comment", () => {
    expect(namesTheTableInCode('db.prepare("UPDATE machines SET host = ?")', "a.ts")).toBe(true);
    expect(namesTheTableInCode('db.prepare(`SELECT *\n  FROM\n  "machines" WHERE 1`)', "b.ts")).toBe(true);
    expect(namesTheTableInCode("// DELETE FROM machines\nconst x = 1;", "c.ts")).toBe(false);
  });
});
