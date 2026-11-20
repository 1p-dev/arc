import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * A recursive delete or copy of a workspace or flow tree goes through the held-folder walks (#151).
 *
 * `removePinnedTree` (`pinned-tree.ts`) and `copyPinnedTree` (`pinned-copy.ts`) walk workspace, flow, and app trees
 * through held folders without following links.
 *
 * This reads the source under `runtime/src/workspaces/`, `runtime/src/flowdown/` and `runtime/src/apps/` and fails on any recursive `rm`,
 * `rmSync`, `rmdir`, `cp` or `cpSync` (promises, sync or callback form, through any object), and on any use of
 * `rimraf`, outside the walks, naming the file and line. A call on a tree no agent can write is named below with its
 * reason; a named call that no longer exists fails too, so the list cannot go stale.
 */

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCANNED = ["workspaces", "flowdown", "apps"];
/** The walks themselves. */
const HELPERS = new Set(["workspaces/pinned-tree.ts", "workspaces/pinned-copy.ts", "workspaces/pinned-measure.ts"]);

/** Recursive calls on trees no agent can write: the file, the call as written (its start, spaces collapsed), and why. */
const ALLOWED: ReadonlyArray<{ file: string; call: string; reason: string }> = [
  {
    file: "flowdown/builds/artifacts.ts",
    call: "nodeFs.rmSync(stagingCwd, { recursive: true, force: true })",
    reason:
      "a failed staging copy in the state dir's build store (state/flowdown-builds), which only the gateway writes",
  },
  {
    file: "flowdown/builds/artifacts.ts",
    call: "nodeFs.cpSync(stagingCwd, acceptanceCwd,",
    reason: "staging to acceptance copy, both in the state dir's build store; the staging copy was read in held",
  },
  {
    file: "flowdown/builds/artifacts.ts",
    call: "nodeFs.rmSync(directory, { recursive: true, force: true })",
    reason:
      "removeFlowBuildArtifactDirectory: build-store trees only (artifact-cleanup.ts refuses one outside the root)",
  },
  {
    file: "flowdown/runtime/artifact-runner.ts",
    call: "nodeFs.rmSync(resolveFlowdownAppDataDir(",
    reason: "an acceptance attempt's app data under state/flowdown-app-data, written only by the flow's own process",
  },
];

type Finding = { file: string; line: number; call: string };

/** `source` with every comment blanked to spaces, so offsets and line numbers still match the file. */
function blankComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (comment) => comment.replace(/[^\n]/g, " "));
}

/** The text from `open` (an opening parenthesis) to its closing one, skipping parentheses inside string literals. */
function argumentsFrom(code: string, open: number): string {
  let depth = 0;
  let quote: string | null = null;
  for (let at = open; at < code.length; at += 1) {
    const char = code[at];
    if (quote) {
      if (char === "\\") {
        at += 1;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
    } else if (char === "(") {
      depth += 1;
    } else if (char === ")") {
      depth -= 1;
      if (depth === 0) {
        return code.slice(open, at + 1);
      }
    }
  }
  return code.slice(open);
}

const CALL = /(?:\b[\w$]+\s*\.\s*)*\b(rm|rmSync|rmdir|rmdirSync|cp|cpSync)\s*\(/g;

/** The recursive tree calls in `source`, and every mention of rimraf. */
function recursiveTreeCalls(file: string, source: string): Finding[] {
  const code = blankComments(source);
  const lineOf = (offset: number) => code.slice(0, offset).split("\n").length;
  const found: Finding[] = [];
  for (const match of code.matchAll(CALL)) {
    const start = match.index ?? 0;
    const args = argumentsFrom(code, start + match[0].length - 1);
    if (/\brecursive\s*:\s*true\b/.test(args)) {
      found.push({ file, line: lineOf(start), call: `${match[0]}${args.slice(1)}`.replace(/\s+/g, " ") });
    }
  }
  for (const match of code.matchAll(/\brimraf\b/g)) {
    found.push({ file, line: lineOf(match.index ?? 0), call: "rimraf" });
  }
  return found;
}

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(path.join(SRC, dir), { withFileTypes: true }).flatMap((entry) => {
    const relative = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      return sourceFiles(relative);
    }
    const isSource = /\.(?:[cm]?[jt]s)$/.test(entry.name) && !entry.name.endsWith(".d.ts");
    const isTest = /\.test(?:[.-][\w-]+)?\.[cm]?[jt]s$/.test(entry.name) || entry.name.includes("test-helpers");
    return isSource && !isTest ? [relative] : [];
  });
}

describe("a recursive delete or copy of a workspace or flow tree goes through the held-folder walks", () => {
  it("finds the call shapes it looks for", () => {
    const sample = [
      "await fs.rm(entry, { recursive: true, force: false });",
      "nodeFs.rmSync(dir, {\n  recursive: true,\n});",
      "await fs.promises.cp(from, to, { recursive: true, filter: (s) => keep(s) });",
      "cpSync(a, b, { recursive: true });",
      "rm(path, { force: true }); // recursive: true",
      "import { rimraf } from 'rimraf';",
    ].join("\n");
    expect(recursiveTreeCalls("sample.ts", sample).map((finding) => finding.line)).toEqual([1, 2, 5, 6, 8, 8]);
  });

  it("finds none outside the walks, except the state-dir trees named with their reasons", () => {
    const files = SCANNED.flatMap((dir) => sourceFiles(dir)).filter((file) => !HELPERS.has(file));
    expect(files).toEqual(expect.arrayContaining(["workspaces/files.ts", "flowdown/runtime/build-patch.ts"]));
    const found = files.flatMap((file) => recursiveTreeCalls(file, fs.readFileSync(path.join(SRC, file), "utf8")));
    const allowed = (finding: Finding) =>
      ALLOWED.some((entry) => entry.file === finding.file && finding.call.startsWith(entry.call));
    expect(
      found.filter((finding) => !allowed(finding)).map((finding) => `${finding.file}:${finding.line} ${finding.call}`),
    ).toEqual([]);
    const unused = ALLOWED.filter(
      (entry) => !found.some((finding) => entry.file === finding.file && finding.call.startsWith(entry.call)),
    );
    expect(unused.map((entry) => `${entry.file} ${entry.call}`)).toEqual([]);
  });
});
