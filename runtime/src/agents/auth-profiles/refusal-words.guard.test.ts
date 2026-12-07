/**
 * Every refusal sentence is worded for whoever reads it (T-1207 Done Gate): an outsider is told the reason only, never
 * the operator's account name or "turn it on". The words come from canon `accountUseRefusalSentence`, whose third
 * argument says who reads it, and from `accountUseRefusalMessage`, whose fourth argument is the turn it answers. This
 * scan finds every call outside their own files and fails on one that leaves the reader out, unless it is named below
 * with why the run's scope (or the reader) is enough. A named call that now passes it fails too: drop its row.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const RUNTIME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/** The helper, the argument count that names the reader, and the file that defines it. */
const WORDERS = [
  { name: "accountUseRefusalSentence", readerArgs: 3, home: "src/canon/account-use.ts" },
  { name: "accountUseRefusalMessage", readerArgs: 4, home: "src/agents/auth-profiles/account-use-refusal.ts" },
  { name: "onlyWhenPickedMessage", readerArgs: 3, home: "src/agents/auth-profiles/routability.ts" },
] as const;

/** `file#helper` → why a call that leaves the reader out is still worded for its reader. */
const READER_FROM_SCOPE: Readonly<Record<string, string>> = {
  "src/agents/auth-profile-rotation.ts#accountUseRefusalMessage":
    "mid-run rotation: inside the run, so accountUseRefusalMessage reads the run's turn from its scope",
  "src/agents/claude-cli-provision.ts#onlyWhenPickedMessage":
    "a harness's CLI sign-in pick, which holds no turn: the run's scope if any, else unknown, so the reason only",
};

type Call = { key: string; line: number; args: number };

function sourceFiles(): string[] {
  return execFileSync("git", ["ls-files", "src", "extensions"], { cwd: RUNTIME, encoding: "utf8" })
    .split("\n")
    .filter(
      (file) => /\.(ts|mts|tsx)$/.test(file) && !/\.test\.|\.test-|test-helpers|test-support|\.d\.ts$/.test(file),
    );
}

function calls(): Call[] {
  const found: Call[] = [];
  for (const file of sourceFiles()) {
    const text = fs.readFileSync(path.join(RUNTIME, file), "utf8");
    if (!WORDERS.some((worder) => text.includes(worder.name))) {
      continue;
    }
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const callee = ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression;
        const worder = ts.isIdentifier(callee) ? WORDERS.find((entry) => entry.name === callee.text) : undefined;
        if (worder && file !== worder.home) {
          found.push({
            key: `${file}#${worder.name}`,
            line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
            args: node.arguments.length,
          });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return found;
}

function readerArgs(key: string): number {
  return WORDERS.find((worder) => key.endsWith(`#${worder.name}`))?.readerArgs ?? 0;
}

describe("refusal words name their reader", () => {
  const found = calls();

  it("finds the callers (the scan is not blind)", () => {
    expect(found.some((call) => call.key === "src/agents/model-fallback.ts#accountUseRefusalMessage")).toBe(true);
    expect(found.some((call) => call.key === "src/canon/availability-verdict.ts#accountUseRefusalSentence")).toBe(true);
    expect(found.some((call) => call.key === "src/agents/providers/provider-access.ts#onlyWhenPickedMessage")).toBe(
      true,
    );
  });

  it("every call passes the reader, or is named with why its scope is enough", () => {
    const unnamed = found
      .filter((call) => call.args < readerArgs(call.key) && !(call.key in READER_FROM_SCOPE))
      .map((call) => `${call.key}:${call.line}`);
    expect(unnamed).toEqual([]);
  });

  it("names no call that already passes its reader, nor one that is gone", () => {
    const stale = Object.keys(READER_FROM_SCOPE).filter((key) => {
      const mine = found.filter((call) => call.key === key);
      // Gone (no call left) or every call now passes its reader: either way the row is stale.
      return !mine.some((call) => call.args < readerArgs(key));
    });
    expect(stale).toEqual([]);
  });
});
