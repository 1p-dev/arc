/**
 * The I/O half of browser locate (private-repo/1p/plans/browser-locate/): the model chosen
 * under the browser-locate routing scope, the judgement or chat call, and the
 * one log line. The snapshot comes in as text and never leaves this side call,
 * so the agent's conversation gets one line per step instead of the page.
 *
 * A `*.runtime.ts` boundary, loaded with a dynamic import only when an act
 * carries `find` or `steps` (runtime/AGENTS.md, lazy loading).
 */

import { answerWithin, reasonOf, runHelperChatChain } from "../../agents/routing/helper-chat.runtime.js";
import { chatBudgetForLevel, type HelperChoice } from "../../agents/routing/helper-model.js";
import { createHelperModelChooser, type HelperModelContext } from "../../agents/routing/helper-model.runtime.js";
import { BROWSER_LOCATE_ROUTING_SCOPE } from "../../agents/routing/needs.js";
import { curatedTokenizerFamily } from "../../catalog/curated-models.js";
import { judge } from "../../judge/service.js";
import { getTaggedLogger } from "../../logging/tagged-log.js";
import { buildLocateCandidates, fitsKind, type LocateCandidate } from "./candidates.js";
import { decideStep, type LocateDecision } from "./decide.js";
import {
  buildLocateChatPrompt,
  type LocateAnswer,
  type LocatePage,
  type LocateStep,
  parseLocateChatAnswer,
} from "./questions.js";
import { judgeLocate } from "./rounds.js";
import { exactMatch, shortlist } from "./shortlist.js";

export type LocateContext = HelperModelContext & {
  /** A sandboxed agent: its page text never goes to a judgement vendor. */
  jailed?: boolean;
};

/** Each judgement call's deadline. Jev answered in 0.2 s at p50 and 0.4 s at p95 in the benchmark. */
export const LOCATE_JUDGEMENT_DEADLINE_MS = 5000;
/** The chat route's whole deadline. Haiku answered in 2.2 s at p50 and 4.6 s at p95. */
export const LOCATE_CHAT_DEADLINE_MS = 10_000;
const LOCATE_CHAT_NEXT_ENTRY_RESERVE_MS = 3000;
/** A JSON answer for up to eight steps, with room for a model that reasons first. */
const LOCATE_CHAT_MAX_TOKENS = 2000;

export type LocateOutcome = {
  decisions: LocateDecision[];
  /** How the steps that needed a model were answered. */
  route: "exact" | "judgement" | "chat" | "none";
  /** The model that answered, `provider/model`. */
  model?: string;
  /** Why no model answered when one was needed. */
  reason?: string;
  /** What the agent should know about how the answer came: the decision model failed and a chat model chose instead. */
  note?: string;
  candidateCount: number;
  calls: number;
};

const log = getTaggedLogger("browser");

async function askJudgement(
  ctx: LocateContext,
  choice: HelperChoice,
  steps: readonly LocateStep[],
  options: readonly LocateCandidate[][],
  page: LocatePage,
): Promise<{ answers: Array<LocateAnswer | null>; calls: number }> {
  const model = `${choice.provider}/${choice.model}`;
  const judged = await judgeLocate({
    steps,
    optionsPerStep: options,
    page,
    tokenizerFamily: curatedTokenizerFamily(choice.provider, choice.model),
    ask: (request) =>
      answerWithin(
        judge({
          state: request.state,
          questions: request.questions,
          model,
          cfg: ctx.config,
          agentDir: ctx.agentDir,
          deadlineMs: LOCATE_JUDGEMENT_DEADLINE_MS,
        }),
        LOCATE_JUDGEMENT_DEADLINE_MS + 500,
        "the locator",
      ),
  });
  return { answers: judged.answers, calls: judged.calls };
}

export type LocateParams = { steps: readonly LocateStep[]; snapshot: string; page: LocatePage };

/**
 * Where each step's element is: the exact label when one matches, otherwise
 * the helper model's answer. With no turn context (a tool built outside an
 * agent run) only the exact match runs, and an unmatched step names the
 * closest elements by their words.
 */
