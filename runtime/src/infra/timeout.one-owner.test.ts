import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * One owner for "run this under a deadline": infra/timeout.ts.
 *
 * Until 2026-10-18 the runtime carried about thirty local timeout helpers
 * (withTimeout, withDeadline, runWithTimeout, fetchWithTimeout, two copies of a
 * context search TimeoutError...), with different signatures, error shapes and
 * readings of 0, and most of them stopped waiting while the work kept running:
 * an archive went on extracting after "extract zip timed out", an IRC connect
 * left its socket open, a model probe hung on a provider that ignored its
 * signal. They were folded into infra/timeout.ts (code-shape: one
 * implementation of each helper).
 *
 * Source-level, like the canon one-owner guards, because "nobody writes a
 * second one" is not something a behavioural test can see: a new local
 * withTimeout passes every test written for it. The shape is a function whose
 * name says it bounds work by time and whose body arms its own timer. A domain
 * wrapper built on withTimeout (compactWithSafetyTimeout,
 * runDiscordTaskWithTimeout, executeJobCoreWithTimeout...) arms none, and
 * passes.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const runtimeRoot = path.resolve(here, "../..");
const ROOTS = ["src", "extensions"] as const;
const OWNER = "src/infra/timeout.ts";

/**
 * Helpers of the shape that stay, each with the reason. Adding one is a
 * deliberate edit, which is the point.
 */
const ALLOWED: Record<string, string> = {
  // Process-kill timeouts: the deadline signals a child process and waits for it
  // to exit, which is not a promise race; out of scope for the shared helper.
  "src/process/exec.ts#runCommandWithTimeout": "kills a child process at its deadline",
  "extensions/matrix/src/matrix/deps.ts#runFixedCommandWithTimeout": "kills a child process at its deadline",
};

/** with...Timeout, with...Deadline, race...Timeout, ...WithinDeadline, in any case of the first letter. */
const TIMEOUT_HELPER_NAME = /(?:^|[a-z])(?:[Ww]ith|[Rr]ace)[A-Za-z]*(?:Timeout|Deadline)/;

/** A cheap text pre-filter, so only files that could hold the shape are parsed. */
const MIGHT_HOLD_THE_SHAPE = (text: string) =>
  /setTimeout|AbortSignal\.timeout/.test(text) && /(?:[Ww]ith|[Rr]ace)[A-Za-z]*(?:Timeout|Deadline)/.test(text);

function isProductionSource(name: string): boolean {
  return /\.(?:ts|tsx|mts)$/.test(name) && !/\.(?:test|spec)\.|\.d\.ts$/.test(name);
}

function listSources(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      listSources(full, out);
    } else if (entry.isFile() && isProductionSource(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

/** True when `body` calls setTimeout (any receiver) or AbortSignal.timeout. */
function armsItsOwnTimer(body: ts.Node, sourceFile: ts.SourceFile): boolean {
  let arms = false;
  const look = (node: ts.Node) => {
    if (arms) {
      return;
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : undefined;
      if (name === "setTimeout" || callee.getText(sourceFile) === "AbortSignal.timeout") {
        arms = true;
        return;
      }
    }
    ts.forEachChild(node, look);
  };
  look(body);
  return arms;
}

type Offence = { key: string; line: number; kind: "helper" | "TimeoutError class" };

/** The timeout-style helpers and TimeoutError classes one source text defines. */
function findTimeoutImplementations(fileName: string, text: string): Offence[] {
  const sourceFile = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const offences: Offence[] = [];
  const record = (node: ts.Node, name: string, kind: Offence["kind"]) => {
    offences.push({
      key: `${fileName}#${name}`,
      line: sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1,
      kind,
    });
  };
  const visit = (node: ts.Node) => {
    if (ts.isClassDeclaration(node) && node.name?.text === "TimeoutError") {
      record(node, "TimeoutError", "TimeoutError class");
    }
    let name: string | undefined;
    let body: ts.Node | undefined;
    if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name && node.body) {
      name = node.name.getText(sourceFile);
      body = node.body;
    } else if (
      (ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node) || ts.isPropertyAssignment(node)) &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
    ) {
      name = node.name.getText(sourceFile);
      body = node.initializer.body;
    }
    if (name && body && TIMEOUT_HELPER_NAME.test(name) && armsItsOwnTimer(body, sourceFile)) {
      record(node, name, "helper");
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return offences;
}

function scanTree(): Offence[] {
  const offences: Offence[] = [];
  for (const root of ROOTS) {
    for (const file of listSources(path.join(runtimeRoot, root))) {
      const relative = path.relative(runtimeRoot, file).split(path.sep).join("/");
      if (relative === OWNER) {
        continue;
      }
      const text = fs.readFileSync(file, "utf8");
      if (!MIGHT_HOLD_THE_SHAPE(text) && !/class\s+TimeoutError\b/.test(text)) {
        continue;
      }
      offences.push(...findTimeoutImplementations(relative, text));
    }
  }
  return offences;
}

describe("infra/timeout.ts is the one deadline helper", () => {
  const offences = scanTree();

  it("has no other withTimeout-style helper that arms its own timer, and no second TimeoutError", () => {
    const unexpected = offences
      .filter((offence) => !(offence.key in ALLOWED))
      .map((offence) => `${offence.key.replace("#", ":" + offence.line + " ")} (${offence.kind})`);
    expect(
      unexpected,
      "Use withTimeout or deadlineSignal from infra/timeout.ts (player-one/plugin-sdk/text-runtime in an extension), " +
        "and write a value-returning or domain wrapper as a thin layer with a catch on TimeoutError.is or the deadline's own signal.",
    ).toEqual([]);
  });

  it("lists only allowed helpers that still exist", () => {
    const found = new Set(offences.map((offence) => offence.key));
    expect(Object.keys(ALLOWED).filter((key) => !found.has(key))).toEqual([]);
  });

  it("recognizes the shape it guards against, and passes a wrapper built on the shared helper", () => {
    const source = `
      export async function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
        return await Promise.race([work, new Promise<T>((_, reject) => setTimeout(() => reject(new Error("late")), ms))]);
      }
      const raceWithTimeout = (work: Promise<void>) => Promise.race([work, new Promise((r) => globalThis.setTimeout(r, 5))]);
      class Probe {
        private runWithTimeout(signal: AbortSignal) { return AbortSignal.any([signal, AbortSignal.timeout(5)]); }
      }
      class TimeoutError extends Error {}
      export async function compactWithSafetyTimeout(compact: () => Promise<void>) {
        return await withTimeout(() => compact(), { timeoutMs: 5 });
      }
    `;
    expect(findTimeoutImplementations("probe.ts", source).map((offence) => offence.key)).toEqual([
      "probe.ts#withDeadline",
      "probe.ts#raceWithTimeout",
      "probe.ts#runWithTimeout",
      "probe.ts#TimeoutError",
    ]);
  });

  it("sees the owner's own implementation, so a broken scan cannot pass by finding nothing", () => {
    const owner = fs.readFileSync(path.join(runtimeRoot, OWNER), "utf8");
    expect(findTimeoutImplementations(OWNER, owner).map((offence) => offence.key)).toContain(`${OWNER}#TimeoutError`);
  });
});
