import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { chatHandlers } from "./chat.js";

/**
 * [0.3.244 shakedown, abnormality 13] A driver outside the instance called
 * `chat.stop` and `chat.cancel` and read `unknown method` for both. Neither
 * name has ever shipped: the instrument for ending a running turn is
 * `chat.abort`, the call the UI's Stop button makes, and the two guesses came
 * from a driver with no name to go on. No alias was added, because no shipped
 * client sends either name -- this pin is that census, kept green. The handler
 * table carries `chat.abort` alone, and no shipped client surface (the UI, the
 * bundled skills, the probe scripts, the reference docs) names the other two.
 */

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const CLIENT_SURFACES = ["ui/src", "runtime/assets/skills", "runtime/assets/skill-data", "scripts/probes", "docs"];
const SKIPPED_DIRS = new Set(["node_modules", "dist", ".git"]);
const TEXT_FILES = /\.(ts|tsx|js|mjs|cjs|md|json|py|sh)$/;
const GUESSED_NAMES = /\bchat\.(stop|cancel)\b/;
const SELF = resolve(import.meta.dirname, "chat-abort-name.test.ts");

function* walk(directory: string): Generator<string> {
  for (const entry of readdirSync(directory)) {
    if (SKIPPED_DIRS.has(entry)) {
      continue;
    }
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) {
      yield* walk(path);
    } else if (TEXT_FILES.test(entry) && path !== SELF) {
      yield path;
    }
  }
}

describe("the one name for stopping a chat turn", () => {
  it("is chat.abort on the handler table, and the guessed names are not there", () => {
    expect(typeof chatHandlers["chat.abort"]).toBe("function");
    expect(chatHandlers).not.toHaveProperty("chat.stop");
    expect(chatHandlers).not.toHaveProperty("chat.cancel");
  });

  it("is the name the shakedown skill hands a driver before it drives", () => {
    // The guesses came from a driver with nothing to go on. The one place it
    // reads first now carries the call, and a rewrite of that paragraph that
    // drops it puts the driver back where it started.
    const skill = readFileSync(join(REPO_ROOT, "runtime/assets/skills/shakedown/SKILL.md"), "utf8");
    expect(skill).toContain("chat.abort");
  });

  it("is the only one a shipped client surface names", () => {
    const hits: string[] = [];
    for (const surface of CLIENT_SURFACES) {
      for (const path of walk(join(REPO_ROOT, surface))) {
        if (GUESSED_NAMES.test(readFileSync(path, "utf8"))) {
          hits.push(relative(REPO_ROOT, path));
        }
      }
    }
    expect(hits).toEqual([]);
    // Control: the same walk finds the shipped name where the UI sends it.
    const uiAbort = [...walk(join(REPO_ROOT, "ui/src"))].some((path) =>
      readFileSync(path, "utf8").includes('"chat.abort"'),
    );
    expect(uiAbort).toBe(true);
  });
});
