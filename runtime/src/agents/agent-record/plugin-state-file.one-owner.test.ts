import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PLUGIN_STATE_BASENAME } from "./plugin-state-file.js";

/**
 * One owner for `<state>/plugin-state.json`: `plugin-state-file.ts` makes
 * every read and write of it.
 *
 * Five sections share the file, and each used to read the whole document,
 * change its key and write the whole document back. Two of those overlapping
 * lost an entry, and one of them meeting a file it could not parse wrote back
 * its own key alone. The lock and the refusal are in the owner's functions and
 * nowhere in the file, so a second module that opens the file by itself gets
 * neither. A source check, because a behavior test covers only the writers
 * somebody wrote a case for.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const runtimeRoot = path.resolve(here, "..", "..", "..");

/** The files that may spell the file's name in code, and why. */
const MAY_NAME_THE_FILE = new Map([
  ["src/agents/agent-record/plugin-state-file.ts", "Every read and write."],
  [
    "src/agents/registry/delete.ts",
    "Teardown step 8, which reads the file at a path from before the plugin moved into core and so finds none; the one removal replaces it.",
  ],
  ["src/backup/census.ts", "Which backup scope the file belongs to; it opens nothing."],
  ["src/conversions/easy-instance/junk.ts", "A path a conversion must not carry over; it opens nothing."],
  ["src/infra/agent-protected-path.ts", "A path an agent's file tools may not write; it opens nothing."],
  ["src/infra/exec-permission-files.ts", "A path an agent's shell may not write; it opens nothing."],
  [
    "src/migrations/2026-09-30-agent-skill-references.ts",
    "A boot-once migration from before the owner, synchronous inside the runner; it goes when it retires.",
  ],
  [
    "src/platform/site-settings.ts",
    "Reads the `siteSettings` an install from before site-settings.json saved here, and its boot-once cleanup removes the operator's old fields from it.",
  ],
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
 * Whether a file names the state file, or the owner's constant for it, in
 * code. Read a line at a time: a comment line is skipped and a trailing
 * comment cut, as `agent-profiles/store.one-owner.test.ts` reads its table's
 * name. A name inside a message string counts, which is why the allow-list
 * says what each file does with it.
 */
function namesTheFileInCode(source: string): boolean {
  const name = /plugin-state\.json|PLUGIN_STATE_BASENAME/;
  return source.split("\n").some((line) => {
    const code = line.trim();
    if (code.startsWith("//") || code.startsWith("*") || code.startsWith("/*")) {
      return false;
    }
    return name.test(code.replace(/\s\/\/.*$/, ""));
  });
}

describe("plugin-state.json has one owner", () => {
  it("is named in code by the owner and the listed files that open nothing or predate it, and nowhere else", () => {
    const files = [path.join(runtimeRoot, "src"), path.join(runtimeRoot, "extensions")].flatMap((dir) =>
      sourceFiles(dir),
    );
    // The walk found the tree, and the owner is in it.
    expect(files.length).toBeGreaterThan(1000);
    const naming = files
      .filter((file) => namesTheFileInCode(fs.readFileSync(file, "utf8")))
      .map((file) => path.relative(runtimeRoot, file).split(path.sep).join("/"))
      .toSorted();
    expect(naming).toEqual([...MAY_NAME_THE_FILE.keys()].toSorted());
  });

  it("spells the name the instance's file has", () => {
    expect(PLUGIN_STATE_BASENAME).toBe("plugin-state.json");
  });
});
