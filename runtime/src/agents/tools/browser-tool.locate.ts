/**
 * `act` with `find` or `steps` (planning/browser-locate): the agent names what
 * to act on in its own words, a side call picks the element from a snapshot
 * the agent never sees, and the result says what was pressed, one line a step.
 *
 * A sequence runs in order and stops at the first step the locator is not
 * sure of, or that fails, and says which steps did not run. After a click that
 * is not the last step the remaining steps are located again against a fresh
 * snapshot, because a click can open or change the page; typing and choosing
 * cannot, so a login is one locate call.
 */

import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { BrowserActRequest } from "../../browser/client-actions-core.js";
import { browserSnapshot } from "../../browser/client.js";
import type { LocateKind } from "../../browser/locate/candidates.js";
import { actedLine, describeTarget, type LocateDecision, stoppedLine } from "../../browser/locate/decide.js";
import type { LocateContext, LocateOutcome, LocateParams } from "../../browser/locate/locate.runtime.js";
import type { LocateStep } from "../../browser/locate/questions.js";
import { wrapExternalContent } from "../../security/external-content.js";
import { executeActAction } from "./browser-tool.actions.js";
import { ToolInputError } from "./common.js";
import { isSidekickStaleElementRefusal } from "./nodes-control.js";

/** Steps one call may run: a form or a login, not a script (the oversight question in STEP-COST.md step 3). */
export const LOCATE_MAX_STEPS = 8;
/** The phrase is the agent's description of one element, not a page of text. */
export const LOCATE_FIND_MAX_CHARS = 300;
/**
 * The locate snapshot never reaches the agent, so it is not held to the 80k
 * the agent reads: German Wikipedia's article is 930k characters, and the
 * element the agent named may be near its end.
 */
export const LOCATE_SNAPSHOT_MAX_CHARS = 2_000_000;

const LOCATE_KINDS: ReadonlySet<string> = new Set<LocateKind>(["click", "type", "select"]);

function isLocateKind(value: unknown): value is LocateKind {
  return typeof value === "string" && LOCATE_KINDS.has(value);
}

type BrowserProxyRequest = (opts: {
  method: string;
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  timeoutMs?: number;
  profile?: string;
}) => Promise<unknown>;

/** One step as the agent wrote it: what to act on, and the action's own fields. */
type ActStep = LocateStep & {
  text?: string;
  submit?: boolean;
  slowly?: boolean;
  values?: string[];
  doubleClick?: boolean;
  button?: string;
  modifiers?: string[];
};

/** The locator, loaded only when an act names its element in words. */
async function runLocator(ctx: LocateContext | null, params: LocateParams): Promise<LocateOutcome> {
  const { locateSteps } = await import("../../browser/locate/locate.runtime.js");
  return locateSteps(ctx, params);
}

const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

const deps = { browserSnapshot, executeActAction, locateSteps: runLocator, pause };

export const __testing = {
  setDepsForTest(overrides: Partial<typeof deps> | null): void {
    deps.browserSnapshot = overrides?.browserSnapshot ?? browserSnapshot;
    deps.executeActAction = overrides?.executeActAction ?? executeActAction;
    deps.locateSteps = overrides?.locateSteps ?? runLocator;
    deps.pause = overrides?.pause ?? pause;
  },
};

/**
 * How long to wait before looking again at a page that showed no elements. A
 * tab the Sidekick extension has just opened is not attached yet, and its
 * first snapshot came back empty (live, 2026-11-02).
 */
export const LOCATE_EMPTY_PAGE_WAIT_MS = 800;

/** Whether an act request names its element in words rather than by ref. */
export function isLocateRequest(request: Record<string, unknown>): boolean {
  return typeof request.find === "string" || Array.isArray(request.steps);
}

