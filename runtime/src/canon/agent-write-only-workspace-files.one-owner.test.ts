import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  AGENT_SUGGESTIONS_FILE,
  AGENT_WRITE_ONLY_WORKSPACE_FILES,
  isAgentWriteOnlyWorkspaceFile,
} from "./agent-write-only-workspace-files.js";

/**
 * One owner for "which workspace files does a jailed agent write and never read
 * back": `isAgentWriteOnlyWorkspaceFile` and the name beside it.
 *
 * The defect this exists to prevent is not a wrong answer, it is a PARTIAL one.
 * Before 2026-09-20 the fact was restated at four sites and the guard that
 * mattered was at none of them: the prompt config kept the file out of the
 * bootstrap allow-list, the knowledge loader skipped it, the workspace-write
 * tool compared a lowercased string against `"suggestions.md"`, and the writer
 * joined the literal onto a workspace path -- while `read` and `sandbox_search`
 * handed the whole file back to anyone who asked for it by name. A fifth copy
 * is how the next guard ends up covering the read and not the listing.
 *
 * Source-level, like `agent-local-resource-principal.one-owner.test.ts` and the
 * sandbox classifier's pin, because "nobody re-derives this" cannot be stated at
 * any other level: a behavioural test only ever covers the readers someone
 * remembered to write a case for.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const runtimeSrc = path.resolve(here, "..");

/**
 * Every module that decides something about this file by path.
 *
 * Adding one is a deliberate edit, which is the point: a new guard keyed on the
 * notebook's name should be a line here and not a silent second definition.
 */
const CONSUMERS = [
  "agents/sandbox/write-only-files.ts",
  // The jail upload and its content signature leave the files out.
  "agents/sandbox/ssh-backend.ts",
  // The one-time import of a left-over notebook into rows (2026-10-20).
  "agents/sandbox/suggestions/legacy-file.ts",
  "workspaces/tools/shared.ts",
  "knowledge/sandbox-memory-search.ts",
] as const;

/**
 * The shapes a hand-rolled copy actually takes. Each is a way of deciding about
 * the notebook that is not a call to the shared predicate or a use of the
 * shared constant.
 */
const FORBIDDEN = [
  {
    name: "the literal joined onto a path",
    pattern: /(?:join|resolve)\s*\([^)]*["'`]SUGGESTIONS\.md["'`]/i,
  },
  {
    name: 'a locally rewritten name test (`=== "suggestions.md"`)',
    pattern: /[=!]==\s*["'`]suggestions\.md["'`]/i,
  },
  {
    name: 'a locally rewritten suffix test (`endsWith("SUGGESTIONS.md")`)',
    pattern: /\.(?:endsWith|startsWith|includes)\s*\(\s*["'`]\/?SUGGESTIONS\.md["'`]/i,
  },
] as const;

/** Every `.ts` file under runtime/src, tests and the canon module aside. */
function collectSources(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "dist") {
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts")) {
        continue;
      }
      if (full.startsWith(path.join(runtimeSrc, "canon", "agent-write-only-workspace-files"))) {
        continue;
      }
      out.push(full);
    }
  };
  walk(runtimeSrc);
  return out;
}

function readConsumer(relative: string): string {
  const file = path.join(runtimeSrc, relative);
  const source = fs.readFileSync(file, "utf-8");
  // A by-path reader that silently read an empty or moved file would assert the
  // absence of an idiom from nothing at all.
  expect(source.length, `${relative} is empty or missing`).toBeGreaterThan(200);
  return source;
}

describe("the agent-write-only workspace files have one owner", () => {
  it("catches each forbidden idiom in a synthetic line", () => {
    // The positive control. Without it a clean sweep below would be equally
    // consistent with three patterns that match nothing at all.
    const decoys = [
      '  const filePath = path.join(workspace, "SUGGESTIONS.md");',
      '  if (normalised === "suggestions.md") {',
      '  if (rel.endsWith("SUGGESTIONS.md")) continue;',
    ];
    for (const [index, rule] of FORBIDDEN.entries()) {
      expect(rule.pattern.test(decoys[index]), `${rule.name} matched nothing`).toBe(true);
    }
  });

  it("finds no module under runtime/src carrying its own copy", () => {
    const offences: string[] = [];
    for (const file of collectSources()) {
      const relative = path.relative(runtimeSrc, file).split(path.sep).join("/");
      for (const line of fs.readFileSync(file, "utf-8").split("\n")) {
        const trimmed = line.trim();
        // Comments and tool descriptions narrate this file to a model on
        // purpose; what is banned is DECIDING with the literal.
        if (trimmed.startsWith("*") || trimmed.startsWith("//") || trimmed.startsWith("/*")) {
          continue;
        }
        for (const rule of FORBIDDEN) {
          if (rule.pattern.test(line)) {
            offences.push(`${relative}: ${rule.name} -- ${trimmed}`);
          }
        }
      }
    }
    expect(offences).toEqual([]);
  });

  it("keeps every listed consumer importing the canon module", () => {
    const missing = CONSUMERS.filter(
      (relative) => !readConsumer(relative).includes("agent-write-only-workspace-files.js"),
    );
    expect(missing).toEqual([]);
  });
});

describe("what the predicate decides", () => {
  it("names the notebook and nothing else", () => {
    expect(AGENT_WRITE_ONLY_WORKSPACE_FILES).toEqual([AGENT_SUGGESTIONS_FILE]);
    expect(AGENT_SUGGESTIONS_FILE).toBe("SUGGESTIONS.md");
  });

  it("matches every spelling a resolver can hand it", () => {
    for (const spelling of [
      "SUGGESTIONS.md",
      "/workspace/SUGGESTIONS.md",
      "/home/agent/workspaces/bay/SUGGESTIONS.md",
      "nested/SUGGESTIONS.md",
      "C:\\workspace\\SUGGESTIONS.md",
      "  /workspace/SUGGESTIONS.md  ",
    ]) {
      expect(isAgentWriteOnlyWorkspaceFile(spelling), spelling).toBe(true);
    }
  });

  it("is case-insensitive, because a case-insensitive mount opens the same file", () => {
    expect(isAgentWriteOnlyWorkspaceFile("suggestions.md")).toBe(true);
    expect(isAgentWriteOnlyWorkspaceFile("/workspace/Suggestions.MD")).toBe(true);
  });

  it("leaves every other workspace file alone", () => {
    for (const spelling of [
      "",
      "   ",
      "AGENTS.md",
      "KNOWLEDGE/pricing.md",
      "SUGGESTIONS.md.bak",
      "my-SUGGESTIONS.md",
      "suggestions",
      "/workspace",
    ]) {
      expect(isAgentWriteOnlyWorkspaceFile(spelling), spelling).toBe(false);
    }
  });

  it("answers false rather than throwing for a non-string", () => {
    expect(isAgentWriteOnlyWorkspaceFile(undefined)).toBe(false);
    expect(isAgentWriteOnlyWorkspaceFile(null)).toBe(false);
  });
});
