/**
 * Every type-check in this repository must run the compiler that ships.
 *
 * `runtime/node_modules` holds TWO TypeScript builds:
 *   - `@typescript/native`         = typescript 7.0.2, what `pnpm tsgo`, CI and
 *     the mai host run, and what the image is built with;
 *   - `@typescript/native-preview` = 7.0.0-dev.20260322.1, pulled in as a peer
 *     of tsdown and reachable as `node_modules/.bin/tsgo`.
 *
 * They disagree. The preview does not report TS6059, so a runtime module
 * importing outside the runtime package passed the lane ladder, the merge
 * finish checks and every local run, and failed the mai runtime build (deploy
 * 40, 2026-08-30). The difference was reproduced on one machine in a fresh
 * clone: same file, same tsconfig, exit 0 from one binary and exit 1 from the
 * other.
 *
 * Nothing about that is visible in a diff, so it is asserted here instead.
 */

import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const REPO = path.resolve(__dirname, "..", "..");

/** Files that invoke a type-checker, and the commands inside them. */
// The plugin package left this list with the flip retirement (no sources, no
// tsconfig, no typecheck script) and the directory itself is gone now.
const SOURCES = [
  "runtime/package.json",
  "platform-tests/package.json",
  "ui/package.json",
  "services/search-indexer/package.json",
  "scripts/lane-worktree.sh",
  "scripts/test-all.sh",
  ".github/workflows/pr-check-public.yml",
];

/** The preview binary, by either of the two names that reach it. */
const PREVIEW = /node_modules\/\.bin\/tsgo|@typescript\/native-preview\/bin/;

function commandLines(file: string): string[] {
  const text = readFileSync(path.join(REPO, file), "utf8");
  return text
    .split("\n")
    // Comments explain the rule and necessarily name the wrong binary; the
    // assertion is about what is EXECUTED.
    .filter((line) => !/^\s*(#|\/\/|\*)/.test(line.trim()))
    .filter((line) => line.trim().length > 0);
}

describe("type-checks run typescript 7.0.2, not the tsdown preview", () => {
  it("no script, workflow or lane check invokes the preview binary", () => {
    const offenders: string[] = [];
    for (const file of SOURCES) {
      for (const line of commandLines(file)) {
        if (PREVIEW.test(line)) offenders.push(`${file}: ${line.trim()}`);
      }
    }
    expect(
      offenders,
      "these run @typescript/native-preview, which reports fewer errors than the compiler that ships",
    ).toEqual([]);
  });

  it("control: the scanner is reading real command lines", () => {
    // An empty result above means nothing only if the scanner found something
    // to read. Every file listed must exist and carry commands, and the set
    // must contain the checks this guard is about.
    const all = SOURCES.flatMap((file) => commandLines(file).map((l) => `${file}: ${l}`));
    expect(all.length).toBeGreaterThan(200);
    expect(all.some((l) => l.includes("@typescript/native/bin/tsc"))).toBe(true);
    // And the deliberate positive: a line naming the preview IS matched.
    expect(PREVIEW.test("cd x && ./node_modules/.bin/tsgo -p tsconfig.json")).toBe(true);
  });

  it("every lane with a typecheck names the shipping compiler", () => {
    const scriptOf = (file: string, name: string) =>
      (
        JSON.parse(readFileSync(path.join(REPO, file), "utf8")) as {
          scripts?: Record<string, string>;
        }
      ).scripts?.[name];
    expect(scriptOf("runtime/package.json", "tsgo")).toContain("@typescript/native/bin/tsc");
    for (const file of [
      "platform-tests/package.json",
      "ui/package.json",
      "services/search-indexer/package.json",
    ]) {
      expect(scriptOf(file, "typecheck"), file).toContain("@typescript/native/bin/tsc");
    }
  });

  it("the baseline records what each lane measured, not what it was assumed to", () => {
    // services/search-indexer nearly became a documented exception on a bad
    // measurement: from a lane worktree it reported one TS2688 for the 'node'
    // types, because the worktree script wires four node_modules and not its
    // own. With its real dependencies it is 0 under both compilers.
    const baseline = readFileSync(path.join(REPO, "scripts/typecheck-baseline.txt"), "utf8");
    expect(baseline).toMatch(/All five lanes run typescript 7\.0\.2/);
    expect(baseline).toMatch(/tc-tests=0/);
  });
});
