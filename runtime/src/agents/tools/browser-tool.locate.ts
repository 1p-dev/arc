/**
 * `act` with `find` or `steps` (private-repo/1p/plans/browser-locate/): the agent names what
 * to act on in its own words, a side call picks the element from a snapshot
 * the agent never sees, and the result says what was pressed, one line a step.
 *
 * A sequence runs in order and stops at the first step the locator is not
 * sure of, or that fails, and says which steps did not run. After a click that
 * is not the last step the remaining steps are located again against a fresh
 * snapshot, because a click can open or change the page; typing and choosing
 * cannot, so a login is one locate call.
 *
 * Any act may carry `expect` (layer 2): what the page should show once it has
 * worked. After the act the page is looked at again, without the agent, and
 * the result says yes, no or not sure in one line. A snapshot's `read` is
 * `browser-tool.read.ts`.
 */

import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import {
  type BrowserActRequest,
  browserCover,
  browserQuiet,
  browserSecretFields,
} from "../../browser/client-actions-core.js";
import { browserSnapshot } from "../../browser/client.js";
import { refSignatures } from "../../browser/goal/view.js";
import { maskKeyShapes } from "../../browser/key-shapes.js";
import type { LocateKind } from "../../browser/locate/candidates.js";
import {
  actedLine,
  describeTarget,
  type LocateDecision,
  notAgainLine,
  stoppedLine,
} from "../../browser/locate/decide.js";
import { EXPECT_MAX_CHARS, expectLine } from "../../browser/locate/expect.js";
import type { ExpectOutcome, ExpectParams } from "../../browser/locate/expect.runtime.js";
import type { LocateContext, LocateOutcome, LocateParams } from "../../browser/locate/locate.runtime.js";
import { pageStructureFingerprint, stillShows } from "../../browser/locate/page-change.js";
import { LOCATE_FIND_MAX_CHARS, type LocateStep } from "../../browser/locate/questions.js";
import { timingLine } from "../../browser/locate/timing.js";
import { isCoveredRefusal } from "../../browser/pw-tools-core.shared.js";
import { maskSecretValues, scrubTypedText, type SecretFieldProbe } from "../../browser/secret-fields.js";
import { wrapExternalContent } from "../../security/external-content.js";
import { executeActAction } from "./browser-tool.actions.js";
import type { Dismissal, DismissalPlace } from "./browser-tool.locate.cover.js";
import type { CutOffRetry } from "./browser-tool.locate.cutoff.js";
import { isCutOff, isPreActionReattachStaleError, isStaleElementError } from "./browser-tool.refusal.js";
import { ToolInputError } from "./common.js";
import { isSidekickStaleElementRefusal } from "./nodes-control.js";

/** Steps one call may run: a form or a login, not a script (the oversight question in STEP-COST.md step 3). */
export const LOCATE_MAX_STEPS = 8;
// The phrase's cap is the locator's own, which Sidekick's desktop steps hold to as well.
export { LOCATE_FIND_MAX_CHARS } from "../../browser/locate/questions.js";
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
  holdToProxy?: boolean;
}) => Promise<unknown>;

/**
 * One step as the agent wrote it: what to act on, in words (`find`) or by a
 * ref it already holds, and the action's own fields.
 */
