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
import { chatBudgetForLevel, judgementPin, type HelperChoice } from "../../agents/routing/helper-model.js";
import { createHelperModelChooser, type HelperModelContext } from "../../agents/routing/helper-model.runtime.js";
import { BROWSER_LOCATE_ROUTING_SCOPE } from "../../agents/routing/needs.js";
import { curatedTokenizerFamily } from "../../catalog/curated-models.js";
import { judge } from "../../judge/service.js";
import { getTaggedLogger } from "../../logging/tagged-log.js";
import { structuralValues } from "../goal/view.js";
import { buildLocateCandidates, fitsKind, type LocateCandidate } from "./candidates.js";
import { decideStep, type LocateClearWinner, type LocateDecision } from "./decide.js";
import { pageTextForCheck } from "./expect.js";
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
  const pin = judgementPin(choice);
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
          ...pin,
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
 * The most of a page's text a lone option is judged by: the text of a small page, where an element often sits
 * with nothing around it. A larger page's options carry their own surroundings, as the benchmark ran them.
 */
export const LOCATE_LONE_PAGE_MAX_CHARS = 4000;

/**
 * The page a judgement request describes: with the page's text when every step it asks has a single option and
 * the page is small. Jev weighs options against each other and against none, and a lone option has nothing else
 * to be weighed by: a bare lone button named as the agent asked got 0.30 against none (live, mai, 2026-11-15)
 * and 0.31 to 0.37 on Jev 1.13 and 1.14 when probed, and 1.0 with the page's text, which still said none at 0.98
 * to 1.0 for an element the page did not have or a button the phrase qualified away. Several options are left as
 * they are: with the page's text Jev chose the first of two identical buttons at 0.7 rather than decline.
 */
export function judgedPage(
  page: LocatePage,
  optionsPerStep: ReadonlyArray<readonly LocateCandidate[]>,
  pageText: (() => string) | undefined,
): LocatePage {
  const lone = optionsPerStep.length > 0 && optionsPerStep.every((options) => options.length === 1);
  if (!lone || !pageText || page.content) {
    return page;
  }
  const text = pageText();
  return text.length <= LOCATE_LONE_PAGE_MAX_CHARS ? { ...page, content: text } : page;
}

/**
 * Who is locating: the name the model chooser and the chat route give the job, the log line's `evt`, which
 * elements can take which action, and, for a caller that wants it, a stricter bar than the route's own
 * threshold (`decide.ts`). The browser's is the default; Sidekick's desktop steps bring their own
 * (`agents/tools/nodes-steps.locate.ts`), under the same routing scope.
 */
export type LocateJob = {
  label: string;
  evt: string;
  fits: (candidate: LocateCandidate, kind: LocateStep["kind"]) => boolean;
  clear?: LocateClearWinner;
};

const BROWSER_LOCATE_JOB: LocateJob = { label: "browser locate", evt: "browser-locate", fits: fitsKind };

/**
 * Where each step's element is: the exact label when one matches, otherwise
 * the helper model's answer. With no turn context (a tool built outside an
 * agent run) only the exact match runs, and an unmatched step names the
 * closest elements by their words.
 */
export async function locateSteps(ctx: LocateContext | null, params: LocateParams): Promise<LocateOutcome> {
  const started = (ctx?.now ?? Date.now)();
  const candidates = buildLocateCandidates(params.snapshot);
  // What fields hold stays out, as the goal loop's page text leaves it out (`structuralValues`).
  const pageText = () => pageTextForCheck(structuralValues(params.snapshot));
  return await locateAmong(
    ctx,
    { steps: params.steps, candidates, page: params.page, pageText },
    BROWSER_LOCATE_JOB,
    started,
  );
}

/** `locateSteps` for elements the caller has already read, from a page or from anywhere else. */
export async function locateAmong(
  ctx: LocateContext | null,
  params: {
    steps: readonly LocateStep[];
    candidates: readonly LocateCandidate[];
    page: LocatePage;
    /** The page's text, read only when a lone option needs it to be judged (`judgedPage`). */
    pageText?: () => string;
  },
  job: LocateJob,
  started: number = (ctx?.now ?? Date.now)(),
): Promise<LocateOutcome> {
  const now = ctx?.now ?? Date.now;
  const { steps, page, candidates } = params;
  const fitting = steps.map((step) => candidates.filter((candidate) => job.fits(candidate, step.kind)));
  const exact = steps.map((step, index) => exactMatch(fitting[index], step.find));
  const open = steps.flatMap((_, index) => (exact[index] ? [] : [index]));

  let route: LocateOutcome["route"] = "exact";
  let model: string | undefined;
  let reason: string | undefined;
  let calls = 0;
  let step: string | undefined;
  const answers: Array<LocateAnswer | null> = steps.map(() => null);
  let note: string | undefined;
  /**
   * One call to a chat model for every open step; sets the answers, the model, the call count or the reason, and
   * hands back the reason, which a caller reading `reason` after the await could not see the type of.
   */
  const viaChat = async (choice: HelperChoice): Promise<string | undefined> => {
    if (!ctx) {
      return undefined;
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
      logLabel: job.label,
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
    return reason;
  };
  if (open.length > 0) {
    const chooser = ctx
      ? createHelperModelChooser(ctx, {
          scope: BROWSER_LOCATE_ROUTING_SCOPE,
          label: job.label,
          judgement: !ctx.jailed,
        })
      : null;
    const choice = chooser?.choose() ?? null;
    const openSteps = open.map((index) => steps[index]);
    route = choice?.kind ?? "none";
    step = choice?.step;
    if (!choice) {
      reason = chooser?.noModelReason() ?? `no model is available for ${job.label}`;
    } else if (choice.kind === "judgement" && ctx) {
      model = `${choice.provider}/${choice.model}`;
      try {
        const options = open.map((index) => shortlist(fitting[index], steps[index].find));
        const judged = await askJudgement(ctx, choice, openSteps, options, judgedPage(page, options, params.pageText));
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
            label: job.label,
            judgement: false,
          }).choose();
          if (fallback && fallback.kind === "chat") {
            reason = undefined;
            model = undefined;
            route = "chat";
            step = fallback.step;
            const chatFailure = await viaChat(fallback);
            if (chatFailure) {
              reason = `${judgementFailure}; then the chat route failed: ${chatFailure}`;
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
    return decideStep(answers[index], fitting[index], entry, route === "judgement" ? "judgement" : "chat", job.clear);
  });
  // Counts and timings only: never the phrases or anything from the page.
  log.info({
    evt: job.evt,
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