function readStep(raw: unknown, where: string): ActStep {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ToolInputError(`${where}: give an object with kind and find`);
  }
  const step = raw as Record<string, unknown>;
  const kind = step.kind;
  if (!isLocateKind(kind)) {
    throw new ToolInputError(`${where}: find works with kind click, type or select`);
  }
  const find = typeof step.find === "string" ? step.find.trim() : "";
  if (!find) {
    throw new ToolInputError(`${where}: find says what to act on, in your own words`);
  }
  if (find.length > LOCATE_FIND_MAX_CHARS) {
    throw new ToolInputError(`${where}: find is at most ${LOCATE_FIND_MAX_CHARS} characters`);
  }
  if (kind === "type" && typeof step.text !== "string") {
    throw new ToolInputError(`${where}: a type step needs text`);
  }
  if (kind === "select" && (!Array.isArray(step.values) || !step.values.every((value) => typeof value === "string"))) {
    throw new ToolInputError(`${where}: a select step needs values`);
  }
  if (typeof step.ref === "string" && step.ref.trim()) {
    throw new ToolInputError(`${where}: give find or ref, not both`);
  }
  return {
    kind,
    find,
    ...(typeof step.text === "string" ? { text: step.text } : {}),
    ...(typeof step.submit === "boolean" ? { submit: step.submit } : {}),
    ...(typeof step.slowly === "boolean" ? { slowly: step.slowly } : {}),
    ...(Array.isArray(step.values)
      ? { values: step.values.filter((value): value is string => typeof value === "string") }
      : {}),
    ...(typeof step.doubleClick === "boolean" ? { doubleClick: step.doubleClick } : {}),
    ...(typeof step.button === "string" ? { button: step.button } : {}),
    ...(Array.isArray(step.modifiers)
      ? { modifiers: step.modifiers.filter((value): value is string => typeof value === "string") }
      : {}),
  };
}

/** The steps an act names, checked once here: one from `find`, or the list in `steps`. */
export function readLocateSteps(request: Record<string, unknown>): ActStep[] {
  if (Array.isArray(request.steps)) {
    if (typeof request.find === "string") {
      throw new ToolInputError("act: give find for one step or steps for several, not both");
    }
    if (request.steps.length === 0 || request.steps.length > LOCATE_MAX_STEPS) {
      throw new ToolInputError(`act: steps takes 1 to ${LOCATE_MAX_STEPS} steps`);
    }
    return request.steps.map((step, index) => readStep(step, `act steps[${index}]`));
  }
  return [readStep(request, "act")];
}

function toActRequest(step: ActStep, ref: string, targetId: string | undefined): BrowserActRequest {
  const target = targetId ? { targetId } : {};
  if (step.kind === "type") {
    return {
      kind: "type",
      ref,
      text: step.text ?? "",
      ...(step.submit !== undefined ? { submit: step.submit } : {}),
      ...(step.slowly !== undefined ? { slowly: step.slowly } : {}),
      ...target,
    };
  }
  if (step.kind === "select") {
    return { kind: "select", ref, values: step.values ?? [], ...target };
  }
  return {
    kind: "click",
    ref,
    ...(step.doubleClick !== undefined ? { doubleClick: step.doubleClick } : {}),
    ...(step.button !== undefined ? { button: step.button } : {}),
    ...(step.modifiers !== undefined ? { modifiers: step.modifiers } : {}),
    ...target,
  };
}

type StepReport = {
  find: string;
  kind: LocateKind;
  outcome: "acted" | "unsure" | "none" | "failed" | "not-run";
  ref?: string;
  p?: number;
};