type ActStep = Omit<LocateStep, "find"> & {
  find?: string;
  ref?: string;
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

/** The check, loaded only when an act says what it expects. */
async function runCheck(ctx: LocateContext | null, params: ExpectParams): Promise<ExpectOutcome> {
  const { checkExpectation } = await import("../../browser/locate/expect.runtime.js");
  return checkExpectation(ctx, params);
}

const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/**
 * Get past what covers a click (browser-tool.locate.cover.ts), loaded only when a click was refused as
 * covered. Its browser effects are this module's own, so a test's fakes for the snapshot, the act and the
 * pause reach it too; it is loaded when needed and not imported, because the goal loop's client imports this file.
 */
async function runDismissal(input: {
  ref: string;
  place: DismissalPlace;
  locate: LocateContext | null;
  secretProbe?: SecretFieldProbe;
  typed: ReadonlyMap<string, string>;
}): Promise<Dismissal> {
  const { dismissCover } = await import("./browser-tool.locate.cover.js");
  return dismissCover({
    ...input,
    effects: {
      browserSecretFields,
      browserQuiet,
      takeSnapshot,
      executeActAction: (call) => deps.executeActAction(call),
      browserCover: (base, opts) => deps.browserCover(base, opts),
      pause: (ms) => deps.pause(ms),
    },
  });
}

/** A step the browser cut off is run again once, and once more, before the agent is told. */
export const LOCATE_CUT_OFF_RETRIES = 2;

/** Pause before a second re-locate when the extension re-attached twice (e.g. right after navigate). */
export const LOCATE_REATTACH_SETTLE_MS = 200;

/** Run a step again after a cut-off (browser-tool.locate.cutoff.ts), loaded only when one happened. */
async function runCutOffRetry(
  input: Parameters<typeof import("./browser-tool.locate.cutoff.js").prepareCutOffRetry>[0],
): Promise<CutOffRetry> {
  const { prepareCutOffRetry } = await import("./browser-tool.locate.cutoff.js");
  return prepareCutOffRetry(input);
}

const deps = {
  browserSnapshot,
  browserCover,
  dismissCover: runDismissal,
  retryCutOff: runCutOffRetry,
  executeActAction,
  locateSteps: runLocator,
  checkExpectation: runCheck,
  pause,
  now: Date.now,
};

export const __testing = {
  setDepsForTest(overrides: Partial<typeof deps> | null): void {
    deps.browserSnapshot = overrides?.browserSnapshot ?? browserSnapshot;
    deps.browserCover = overrides?.browserCover ?? browserCover;
    deps.dismissCover = overrides?.dismissCover ?? runDismissal;
    deps.retryCutOff = overrides?.retryCutOff ?? runCutOffRetry;
    deps.executeActAction = overrides?.executeActAction ?? executeActAction;
    deps.locateSteps = overrides?.locateSteps ?? runLocator;
    deps.checkExpectation = overrides?.checkExpectation ?? runCheck;
    deps.pause = overrides?.pause ?? pause;
    deps.now = overrides?.now ?? Date.now;
  },
};

/**
 * How long to wait before looking again at a page that showed no elements. A
 * tab the Sidekick extension has just opened is not attached yet, and its
 * first snapshot came back empty (live, 2026-11-02).
 */
export const LOCATE_EMPTY_PAGE_WAIT_MS = 800;

/**
 * When to look at the page after an act, until it shows what was expected: a
 * click that navigates is not finished when the click returns. The first look
 * comes soon after the act, and a no or a not sure looks again.
 */
export const EXPECT_LOOK_WAITS_MS = [300, 1200, 2500] as const;

/** Whether an act request names its element in words rather than by ref. */
export function isLocateRequest(request: Record<string, unknown>): boolean {
  return typeof request.find === "string" || Array.isArray(request.steps);
}

/** The act's `expect`, checked once here; undefined when it has none. */
export function readExpectation(request: Record<string, unknown>): string | undefined {
  if (request.expect === undefined) {
    return undefined;
  }
  const expect = typeof request.expect === "string" ? request.expect.trim() : "";
  if (!expect) {
    throw new ToolInputError("act: expect says what the page should show once the act has worked");
  }
  if (expect.length > EXPECT_MAX_CHARS) {
    throw new ToolInputError(`act: expect is at most ${EXPECT_MAX_CHARS} characters`);
  }
  return expect;
}

export type SnapshotPlace = {
  baseUrl?: string;
  profile?: string;
  proxyRequest: BrowserProxyRequest | null;
  targetId?: string;
  /** Scopes the snapshot to one element (CSS selector), as a snapshot's own `selector` does. */
  selector?: string;
  /** Scopes the snapshot to one iframe (CSS selector), as a snapshot's own `frame` does. */
  frame?: string;
  /**
   * Asks which fields are secret, so their values are masked in the snapshot: a prefilled password never
   * reaches a side model, and never the agent in a candidate's label or a stop's snapshot.
   */
  secretProbe?: SecretFieldProbe;
};

/** An AI snapshot of the tab for a side call; it never reaches the agent. */
export async function takeSnapshot(
  place: SnapshotPlace,
): Promise<{ snapshot: string; url: string; targetId?: string }> {
  const { baseUrl, profile, proxyRequest, targetId, secretProbe, selector, frame } = place;
  const query = {
    format: "ai" as const,
    refs: "aria" as const,
    maxChars: LOCATE_SNAPSHOT_MAX_CHARS,
    ...(targetId ? { targetId } : {}),
    ...(selector ? { selector } : {}),
    ...(frame ? { frame } : {}),
  };
  const taken = proxyRequest
    ? ((await proxyRequest({ method: "GET", path: "/snapshot", profile, query })) as Awaited<
        ReturnType<typeof browserSnapshot>
      >)
    : await deps.browserSnapshot(baseUrl, { ...query, profile });
  if (taken.format !== "ai") {
    throw new Error("the browser returned no AI snapshot to read");
  }
  const tab = taken.targetId || targetId;
  const snapshot = secretProbe ? (await maskSecretValues(taken.snapshot, secretProbe, tab)).snapshot : taken.snapshot;
  const url = secretProbe && taken.url ? maskKeyShapes(taken.url) : taken.url;
  return { snapshot, url, targetId: tab };
}

type ExpectReport = { verdict: ExpectOutcome["verdict"]; p?: number; model?: string; looks: number };

/**
 * Look at the page until it shows what was expected, or the looks run out,
 * and say what the last look found in one line.
 */
async function checkAfterAct(
  expect: string,
  place: SnapshotPlace,
  ctx: LocateContext | null,
): Promise<{ line: string; report: ExpectReport }> {
  let outcome: ExpectOutcome | undefined;
  let url: string | undefined;
  let looks = 0;
  for (const wait of EXPECT_LOOK_WAITS_MS) {
    await deps.pause(wait);
    try {
      const page = await takeSnapshot(place);
      url = page.url;
      looks++;
      outcome = await deps.checkExpectation(ctx, { expect, snapshot: page.snapshot, page: { url: page.url } });
    } catch (error) {
      outcome = {
        verdict: "unchecked",
        route: "none",
        reason: error instanceof Error ? error.message : String(error),
        parts: 0,
        calls: 0,
      };
    }
    // Looking again changes nothing when no model answered or the page speaks
    // to its reader, and a chat model takes seconds a look, not Jev's 0.2 s.
    if (outcome.verdict === "yes" || outcome.verdict === "unchecked" || outcome.injected || outcome.route === "chat") {
      break;
    }
  }
  const last = outcome ?? { verdict: "unchecked" as const, route: "none" as const, parts: 0, calls: 0 };
  return {
    line: expectLine(expect, last, url),
    report: {
      verdict: last.verdict,
      ...(last.p !== undefined ? { p: last.p } : {}),
      ...(last.model ? { model: last.model } : {}),
      looks,
    },
  };
}

/** An act by ref that says what it expects: the act as before, then the check's line. */
export async function executeExpectedAct(params: {
  request: Record<string, unknown>;
  expect: string;
  baseUrl?: string;
  profile?: string;
  proxyRequest: BrowserProxyRequest | null;
  locate: LocateContext | null;
  secretProbe?: SecretFieldProbe;
}): Promise<AgentToolResult<unknown>> {
  const { expect, baseUrl, profile, proxyRequest } = params;
  const { expect: _expect, ...request } = params.request;
  const acted = await deps.executeActAction({
    request: request as BrowserActRequest,
    baseUrl,
    profile,
    proxyRequest,
  });
  const details = (acted.details ?? {}) as Record<string, unknown>;
  const targetId =
    (typeof details.targetId === "string" && details.targetId) ||
    (typeof request.targetId === "string" && request.targetId.trim()) ||
    undefined;
  const checked = await checkAfterAct(
    expect,
    { baseUrl, profile, proxyRequest, targetId, secretProbe: params.secretProbe },
    params.locate,
  );
  return {
    content: [
      ...acted.content,
      { type: "text", text: wrapExternalContent(checked.line, { source: "browser", includeWarning: false }) },
    ],
    details: { ...details, expect: checked.report },
  };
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
  const ref = typeof step.ref === "string" ? step.ref.trim() : "";
  if (find && ref) {
    throw new ToolInputError(`${where}: give find or ref, not both`);
  }
  if (!find && !ref) {
    throw new ToolInputError(`${where}: say what to act on: find, in your own words, or ref from a snapshot`);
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
  return {
    kind,
    ...(find ? { find } : { ref }),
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
  find?: string;
  ref?: string;
  kind: LocateKind;
  outcome: "acted" | "unsure" | "none" | "failed" | "not-run";
  p?: number;
  /** The control pressed to get past what covered this step's element, by its label. */
  dismissed?: string;
  /** The browser cut Player One off during this step, and it was read again and run again. */
  retriedAfterCutOff?: true;
};

const PAST_TENSE: Record<LocateKind, string> = { click: "clicked", type: "typed into", select: "selected in" };

/** Nodes known not to serve a batch, so the next call there goes straight to one act per step. */
const nodesWithoutBatch = new Set<string>();

/** Forget which nodes cannot batch (tests, and a node that has been updated). */
export function forgetNodesWithoutBatch(): void {
  nodesWithoutBatch.clear();
}

type LocateActParams = {
  request: Record<string, unknown>;
  baseUrl?: string;
  profile?: string;
  proxyRequest: BrowserProxyRequest | null;
  locate: LocateContext | null;
  /** The person's or the node host's browser this call goes to, for remembering that it cannot batch. */
  nodeId?: string;
  /** Whether an error is the browser answering that it serves no such route (`SIDEKICK_UNKNOWN_COMMAND`). */
  isUnknownCommand?: (error: unknown) => boolean;
  /** Masks the secret fields of every snapshot the call takes (browser-tool.secrets.ts). */
  secretProbe?: SecretFieldProbe;
};

/** Whether acting on this step can change the page under the steps after it. */
const changesPage = (step: ActStep): boolean =>
  step.kind === "click" || step.kind === "select" || (step.kind === "type" && step.submit === true);

const hasRef = (step: ActStep): step is ActStep & { ref: string } => typeof step.ref === "string";

/**
 * Steps that all name a ref go in ONE `/act` of kind batch, which stops at the
 * first failure (`stopOnError`), and its `results` map onto the steps. Toward a
 * person's browser the relay is held off for it, as `relay: false` does: an
 * extension that serves no batch answers `SIDEKICK_UNKNOWN_COMMAND`, and then
 * nothing ran and the steps go one act at a time, which is remembered for that
 * node. Returns null for "go one at a time".
 */
async function runRefBatch(
  params: LocateActParams,
  steps: readonly ActStep[],
  targetId: string | undefined,
): Promise<{ lines: string[]; reports: StepReport[]; ok: boolean; targetId?: string } | null> {
  const { baseUrl, profile, proxyRequest } = params;
  if (!steps.every(hasRef) || (params.nodeId && nodesWithoutBatch.has(params.nodeId))) {
    return null;
  }
  const request: BrowserActRequest = {
    kind: "batch",
    actions: steps.map((step) => toActRequest(step, step.ref ?? "", undefined)),
    stopOnError: true,
    ...(targetId ? { targetId } : {}),
  };
  let acted: AgentToolResult<unknown>;
  try {
    acted = await deps.executeActAction({
      request,
      baseUrl,
      profile,
      proxyRequest,
      ...(proxyRequest ? { holdToProxy: true } : {}),
    });
  } catch (error) {
    // Nothing ran when the browser serves no batch: one act per step instead, and remembered for that node.
    if (proxyRequest && params.isUnknownCommand?.(error)) {
      if (params.nodeId) {
        nodesWithoutBatch.add(params.nodeId);
      }
      return null;
    }
    // An existing-session browser answers that it does not serve a batch, before it ran anything.
    const reason = error instanceof Error ? error.message : String(error);
    if (/batch is not supported/i.test(reason)) {
      return null;
    }
    // Any other failure may have come after some steps ran: say so, and do not act again.
    const typedValues = steps.map((step) => step.text ?? "").filter(Boolean);
    const safeReason = scrubTypedText(reason, typedValues);
    const reports = steps.map((step): StepReport => ({ ref: step.ref, kind: step.kind, outcome: "not-run" }));
    return {
      lines: [`The batch did not finish: ${safeReason}. Some steps may have run; take a snapshot to look.`],
      reports,
      ok: false,
    };
  }
  const results = (acted.details as { results?: unknown } | undefined)?.results;
  const reports: StepReport[] = steps.map((step) => ({ ref: step.ref, kind: step.kind, outcome: "not-run" }));
  const lines: string[] = [];
  if (!Array.isArray(results)) {
    // Something ran, and the browser did not say what: say so rather than act again.
    lines.push("The browser did not say which steps ran. Take a snapshot to look.");
    return { lines, reports, ok: false };
  }
  for (const [index, step] of steps.entries()) {
    const result = results[index] as { ok?: boolean; error?: string } | undefined;
    if (!result) {
      break;
    }
    if (result.ok === true) {
      lines.push(`${PAST_TENSE[step.kind]} ${step.ref} (by ref)`);
      reports[index].outcome = "acted";
      continue;
    }
    const stepErr = step.text
      ? scrubTypedText(result.error ?? "no reason given", [step.text])
      : (result.error ?? "no reason given");
    lines.push(`${step.kind} on ${step.ref} failed: ${stepErr}`);
    reports[index].outcome = "failed";
    break;
  }
  const batchTarget = (acted.details as { targetId?: unknown } | undefined)?.targetId;
  return {
    lines,
    reports,
    ok: reports.every((report) => report.outcome === "acted"),
    ...(typeof batchTarget === "string" && batchTarget ? { targetId: batchTarget } : {}),
  };
}

/** Locate the steps and act on them in order; the agent reads one line a step. */
export async function executeLocateAct(params: LocateActParams): Promise<AgentToolResult<unknown>> {
  const { request, baseUrl, profile, proxyRequest } = params;
  const started = deps.now();
  const steps = readLocateSteps(request);
  const expect = readExpectation(request);
  let targetId = typeof request.targetId === "string" && request.targetId.trim() ? request.targetId.trim() : undefined;

  const lines: string[] = [];
  /** How long each call to the locator took, in the order they were made. */
  const locateMs: number[] = [];
  let reports: StepReport[] = steps.map((step) => ({
    ...(step.find ? { find: step.find } : { ref: step.ref }),
    kind: step.kind,
    outcome: "not-run" as const,
  }));
  let route: LocateOutcome["route"] | "ref" = "ref";
  let model: string | undefined;

  const batched = await runRefBatch(params, steps, targetId);
  if (batched) {
    lines.push(...batched.lines);
    reports = batched.reports;
    targetId = batched.targetId ?? targetId;
  } else {
    const look = async (): Promise<{ snapshot: string; url: string }> => {
      const taken = await takeSnapshot({ baseUrl, profile, proxyRequest, targetId, secretProbe: params.secretProbe });
      targetId = taken.targetId;
      return { snapshot: taken.snapshot, url: taken.url };
    };
    /** The snapshot the steps were last located against: a step that changes its structure makes the rest stale. */
    let locatedPage: { snapshot: string; url: string } | null = null;
    const changedSinceLocated = (page: { snapshot: string; url: string }): boolean =>
      !locatedPage ||
      pageStructureFingerprint(page.url, page.snapshot) !==
        pageStructureFingerprint(locatedPage.url, locatedPage.snapshot);
    /** The snapshot the steps were last located against, or none. */
    const locatedSnapshot = (): string => locatedPage?.snapshot ?? "";
    const locatedNow = (): { snapshot: string; url: string } | null => locatedPage;
    /** Something was acted on since the page was last looked at. */
    let actedSinceLook = false;
    /** What this call typed, by ref with the line each ref was: a secret field the call did not fill stops a dismissal. */
    const typed = new Map<string, string>();
    /**
     * Locate the steps that name their element in words, from `from` on; a step with a ref needs no locating.
     * `fresh` is a snapshot already taken, so a look made to see whether the page changed is not made twice.
     */
    const locate = async (
      from: number,
      fresh?: { snapshot: string; url: string },
    ): Promise<{ outcome: LocateOutcome | null; offset: number }> => {
      const findSteps = steps.slice(from).filter((step): step is ActStep & { find: string } => step.find !== undefined);
      if (findSteps.length === 0) {
        return { outcome: null, offset: from };
      }
      const run = async (known?: { snapshot: string; url: string }) => {
        const page = known ?? (await look());
        locatedPage = page;
        actedSinceLook = false;
        const began = deps.now();
        try {
          return await deps.locateSteps(params.locate, {
            steps: findSteps.map((step) => ({ kind: step.kind, find: step.find })),
            snapshot: page.snapshot,
            page: { url: page.url },
          });
        } finally {
          locateMs.push(deps.now() - began);
        }
      };
      let outcome = await run(fresh);
      let note = outcome.note;
      if (outcome.candidateCount === 0) {
        await deps.pause(LOCATE_EMPTY_PAGE_WAIT_MS);
        outcome = await run();
        note ??= outcome.note;
      }
      if (note && !lines.includes(note)) {
        lines.push(note);
      }
      return { outcome, offset: from };
    };
    /** Where a step's answer is among the decisions: the steps with a find before it, from the offset. */
    const positionOf = (index: number, offset: number): number =>
      steps.slice(offset, index).filter((step) => step.find !== undefined).length;

    let current = await locate(0);
    route = current.outcome?.route ?? "ref";
    model = current.outcome?.model;
    for (const [index, step] of steps.entries()) {
      let decision: LocateDecision | undefined;
      if (hasRef(step)) {
        // The agent already holds the ref: nothing to locate.
        decision = {
          kind: "act",
          via: "exact",
          candidate: { ref: step.ref, role: "element", label: "", near: "", section: "", after: "", order: index },
        };
      } else {
        decision = current.outcome?.decisions[positionOf(index, current.offset)];
      }
      // Typing alone is not looked at after, but it can open a list or enable a button: before giving up on a
      // step that was not found, look once, and locate it again if the page changed.
      if (decision?.kind !== "act" && !hasRef(step) && actedSinceLook) {
        try {
          const page = await look();
          actedSinceLook = false;
          if (changedSinceLocated(page)) {
            current = await locate(index, page);
            decision = current.outcome?.decisions[0];
          }
        } catch {
          // The step answers as it did.
        }
      }
      let failure: string | undefined;
      let dismissed: string | undefined;
      let retriedCutOff = false;
      /** What happened before the step's outcome, told first: the press that got past what covered its element. */
      const before: string[] = [];
      /** Why a dismissal or a second run did nothing, or what it did, said after the step's own line. */
      const notes: string[] = [];
      // Fresh look when Sidekick says its refs went stale: it checks the ref
      // before it acts, so nothing happened, and the extension re-attaching to
      // the tab mid-sequence (or right after a navigate) is what makes them
      // stale (live, 2026-11-02; baseline, 2026-12-20). Re-attach refusals get
      // up to two fresh looks (with a brief settle pause before the second);
      // other stale refusals get one.
      // And one dismissal when a click was covered (a password manager's prompt, a banner), then the click
      // once more: never a second dismissal for a step.
      let staleRetries = 0;
      let triedDismissal = false;
      let cutOffRuns = 0;
      /** The page this step was located against: a press is run again after a cut-off only if it is unchanged. */
      let locatedFor = locatedNow();
      while (decision?.kind === "act") {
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
          const rawFailure = error instanceof Error ? error.message : String(error);
          failure = step.text ? scrubTypedText(rawFailure, [step.text]) : rawFailure;
          // After a cut-off the page is not the one the step was located on, and a plain look would bypass the gates.
          const isReattachStale = isPreActionReattachStaleError(error);
          const isStale = isReattachStale || isStaleElementError(error) || isSidekickStaleElementRefusal(failure);
          const maxStaleRetries = isReattachStale ? 2 : 1;
          if (!hasRef(step) && staleRetries < maxStaleRetries && cutOffRuns === 0 && isStale) {
            staleRetries += 1;
            if (isReattachStale && staleRetries > 1) {
              await deps.pause(LOCATE_REATTACH_SETTLE_MS);
            }
            current = await locate(index);
            locatedFor = locatedNow();
            decision = current.outcome?.decisions[0];
            continue;
          }
          // The browser cut Player One off mid-request (a password manager's frame): the refs went stale, and a
          // step that named its element in words is found again in a fresh look and run once more (twice at
          // most), through the loop's secret and commit gates for a press. A step by ref is the agent's to renew.
          if (!hasRef(step) && cutOffRuns < LOCATE_CUT_OFF_RETRIES && isCutOff(error)) {
            cutOffRuns += 1;
            let pending: Awaited<ReturnType<typeof locate>> | undefined;
            const again = await deps.retryCutOff({
              step,
              before: locatedFor,
              look,
              relocate: async (page) => {
                // Held until the step is to run again: a failed re-find must not replace what failed.
                pending = await locate(index, page);
                const found = pending.outcome?.decisions[0];
                return found?.kind === "act" ? found.candidate : null;
              },
              locate: params.locate,
              secretProbe: params.secretProbe,
              typed,
            });
            notes.push(again.line);
            if (again.retry && pending) {
              current = pending;
              decision = pending.outcome?.decisions[0];
              retriedCutOff = true;
              continue;
            }
            break;
          }
          if (!hasRef(step) && cutOffRuns >= LOCATE_CUT_OFF_RETRIES && isCutOff(error)) {
            notes.push(
              `The browser cut Arc off again after ${cutOffRuns + 1} runs of this step, so it was not run again.`,
            );
            break;
          }
          if (step.kind !== "click" || triedDismissal || !isCoveredRefusal(failure)) {
            break;
          }
          triedDismissal = true;
          const got = await deps.dismissCover({
            ref: decision.candidate.ref,
            place: {
              baseUrl,
              profile,
              proxyRequest,
              targetId,
              nodeId: params.nodeId,
              isUnknownCommand: params.isUnknownCommand,
            },
            locate: params.locate,
            secretProbe: params.secretProbe,
            typed,
          });
          targetId = got.targetId ?? targetId;
          dismissed = got.pressed;
          if (!got.retry) {
            // Nothing was pressed, or the page could not be read after the press: said after the click's failure.
            notes.push(...got.lines);
            break;
          }
          before.push(...got.lines);
          // The dismissal did not change what the agent asked for: an element the page still shows after the
          // press is clicked again with no new judgement. Asking again put the same lone button at 0.30 and
          // stopped the click (live, mai, 2026-11-15). Only an element that has gone or changed is found again,
          // in the page as it is now; when nothing was pressed (the cover had gone by itself), the click is
          // simply made again.
          const shown = locatedNow();
          if (!hasRef(step) && got.page && !(shown && stillShows(shown, got.page, decision.candidate.ref))) {
            try {
              current = await locate(index, got.page);
            } catch (error) {
              // The press landed: said in the order it happened, after the click's failure, rather than lost.
              const why = error instanceof Error ? error.message : String(error);
              notes.push(
                ...before.splice(0),
                `The page could not be read after that (${why}), so it was not clicked again.`,
              );
              break;
            }
            decision = current.outcome?.decisions[0];
          }
          // The overlay is gone: a cut-off after this compares against the page as it is now.
          locatedFor = got.page ?? locatedFor;
        }
      }
      if (!decision || decision.kind !== "act") {
        const stopped: Exclude<LocateDecision, { kind: "act" }> = decision ?? { kind: "unsure", options: [] };
        const asked = { kind: step.kind, find: step.find ?? "" };
        // After a press that landed, the step is told as not made again, never as nothing done.
        lines.push(...before, dismissed ? notAgainLine(asked, stopped) : stoppedLine(asked, stopped));
        if (current.outcome?.candidateCount === 0) {
          lines.push("The page showed no elements to act on; it may still have been loading.");
        }
        if (current.outcome?.reason) {
          lines.push(`The locator could not answer: ${current.outcome.reason}.`);
        }
        lines.push(...notes);
        reports[index] = { ...reports[index], outcome: stopped.kind, ...(dismissed ? { dismissed } : {}) };
        break;
      }
      if (failure !== undefined) {
        lines.push(
          ...before,
          `${step.kind} on ${describeTarget(decision.candidate)} for "${step.find ?? step.ref}" failed: ${failure}`,
          ...notes,
        );
        reports[index] = {
          ...reports[index],
          outcome: "failed",
          ref: decision.candidate.ref,
          ...(dismissed ? { dismissed } : {}),
          ...(retriedCutOff ? { retriedAfterCutOff: true as const } : {}),
        };
        break;
      }
      lines.push(
        ...before,
        hasRef(step)
          ? `${PAST_TENSE[step.kind]} ${step.ref} (by ref)`
          : actedLine({ kind: step.kind, find: step.find ?? "" }, decision, current.outcome?.model),
        ...notes,
      );
      reports[index] = {
        ...reports[index],
        outcome: "acted",
        ref: decision.candidate.ref,
        ...(decision.p !== undefined ? { p: decision.p } : {}),
        ...(dismissed ? { dismissed } : {}),
        ...(retriedCutOff ? { retriedAfterCutOff: true as const } : {}),
      };
      if (step.kind === "type") {
        typed.set(decision.candidate.ref, refSignatures(locatedSnapshot()).get(decision.candidate.ref) ?? "");
      }
      // A step that can change the page (a click, a choice, a submit) makes the rest stale: look once, and
      // locate them again only if what the page is made of changed. Typing alone does not change it.
      actedSinceLook = true;
      if (changesPage(step) && steps.slice(index + 1).some((next) => next.find)) {
        try {
          const page = await look();
          actedSinceLook = false;
          if (changedSinceLocated(page)) {
            current = await locate(index + 1, page);
          }
        } catch (error) {
          // The step landed: say so, and that the rest did not run, rather than lose the whole report.
          const why = error instanceof Error ? error.message : String(error);
          lines.push(`The page could not be read after step ${index + 1}: ${why}. Later steps did not run.`);
          break;
        }
      }
    }
  }
  const notRun = reports.filter((report) => report.outcome === "not-run").length;
  if (notRun > 0 && steps.length > 1) {
    lines.push(`${notRun} later step${notRun === 1 ? "" : "s"} did not run.`);
  }
  const ok = reports.every((report) => report.outcome === "acted");
  let expected: ExpectReport | undefined;
  if (expect && ok) {
    const checked = await checkAfterAct(
      expect,
      { baseUrl, profile, proxyRequest, targetId, secretProbe: params.secretProbe },
      params.locate,
    );
    lines.push(checked.line);
    expected = checked.report;
  } else if (expect) {
    lines.push(`Did not check "${expect}", because not every step ran.`);
  }
  const ms = deps.now() - started;
  lines.push(timingLine({ totalMs: ms, what: "locator", modelMs: locateMs }));
  return {
    // Element names come from the page, so the report is marked as page content.
    content: [
      { type: "text", text: wrapExternalContent(lines.join("\n"), { source: "browser", includeWarning: false }) },
    ],
    details: {
      ok,
      targetId,
      route,
      ...(model ? { model } : {}),
      ...(batched ? { batch: true } : {}),
      ms,
      locateMs,
      steps: reports,
      ...(expected ? { expect: expected } : {}),
    },
  };
}
