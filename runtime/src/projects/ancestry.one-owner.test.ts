/**
 * ONE OWNER OF THE PROJECT TREE, enforced over the source text
 * (private-repo/1p/plans/projects/sections/07-project-parents.md C3).
 *
 * `projects/ancestry.ts` is the only module that reads or writes the parent
 * pointer, apart from its DDL. A second reader would grow its own walk, and a
 * walk that forgets the bound or the visited set loops on the corrupted or
 * crafted chain the owner already survives. A recursive CTE is the tempting
 * shortcut, and its `UNION` does not stop a cycle once the CTE carries a depth
 * column, so no module walks projects that way. The remedy for a failure here
 * is a sentence: import from `projects/ancestry.ts`.
 */

import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OWNERS = new Set(["projects/ancestry.ts", "player-one-db/project-parents-schema.ts"]);
const NOT_SOURCE = /\.test\.ts$|\.test-helpers\.ts$|\.test-support\.ts$|\.d\.ts$/;

async function productionFiles(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules") {
        found.push(...(await productionFiles(full)));
      }
      continue;
    }
    if (entry.name.endsWith(".ts") && !NOT_SOURCE.test(entry.name)) {
      found.push(full);
    }
  }
  return found;
}

async function sources(): Promise<Array<{ file: string; text: string }>> {
  const files = await productionFiles(SRC_ROOT);
  return await Promise.all(
    files.map(async (full) => ({
      file: path.relative(SRC_ROOT, full).split(path.sep).join("/"),
      text: await readFile(full, "utf8"),
    })),
  );
}

describe("the project tree has one owner", () => {
  it("only ancestry.ts and the schema file name parent_id", async () => {
    const all = await sources();
    expect(all.length).toBeGreaterThan(1000);
    const offenders = all.filter(({ file, text }) => !OWNERS.has(file) && /\bparent_id\b/.test(text));
    expect(offenders.map(({ file }) => file)).toEqual([]);
    for (const owner of OWNERS) {
      expect(all.find(({ file }) => file === owner)?.text, owner).toMatch(/\bparent_id\b/);
    }
  });

  it("nothing in runtime/src walks projects with a recursive CTE", async () => {
    // The statement is the SQL string the CTE opens, up to its closing backtick.
    const statement = (text: string, start: number) => {
      const end = text.indexOf("`", start);
      return text.slice(start, end === -1 ? start + 800 : end);
    };
    const all = await sources();
    const offenders = all.flatMap(({ file, text }) =>
      [...text.matchAll(/WITH\s+RECURSIVE/gi)].flatMap((match) =>
        /\b(?:FROM|JOIN)\s+projects\b/i.test(statement(text, match.index)) ? [file] : [],
      ),
    );
    // The scan reads real CTEs: the chat trash walks its own tree with one.
    expect(all.some(({ text }) => /WITH\s+RECURSIVE/i.test(text))).toBe(true);
    expect(offenders).toEqual([]);
  });
});
