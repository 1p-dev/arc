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
 * withTimeout passes every test written for it. It fails on a function, method,
 * arrow or property that arms its own timer (setTimeout on any receiver, or
 * AbortSignal.timeout) and either
 *
 * - has a name that says it bounds work by time: with...Timeout,
 *   with...Deadline, race...Timeout, ...WithinDeadline, or any name ending in
 *   Timeout, Deadline, Grace or Ceiling (awaitCleanupWithGrace,
 *   createOAuthExchangeDeadline); or
 * - has a waitFor... or await... name and races (Promise.race) against that
 *   timer (waitForLatch, waitForHolder, waitForGracefulStop).
 *
 * A domain wrapper built on withTimeout (compactWithSafetyTimeout,
 * runDiscordTaskWithTimeout, executeJobCoreWithTimeout...) arms none, and
 * passes. So does a waitFor... poller that sleeps between checks without a race.
 *
 * What it does not catch, said plainly: the check reads names, so a function
 * named for its domain that races its own timer, or a race written inline in a
 * larger function, passes. On 2026-10-19, 27 functions still race their own
 * setTimeout that way (runAcpCleanupStep in gateway/session-reset-service.ts,
 * GatewayClient.stopAndWait, probeRendererOrThrow in browser/cdp.ts,
 * ensureAcpSpawnCwd, channel probes such as probeTwitch and probeZalouser), and
 * about eighty build their own AbortController or AbortSignal.timeout deadline
 * inline, most of them for a fetch. They are left under code-shape's no-sweep
 * rule: a change that reshapes one moves it to withTimeout or deadlineSignal.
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
  // Inactivity watchdogs: the timer is re-armed on every stream event and ends a
  // stream that has gone silent, which a one-shot deadline cannot express.
  "src/agents/pi-embedded-runner/provider-first-content-timeout.ts#wrapStreamFnFirstContentTimeout":
    "a stream watchdog re-armed on every event",
  "src/agents/pi-embedded-runner/provider-first-content-timeout.ts#armStallDeadline":
    "a stream watchdog re-armed on every event",
  // The maintenance queue's overrun report: the timer reports and releases a run
  // that is still going and re-arms itself, and nothing waits on it.
  "src/gateway/maintenance-scheduler.ts#onCeiling": "reports an overrunning run and re-arms; waits on nothing",
};

/** with...Timeout, with...Deadline, race...Timeout, ...WithinDeadline, in any case of the first letter. */
const TIMEOUT_HELPER_NAME = /(?:^|[a-z])(?:[Ww]ith|[Rr]ace)[A-Za-z]*(?:Timeout|Deadline)/;
/** Any name ending in a word that says it bounds work by time. */
const TIMEOUT_SUFFIX_NAME = /(?:Timeout|Deadline|Grace|Ceiling)$/;
/** waitFor... and await... names, the wrappers that race the work against a timer. */
const WAIT_HELPER_NAME = /^#?(?:waitFor|await)[A-Z]/;

/** A cheap text pre-filter, so only files that could hold the shape are parsed. */
const MIGHT_HOLD_THE_SHAPE = (text: string) =>
  /setTimeout|AbortSignal\.timeout/.test(text) &&
  (/(?:[Ww]ith|[Rr]ace)[A-Za-z]*(?:Timeout|Deadline)|(?<!set|clear|\.)(?:Timeout|Deadline|Grace|Ceiling)\b/.test(
    text,
  ) ||
    /Promise\.race/.test(text));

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

type BodyShape = { armsTimer: boolean; races: boolean };

/** Whether `body` calls setTimeout (any receiver) or AbortSignal.timeout, and whether it calls Promise.race. */
function readBodyShape(body: ts.Node, sourceFile: ts.SourceFile): BodyShape {
  const shape: BodyShape = { armsTimer: false, races: false };
  const look = (node: ts.Node) => {
    if (shape.armsTimer && shape.races) {
      return;
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : undefined;
      const text = callee.getText(sourceFile);
      if (name === "setTimeout" || text === "AbortSignal.timeout") {
        shape.armsTimer = true;
      }
      if (text === "Promise.race") {
        shape.races = true;
      }
    }
    ts.forEachChild(node, look);
  };
  look(body);
  return shape;
}

/** The guarded shape: a timer of its own, under a name that says time or a wait that races it. */
function isTimeoutHelper(name: string, body: ts.Node, sourceFile: ts.SourceFile): boolean {
  const byName = TIMEOUT_HELPER_NAME.test(name) || TIMEOUT_SUFFIX_NAME.test(name);
  const byWait = WAIT_HELPER_NAME.test(name);
  if (!byName && !byWait) {
    return false;
  }
  const shape = readBodyShape(body, sourceFile);
  return shape.armsTimer && (byName || shape.races);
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
    if (name && body && isTimeoutHelper(name, body, sourceFile)) {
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

  it("recognizes the shape it guards against, and passes a wrapper built on the shared helper and a poller", () => {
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
      class Cleanup {
        private async awaitCleanupWithGrace(work: Promise<void>) {
          let timer;
          await Promise.race([work, new Promise((r) => { timer = setTimeout(r, 5); })]);
        }
      }
      function createRefreshDeadline() {
        const controller = new AbortController();
        setTimeout(() => controller.abort(), 5);
        return controller.signal;
      }
      async function waitForHolder(previous: Promise<void>) {
        await Promise.race([previous, new Promise((r) => setTimeout(r, 5))]);
      }
      async function waitForPort(probe: () => Promise<boolean>) {
        while (!(await probe())) {
          await new Promise((r) => setTimeout(r, 5));
        }
      }
    `;
    expect(findTimeoutImplementations("probe.ts", source).map((offence) => offence.key)).toEqual([
      "probe.ts#withDeadline",
      "probe.ts#raceWithTimeout",
      "probe.ts#runWithTimeout",
      "probe.ts#TimeoutError",
      "probe.ts#awaitCleanupWithGrace",
      "probe.ts#createRefreshDeadline",
      "probe.ts#waitForHolder",
    ]);
  });

  it("sees the owner's own implementation, so a broken scan cannot pass by finding nothing", () => {
    const owner = fs.readFileSync(path.join(runtimeRoot, OWNER), "utf8");
    expect(findTimeoutImplementations(OWNER, owner).map((offence) => offence.key)).toContain(`${OWNER}#TimeoutError`);
  });
});
