/**
 * `act` with a `goal` (private-repo/1p/plans/browser-locate/sections/05-goal.md):
 * the agent gives a short task, what done looks like, and the values it may
 * type; a decision model drives the page round after round, with no chat model
 * in the loop, and the agent reads one result at the end.
 *
 * The rules are Frank's (2026-11-13): at most 16 actions a call, one site unless
 * the call names more, never a committing press, every step reported, the
 * current snapshot in the result. With no decision model connected it refuses
 * and points to `steps`. The loop itself is `browser/goal/loop.ts`.
 */

import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { GoalOutcome, GoalRequest } from "../../browser/goal/loop.js";
import { runGoalLoop } from "../../browser/goal/loop.js";
import { GOAL_STOPS_WITHOUT_SNAPSHOT, goalReportLines } from "../../browser/goal/report.js";
import { hostOf } from "../../browser/goal/view.js";
import { EXPECT_MAX_CHARS } from "../../browser/locate/expect.js";
import type { LocateContext } from "../../browser/locate/locate.runtime.js";
import type { SecretFieldProbe } from "../../browser/secret-fields.js";
import { wrapExternalContent } from "../../security/external-content.js";
import { executeSnapshotAction } from "./browser-tool.actions.js";
import { createGoalBrowser, goalBrowserDeps } from "./browser-tool.goal.browser.js";
import type { SnapshotPlace } from "./browser-tool.locate.js";
import { ToolInputError } from "./common.js";

export const GOAL_MAX_CHARS = 500;
export const GOAL_MAX_INPUTS = 12;
export const GOAL_MAX_SITES = 5;
const INPUT_KEY = /^[A-Za-z0-9_-]{1,40}$/;
const INPUT_TEXT_MAX_CHARS = 500;
const INPUT_DESCRIBE_MAX_CHARS = 200;

