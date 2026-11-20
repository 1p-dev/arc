import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * One writer for a connected memory's index record (Frank, 2026-11-20):
 * `index-record-write.ts`, reached only from the memory accounts' own connect
 * and disconnect in `memories.ts` and key change in `rekey.ts`; and the store's
 * `writeMemoryIndexRecord` and `putBackMemoryIndexRecord`, called only by that
 * writer. The writer grants the account's stored key with no project check, so
 * a tool, a page's method or a plugin that reached it directly could link a key
 * past the project check every plain Fold source keeps. And the old way past
 * that check, a call context naming the memory (`connectingMemoryOf`,
 * `memoryIndexRecord`), is gone from the code, so no caller can set it. A
 * source check, because a behavior test covers only the callers somebody
 * wrote a case for.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const runtimeRoot = path.resolve(here, "..", "..", "..");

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

/** The file's code with its comments taken out, so a comment that names something does not count. */
function codeOf(source: string, fileName: string): string {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, false);
  return ts.createPrinter({ removeComments: true }).printFile(file);
}

const IMPORTS_THE_WRITER = /["'`][^"'`]*\/index-record-write(?:\.js|\.ts)?["'`]/;
const NAMES_THE_STORE_WRITE = /\b(?:writeMemoryIndexRecord|putBackMemoryIndexRecord)\b/;
const NAMES_THE_OLD_WAY_PAST = /\b(?:connectingMemoryOf|memoryIndexRecord)\b/;

function filesWhoseCode(pattern: RegExp): string[] {
  return ["src", "extensions"]
    .map((dir) => path.join(runtimeRoot, dir))
    .filter((dir) => fs.existsSync(dir))
    .flatMap((dir) => sourceFiles(dir))
    .filter((file) => {
      const source = fs.readFileSync(file, "utf8");
      return pattern.test(source) && pattern.test(codeOf(source, file));
    })
    .map((file) => path.relative(runtimeRoot, file).split(path.sep).join("/"))
    .toSorted();
}

describe("a connected memory's index record has one writer", () => {
  it("is written only through index-record-write.ts, which only the memory accounts' own code imports", () => {
    expect(filesWhoseCode(IMPORTS_THE_WRITER)).toEqual([
      "src/memory-providers/accounts/memories.ts",
      "src/memory-providers/accounts/rekey.ts",
    ]);
  });

  it("is written in the store only by that writer", () => {
    expect(filesWhoseCode(NAMES_THE_STORE_WRITE)).toEqual([
      "src/context-sources/store.ts",
      "src/memory-providers/accounts/index-record-write.ts",
    ]);
  });

  it("keeps no call context that once let a caller past the plain sources' project check", () => {
    expect(filesWhoseCode(NAMES_THE_OLD_WAY_PAST)).toEqual([]);
  });

  it("would catch a second importer, a dynamic import and a re-export, and ignores a comment", () => {
    const named = (code: string) => IMPORTS_THE_WRITER.test(codeOf(code, "a.ts"));
    expect(named('import { writeIndexRecord } from "../memory-providers/accounts/index-record-write.js";')).toBe(true);
    expect(named('const w = await import("./accounts/index-record-write.js");')).toBe(true);
    expect(named('export { removeIndexRecord } from "./index-record-write.js";')).toBe(true);
    expect(named('// import "./index-record-write.js"\nconst x = 1;')).toBe(false);
  });
});
