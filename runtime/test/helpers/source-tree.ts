import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The runtime's source tree as the tree-reading guards read it (the
 * `*.guard.test.ts` files): every source file of the runtime and its
 * extensions, not the tests' own, and each file's code without its comments.
 * One copy, so the guards agree on what a source file is.
 */

/** The runtime package's root (`runtime/`). */
export const RUNTIME_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * Source files, and not the tests' own: a test, an e2e, its helpers and its
 * harnesses. A production file whose name only contains "harness" (the agent
 * harness's model, its spawn env) is read like any other.
 */
export function isScannedSourceName(name: string): boolean {
  return (
    /\.(?:ts|mts|mjs)$/.test(name) &&
    !/\.d\.m?ts$/.test(name) &&
    !name.endsWith(".test.ts") &&
    !name.endsWith(".e2e.ts") &&
    !name.includes(".test-") &&
    !name.includes("test-helpers") &&
    !name.includes("test-support") &&
    !/(?:test|e2e|mock)[\w-]*harness\.ts$|\.harness\.ts$/.test(name)
  );
}

/**
 * The source files under `dir` (relative to the runtime's root), walked by
 * hand: an extension's `node_modules` holds links into the package store, and a
 * recursive read would follow them (it ran a test worker out of memory), so it
 * and every link are skipped.
 */
export function sourceFilesIn(dir: string): string[] {
  const files: string[] = [];
  const walk = (relative: string) => {
    for (const entry of fs.readdirSync(path.join(RUNTIME_ROOT, relative), {
      withFileTypes: true,
    })) {
      const child = path.join(relative, entry.name).split(path.sep).join("/");
      if (entry.isDirectory()) {
        if (
          entry.name !== "node_modules" &&
          entry.name !== "dist" &&
          entry.name !== "test-utils" &&
          entry.name !== "__fixtures__"
        ) {
          walk(child);
        }
      } else if (entry.isFile() && isScannedSourceName(entry.name)) {
        files.push(child);
      }
    }
  };
  walk(dir);
  return files;
}

/**
 * The file's code without its comments. Strings are matched first and kept, so
 * a `/*` or `//` inside one (a glob, a URL) starts no comment and hides no code.
 * A quote inside a regular expression literal can still swallow the rest of its
 * line, which only ever hides text on that one line.
 */
export function codeOf(source: string): string {
  return source.replace(
    /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    (_match: string, literal: string | undefined) => literal ?? "",
  );
}

/** A source file's code, by its path relative to the runtime's root. */
export function codeOfFile(file: string): string {
  return codeOf(fs.readFileSync(path.join(RUNTIME_ROOT, file), "utf8"));
}
