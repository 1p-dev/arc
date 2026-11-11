import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * One owner for the `locks` table of 1p.db: `store.ts` makes every read and
 * write of it. The queue and seat rules run inside the store's write lock
 * (`decide.ts` through `changeResource`), and a notice is cleared only when
 * its wake was accepted. A second module with SQL of its own would grant a
 * lock past the queue, or drop a wake a session is waiting for. A source
 * check, because a behaviour test covers only the writers somebody wrote a
 * case for.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const runtimeRoot = path.resolve(here, "..", "..");

const MAY_NAME_THE_TABLE = new Set([
  // Every read and write.
  "src/locks/store.ts",
  // The table and its indexes, called from the 1p.db migration.
  "src/player-one-db/locks-schema.ts",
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

/** `locks` where SQL names a table, bare, schema-qualified or quoted, or the store's constant. */
const NAMES_THE_TABLE = new RegExp(
  [
    String.raw`\bLOCKS_TABLE\b`,
    String.raw`\b(?:FROM|INTO|UPDATE|JOIN|REFERENCES|TABLE(?:\s+IF\s+(?:NOT\s+)?EXISTS)?)\s+(?:main\.)?(?:\\?["\x60[])?locks\b`,
    String.raw`\bON\s+(?:main\.)?(?:\\?["\x60[])?locks(?:\\?["\x60\]])?\s*\(`,
    String.raw`table\(\s*"1p\.db",\s*"locks"`,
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

describe("the locks table has one owner", () => {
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
    expect(namesTheTableInCode('db.prepare("UPDATE locks SET notice = NULL")', "a.ts")).toBe(true);
    expect(namesTheTableInCode('db.prepare(`SELECT *\n  FROM\n  "locks" WHERE 1`)', "b.ts")).toBe(true);
    expect(namesTheTableInCode("// DELETE FROM locks\nconst x = 1;", "c.ts")).toBe(false);
  });
});
