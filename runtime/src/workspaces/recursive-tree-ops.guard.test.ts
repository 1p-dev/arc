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
 * This reads the source `SCANNED` names (`runtime/src/workspaces/`, `flowdown/`, `apps/` and the agent code that cleans a workspace's trees) and fails on any recursive `rm`,
 * `rmSync`, `rmdir`, `cp` or `cpSync` (promises, sync or callback form, through any object), and on any use of
 * `rimraf`, outside the walks, naming the file and line. A call on a tree no agent can write is named below with its
 * reason; a named call that no longer exists fails too, so the list cannot go stale.
 */

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** Folders, and single files, holding trees an agent can write: its workspace's own, and the agent code that cleans them (#152). */
const SCANNED = [
  "workspaces",
  "flowdown",
  "apps",
  "agents/forge/apply-pack.ts",
  "agents/registry",
  "agents/sandbox/chat-upload-cleanup.ts",
  "agents/skills/sync.ts",
  "agents/skills/workspace.ts",
  "agents/subagent-attachments.ts",
  "agents/subagent-registry.ts",
  "agents/subagent-spawn.ts",
];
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

/** Where the string or template literal opening at `open` ends (one past its closing quote). */
function endOfString(source: string, open: number): number {
  const quote = source[open];
  for (let at = open + 1; at < source.length; at += 1) {
    if (source[at] === "\\") {
      at += 1;
    } else if (source[at] === quote) {
      return at + 1;
    } else if (quote !== "`" && source[at] === "\n") {
      return at;
    }
  }
  return source.length;
}

/**
 * `source` with every comment blanked to spaces, so offsets and line numbers still match the file. String and template
 * literals are stepped over whole, so a `//` or `/*` inside one (a URL, say) does not start a comment and hide a call
 * after it on the same line.
 */
function blankComments(source: string): string {
  // Built from slices, so every offset stays a UTF-16 index into `source`: `[^\n]` without the `u` flag blanks one
  // code unit at a time, and a character outside the BMP keeps its two.
  let out = "";
  let copied = 0;
  const blank = (from: number, to: number) => {
    out += source.slice(copied, from) + source.slice(from, to).replace(/[^\n]/g, " ");
    copied = to;
  };
  let at = 0;
  while (at < source.length) {
    const char = source[at];
    const next = source[at + 1];
    if (char === '"' || char === "'" || char === "`") {
      at = endOfString(source, at);
    } else if (char === "/" && next === "/") {
      const end = source.indexOf("\n", at);
      const stop = end < 0 ? source.length : end;
      blank(at, stop);
      at = stop;
    } else if (char === "/" && next === "*") {
      const end = source.indexOf("*/", at + 2);
      const stop = end < 0 ? source.length : end + 2;
      blank(at, stop);
      at = stop;
    } else {
      at += 1;
    }
  }
  return out + source.slice(copied);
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

const TREE_CALLS = ["rm", "rmSync", "rmdir", "rmdirSync", "cp", "cpSync"];
/** `import { rm as wipe }` and `const { rm: wipe } = fs`: the names a file calls the tree calls by. */
const ALIAS = new RegExp(`\\b(?:${TREE_CALLS.join("|")})\\s*(?:\\bas\\s+|:\\s*)([\\w$]+)`, "g");
/** Recursive unless it says `recursive: false`: `recursive: true`, the `{ recursive }` shorthand, or a variable. */
const RECURSIVE = /\brecursive\b(?!\s*:\s*false\b)/;

/** The recursive tree calls in `source`, under their own names or a file's aliases, and every mention of rimraf. */
function recursiveTreeCalls(file: string, source: string): Finding[] {
  const code = blankComments(source);
  const lineOf = (offset: number) => code.slice(0, offset).split("\n").length;
  const names = [...TREE_CALLS, ...[...code.matchAll(ALIAS)].map((match) => match[1] ?? "")].filter(Boolean);
  const call = new RegExp(`(?:\\b[\\w$]+\\s*\\.\\s*)*\\b(?:${names.join("|")})\\s*\\(`, "g");
  const found: Finding[] = [];
  for (const match of code.matchAll(call)) {
    const start = match.index ?? 0;
    const args = argumentsFrom(code, start + match[0].length - 1);
    if (RECURSIVE.test(args)) {
      found.push({ file, line: lineOf(start), call: `${match[0]}${args.slice(1)}`.replace(/\s+/g, " ") });
    }
  }
  for (const match of code.matchAll(/\brimraf\b/g)) {
    found.push({ file, line: lineOf(match.index ?? 0), call: "rimraf" });
  }
  return found;
}

function sourceFiles(dir: string): string[] {
  if (/\.[cm]?[jt]s$/.test(dir)) {
    return [dir];
  }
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
      'const home = "http://x"; fs.rm(d, { recursive: true });',
      "const s = '/* not a comment'; cpSync(a, b, { recursive: true }); // */",
      'import { rm as wipe } from "node:fs/promises"; await wipe(d, { recursive: true });',
      "rmSync(d, { recursive });",
      "rm(d, { recursive: false, force: true });",
    ].join("\n");
    expect(recursiveTreeCalls("sample.ts", sample).map((finding) => finding.line)).toEqual([
      1, 2, 5, 6, 9, 10, 11, 12, 8, 8,
    ]);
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