export async function locateSteps(ctx: LocateContext | null, params: LocateParams): Promise<LocateOutcome> {
  const now = ctx?.now ?? Date.now;
  const started = now();
  const { steps, page } = params;
  const candidates = buildLocateCandidates(params.snapshot);
  const fitting = steps.map((step) => candidates.filter((candidate) => fitsKind(candidate, step.kind)));
  const exact = steps.map((step, index) => exactMatch(fitting[index], step.find));
  const open = steps.flatMap((_, index) => (exact[index] ? [] : [index]));

  let route: LocateOutcome["route"] = "exact";
  let model: string | undefined;
  let reason: string | undefined;
  let calls = 0;
  let step: string | undefined;
  const answers: Array<LocateAnswer | null> = steps.map(() => null);
  let note: string | undefined;
  /** One call to a chat model for every open step; sets the answers, the model, the call count or the reason. */
  const viaChat = async (choice: HelperChoice): Promise<void> => {
    if (!ctx) {
      return;
    }
    const openSteps = open.map((index) => steps[index]);
    // One list for every step: the step's own kinds when there is one step.
    const offered = shortlist(
      open.length === 1 ? fitting[open[0]] : candidates,
      openSteps.map((entry) => entry.find).join(" "),
    );
    const offeredRefs = new Set(offered.map((candidate) => candidate.ref));
    const run = await runHelperChatChain(ctx, choice, {
      message: buildLocateChatPrompt(openSteps, offered, page),
      read: (text) => parseLocateChatAnswer(text, openSteps.length, offeredRefs),
      deadlineMs: LOCATE_CHAT_DEADLINE_MS,
      nextEntryReserveMs: LOCATE_CHAT_NEXT_ENTRY_RESERVE_MS,
      maxTokens: (level) => chatBudgetForLevel(LOCATE_CHAT_MAX_TOKENS, level),
      noun: "the locator",
      logLabel: "browser locate",
    });
    calls += 1 + (run.attempts?.length ?? 0);
    if (run.ok) {
      model = `${run.provider}/${run.model}`;
      open.forEach((index, position) => {
        answers[index] = run.value[position] ?? null;
      });
    } else {
      reason = run.reason;
    }
  };
  if (open.length > 0) {
    const chooser = ctx
      ? createHelperModelChooser(ctx, {
          scope: BROWSER_LOCATE_ROUTING_SCOPE,
          label: "browser locate",
          judgement: !ctx.jailed,
        })
      : null;
    const choice = chooser?.choose() ?? null;
    const openSteps = open.map((index) => steps[index]);
    route = choice?.kind ?? "none";
    step = choice?.step;
    if (!choice) {
      reason = chooser?.noModelReason() ?? "no model is available for browser locate";
    } else if (choice.kind === "judgement" && ctx) {
      model = `${choice.provider}/${choice.model}`;
      try {
        const options = open.map((index) => shortlist(fitting[index], steps[index].find));
        const judged = await askJudgement(ctx, choice, openSteps, options, page);
        calls = judged.calls;
        open.forEach((index, position) => {
          answers[index] = judged.answers[position] ?? null;
        });
      } catch (error) {
        reason = reasonOf(error, "the locator failed");
      }
      // The decision model failed or timed out: the plan's next route is the chat route, and where there is
      // none the steps answer unsure. Never a failed act (a live TodoMVC run, 2026-11-14, lost a whole call to
      // one TypeSafe timeout).
      if (reason && !ctx.jailed) {
        const judgementFailure = reason;
        try {
          const fallback = createHelperModelChooser(ctx, {
            scope: BROWSER_LOCATE_ROUTING_SCOPE,
            label: "browser locate",
            judgement: false,
          }).choose();
          if (fallback && fallback.kind === "chat") {
            reason = undefined;
            model = undefined;
            route = "chat";
            step = fallback.step;
            await viaChat(fallback);
            if (reason) {
              reason = `${judgementFailure}; then the chat route failed: ${reason}`;
            } else {
              note = `The decision model did not answer (${judgementFailure}), so a chat model chose instead.`;
            }
          }
        } catch (error) {
          // The fallback itself failed: the steps answer unsure, with both reasons.
          reason = `${judgementFailure}; then the chat route failed: ${reasonOf(error, "it could not be asked")}`;
        }
      }
    } else if (ctx) {
      await viaChat(choice);
    }
  }

  const decisions = steps.map((entry, index): LocateDecision => {
    const hit = exact[index];
    if (hit) {
      return { kind: "act", candidate: hit, via: "exact" };
    }
    return decideStep(answers[index], fitting[index], entry, route === "judgement" ? "judgement" : "chat");
  });
  // Counts and timings only: never the phrases or anything from the page.
  log.info({
    evt: "browser-locate",
    session: ctx?.sessionKey,
    steps: steps.length,
    exact: steps.length - open.length,
    route,
    choice: step,
    model,
    candidates: candidates.length,
    calls,
    acted: decisions.filter((decision) => decision.kind === "act").length,
    unsure: decisions.filter((decision) => decision.kind === "unsure").length,
    none: decisions.filter((decision) => decision.kind === "none").length,
    ms: now() - started,
    ...(reason ? { failed: true } : {}),
    ...(note ? { fellback: true } : {}),
  });
  return {
    decisions,
    route,
    ...(model ? { model } : {}),
    ...(reason ? { reason } : {}),
    ...(note ? { note } : {}),
    candidateCount: candidates.length,
    calls,
  };
}