/** Whether an act request is a goal. */
export function isGoalRequest(request: Record<string, unknown>): boolean {
  return typeof request.goal === "string";
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A site as a host: `https://www.shop.example/path` and `shop.example` both name one. */
function siteHost(raw: string): string {
  const text = raw.trim().toLowerCase();
  return hostOf(/^https?:\/\//.test(text) ? text : `https://${text}`);
}

/** The goal request, checked once here. */
export function readGoalRequest(request: Record<string, unknown>): GoalRequest {
  for (const other of ["find", "steps", "ref", "expect"]) {
    if (request[other] !== undefined) {
      throw new ToolInputError(`act: give goal on its own, not with ${other}`);
    }
  }
  const goal = typeof request.goal === "string" ? request.goal.trim() : "";
  if (!goal || goal.length > GOAL_MAX_CHARS) {
    throw new ToolInputError(`act: goal is the task in one or two sentences, at most ${GOAL_MAX_CHARS} characters`);
  }
  const doneWhen = typeof request.doneWhen === "string" ? request.doneWhen.trim() : "";
  if (!doneWhen || doneWhen.length > EXPECT_MAX_CHARS) {
    throw new ToolInputError(
      `act: doneWhen says what the page shows when the goal is done, at most ${EXPECT_MAX_CHARS} characters`,
    );
  }
  const inputs: GoalRequest["inputs"] = {};
  if (request.inputs !== undefined) {
    if (!isRecord(request.inputs) || Object.keys(request.inputs).length > GOAL_MAX_INPUTS) {
      throw new ToolInputError(`act: inputs maps up to ${GOAL_MAX_INPUTS} keys to { text, describe? }`);
    }
    for (const [key, entry] of Object.entries(request.inputs)) {
      if (!INPUT_KEY.test(key) || !isRecord(entry) || typeof entry.text !== "string") {
        throw new ToolInputError(`act: inputs.${key} needs a short key of letters and digits and a text`);
      }
      if (entry.text.length > INPUT_TEXT_MAX_CHARS) {
        throw new ToolInputError(`act: inputs.${key}.text is at most ${INPUT_TEXT_MAX_CHARS} characters`);
      }
      const describe =
        typeof entry.describe === "string" ? entry.describe.trim().slice(0, INPUT_DESCRIBE_MAX_CHARS) : "";
      inputs[key] = { text: entry.text, ...(describe ? { describe } : {}) };
    }
  }
  const sites: string[] = [];
  if (request.sites !== undefined) {
    if (!Array.isArray(request.sites) || request.sites.length > GOAL_MAX_SITES) {
      throw new ToolInputError(`act: sites lists up to ${GOAL_MAX_SITES} more sites the goal may work on`);
    }
    for (const site of request.sites) {
      const host = typeof site === "string" ? siteHost(site) : "";
      if (!host) {
        throw new ToolInputError("act: sites takes site names such as shop.example");
      }
      sites.push(host);
    }
  }
  return { goal, doneWhen, inputs, sites };
}

type GoalJudgeModule = typeof import("../../browser/goal/goal.runtime.js");

/** The decision model's side, loaded only when an act carries a goal. */
async function loadGoalRuntime(): Promise<GoalJudgeModule> {
  return await import("../../browser/goal/goal.runtime.js");
}

const deps = {
  loadGoalRuntime,
  runGoalLoop,
  executeSnapshotAction,
  browser: goalBrowserDeps,
  now: Date.now,
};

export const __testing = {
  setDepsForTest(overrides: Partial<typeof deps> | null): void {
    deps.loadGoalRuntime = overrides?.loadGoalRuntime ?? loadGoalRuntime;
    deps.runGoalLoop = overrides?.runGoalLoop ?? runGoalLoop;
    deps.executeSnapshotAction = overrides?.executeSnapshotAction ?? executeSnapshotAction;
    deps.browser = overrides?.browser ?? goalBrowserDeps;
    deps.now = overrides?.now ?? Date.now;
  },
};

type Place = Omit<SnapshotPlace, "targetId">;
type GoalPlace = Place & {
  maskedByExtension?: () => boolean | Promise<boolean>;
  nodeId?: string;
  isUnknownCommand?: (error: unknown) => boolean;
};

function refusal(text: string): AgentToolResult<unknown> {
  return {
    content: [{ type: "text", text }],
    details: { ok: false, refused: true },
  };
}

/** The page's current snapshot, as the `snapshot` action returns it, or why there is none. */
async function currentSnapshot(
  outcome: GoalOutcome,
  place: Place,
  targetId: string | undefined,
  secretProbe: SecretFieldProbe,
): Promise<{ content: AgentToolResult<unknown>["content"]; taken: boolean }> {
  if (GOAL_STOPS_WITHOUT_SNAPSHOT.has(outcome.stop)) {
    return { content: [], taken: false };
  }
  try {
    const snapshot = await deps.executeSnapshotAction({
      input: { snapshotFormat: "ai", refs: "aria", ...(targetId ? { targetId } : {}) },
      ...place,
      // The page's secret fields are masked in the snapshot handed back, the loop's own typing included.
      secretProbe,
    });
    return { content: snapshot.content, taken: true };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      content: [
        {
          type: "text",
          text: wrapExternalContent(`No snapshot could be taken: ${reason}`, {
            source: "browser",
            includeWarning: false,
          }),
        },
      ],
      taken: false,
    };
  }
}

export async function executeGoalAct(
  params: GoalPlace & {
    request: Record<string, unknown>;
    locate: LocateContext | null;
  },
): Promise<AgentToolResult<unknown>> {
  const goal = readGoalRequest(params.request);
  const runtime = await deps.loadGoalRuntime();
  const judge = runtime.openGoalJudge(params.locate);
  if ("refused" in judge) {
    return refusal(judge.refused);
  }
  const targetId =
    typeof params.request.targetId === "string" && params.request.targetId.trim()
      ? params.request.targetId.trim()
      : undefined;
  const place: Place = {
    baseUrl: params.baseUrl,
    profile: params.profile,
    proxyRequest: params.proxyRequest,
  };
  const browser = createGoalBrowser(
    {
      ...place,
      targetId,
      maskedByExtension: params.maskedByExtension,
      nodeId: params.nodeId,
      isUnknownCommand: params.isUnknownCommand,
    },
    deps.browser,
  );
  const outcome = await deps.runGoalLoop(goal, {
    look: browser.look,
    fill: browser.fill,
    click: browser.click,
    probe: browser.probe,
    settle: browser.settle,
    settleFill: browser.settleFill,
    cover: browser.cover,
    ask: judge.ask,
    fits: judge.fits,
    now: deps.now,
  });
  runtime.logGoal(params.locate, outcome, judge.model);
  const snapshot = await currentSnapshot(outcome, place, browser.targetId(), browser.probe);
  return {
    // Step lines carry element names from the page, so the report is marked as page content.
    content: [
      {
        type: "text",
        text: wrapExternalContent(goalReportLines(outcome).join("\n"), { source: "browser", includeWarning: false }),
      },
      ...snapshot.content,
    ],
    details: {
      ok: outcome.stop === "done",
      // The decision model's reading, not a check: the agent verifies it from the snapshot.
      ...(outcome.stop === "done" ? { unverified: true } : {}),
      stop: outcome.stop,
      targetId: browser.targetId(),
      model: judge.model,
      steps: outcome.steps,
      rounds: outcome.rounds,
      calls: outcome.calls,
      actions: outcome.actions,
      pageChanges: outcome.pageChanges,
      ms: outcome.ms,
      askMs: outcome.askMs,
      snapshot: snapshot.taken,
    },
  };
}