/** Locate the steps and act on them in order; the agent reads one line a step. */
export async function executeLocateAct(params: {
  request: Record<string, unknown>;
  baseUrl?: string;
  profile?: string;
  proxyRequest: BrowserProxyRequest | null;
  locate: LocateContext | null;
}): Promise<AgentToolResult<unknown>> {
  const { request, baseUrl, profile, proxyRequest } = params;
  const steps = readLocateSteps(request);
  let targetId = typeof request.targetId === "string" && request.targetId.trim() ? request.targetId.trim() : undefined;

  const look = async (): Promise<{ snapshot: string; url: string }> => {
    const query = {
      format: "ai" as const,
      refs: "aria" as const,
      maxChars: LOCATE_SNAPSHOT_MAX_CHARS,
      ...(targetId ? { targetId } : {}),
    };
    const taken = proxyRequest
      ? ((await proxyRequest({ method: "GET", path: "/snapshot", profile, query })) as Awaited<
          ReturnType<typeof browserSnapshot>
        >)
      : await deps.browserSnapshot(baseUrl, { ...query, profile });
    if (taken.format !== "ai") {
      throw new Error("the browser returned no AI snapshot to locate in");
    }
    targetId = taken.targetId || targetId;
    return { snapshot: taken.snapshot, url: taken.url };
  };
  const locate = async (from: number): Promise<{ outcome: LocateOutcome; offset: number }> => {
    const run = async () => {
      const page = await look();
      return deps.locateSteps(params.locate, {
        steps: steps.slice(from),
        snapshot: page.snapshot,
        page: { url: page.url },
      });
    };
    let outcome = await run();
    if (outcome.candidateCount === 0) {
      await deps.pause(LOCATE_EMPTY_PAGE_WAIT_MS);
      outcome = await run();
    }
    return { outcome, offset: from };
  };

  const lines: string[] = [];
  const reports: StepReport[] = steps.map((step) => ({ find: step.find, kind: step.kind, outcome: "not-run" }));
  let current = await locate(0);
  const firstOutcome = current.outcome;
  for (const [index, step] of steps.entries()) {
    let decision: LocateDecision | undefined = current.outcome.decisions[index - current.offset];
    let failure: string | undefined;
    // One fresh look when Sidekick says its refs went stale: it checks the ref
    // before it acts, so nothing happened, and the extension re-attaching to
    // the tab mid-sequence is what makes them stale (live, 2026-11-02).
    for (let attempt = 0; attempt < 2 && decision?.kind === "act"; attempt++) {
      try {
        await deps.executeActAction({
          request: toActRequest(step, decision.candidate.ref, targetId),
          baseUrl,
          profile,
          proxyRequest,
        });
        failure = undefined;
        break;
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
        if (attempt > 0 || !isSidekickStaleElementRefusal(failure)) {
          break;
        }
        current = await locate(index);
        decision = current.outcome.decisions[0];
      }
    }
    if (!decision || decision.kind !== "act") {
      const stopped: Exclude<LocateDecision, { kind: "act" }> = decision ?? { kind: "unsure", options: [] };
      lines.push(stoppedLine(step, stopped));
      if (current.outcome.candidateCount === 0) {
        lines.push("The page showed no elements to act on; it may still have been loading.");
      }
      if (current.outcome.reason) {
        lines.push(`The locator could not answer: ${current.outcome.reason}.`);
      }
      reports[index].outcome = stopped.kind;
      break;
    }
    if (failure !== undefined) {
      lines.push(`${step.kind} on ${describeTarget(decision.candidate)} for "${step.find}" failed: ${failure}`);
      reports[index] = { ...reports[index], outcome: "failed", ref: decision.candidate.ref };
      break;
    }
    lines.push(actedLine(step, decision, current.outcome.model));
    reports[index] = {
      ...reports[index],
      outcome: "acted",
      ref: decision.candidate.ref,
      ...(decision.p !== undefined ? { p: decision.p } : {}),
    };
    if (step.kind === "click" && index < steps.length - 1) {
      current = await locate(index + 1);
    }
  }
  const notRun = reports.filter((report) => report.outcome === "not-run").length;
  if (notRun > 0 && steps.length > 1) {
    lines.push(`${notRun} later step${notRun === 1 ? "" : "s"} did not run.`);
  }
  return {
    // Element names come from the page, so the report is marked as page content.
    content: [
      { type: "text", text: wrapExternalContent(lines.join("\n"), { source: "browser", includeWarning: false }) },
    ],
    details: {
      ok: reports.every((report) => report.outcome === "acted"),
      targetId,
      route: firstOutcome.route,
      ...(firstOutcome.model ? { model: firstOutcome.model } : {}),
      steps: reports,
    },
  };
}
