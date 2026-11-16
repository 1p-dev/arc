/**
 * The I/O half of `expect` (private-repo/1p/plans/browser-locate/, layer 2): the model
 * chosen under the browser-locate routing scope, as for locate, the judgement
 * or chat call, and the one log line. The page text never leaves this side
 * call.
 *
 * A `*.runtime.ts` boundary, loaded with a dynamic import only when an act
 * carries `expect` (runtime/AGENTS.md, lazy loading).
 */

import { answerWithin, reasonOf, runHelperChatChain } from "../../agents/routing/helper-chat.runtime.js";
import { chatBudgetForLevel, judgementPin } from "../../agents/routing/helper-model.js";
import { createHelperModelChooser } from "../../agents/routing/helper-model.runtime.js";
import { BROWSER_LOCATE_ROUTING_SCOPE } from "../../agents/routing/needs.js";
import { curatedTokenizerFamily } from "../../catalog/curated-models.js";
import { judge } from "../../judge/service.js";
import { getTaggedLogger } from "../../logging/tagged-log.js";
import {
  buildExpectChatPrompt,
  EXPECT_CHAT_MAX_CHARS,
  type ExpectVerdict,
  judgeExpectation,
  pageTextForCheck,
  parseExpectChatAnswer,
  partAnswerFromJudgement,
  planExpectRequests,
} from "./expect.js";
import type { LocateContext } from "./locate.runtime.js";
import type { LocatePage } from "./questions.js";

/** Each judgement call's deadline, as for locate. */
export const EXPECT_JUDGEMENT_DEADLINE_MS = 5000;
/** The chat route's whole deadline: it reads up to 30k tokens of page. */
export const EXPECT_CHAT_DEADLINE_MS = 12_000;
const EXPECT_CHAT_NEXT_ENTRY_RESERVE_MS = 3000;
/** One small JSON answer, with room for a model that reasons first. */
const EXPECT_CHAT_MAX_TOKENS = 1000;

export type ExpectOutcome = {
  verdict: ExpectVerdict | "unchecked";
  /** The probability of yes. */
  p?: number;
  route: "judgement" | "chat" | "none";
  /** The model that answered, `provider/model`. */
  model?: string;
  /** Why no verdict came back. */
  reason?: string;
  injected?: boolean;
  parts: number;
  /** Only part of the page was read. */
  partial?: boolean;
  calls: number;
};

export type ExpectParams = { expect: string; snapshot: string; page: LocatePage };

const log = getTaggedLogger("browser");

/** Whether the page shows what the agent expected, asked of the browser-locate helper model. */
export async function checkExpectation(ctx: LocateContext | null, params: ExpectParams): Promise<ExpectOutcome> {
  const now = ctx?.now ?? Date.now;
  const started = now();
  const text = pageTextForCheck(params.snapshot);
  const chooser = ctx
    ? createHelperModelChooser(ctx, {
        scope: BROWSER_LOCATE_ROUTING_SCOPE,
        label: "browser check",
        judgement: !ctx.jailed,
      })
    : null;
  const choice = chooser?.choose() ?? null;
  let outcome: ExpectOutcome;
  if (!ctx || !choice) {
    outcome = {
      verdict: "unchecked",
      route: "none",
      reason: chooser?.noModelReason() ?? "no model is available to check the page",
      parts: 0,
      calls: 0,
    };
  } else if (choice.kind === "judgement") {
    const pin = judgementPin(choice);
    const model = pin.model;
    const { requests, partial } = planExpectRequests(
      params.expect,
      text,
      params.page,
      curatedTokenizerFamily(choice.provider, choice.model),
    );
    const settled = await Promise.allSettled(
      requests.map((request) =>
        answerWithin(
          judge({
            state: request.state,
            questions: request.questions,
            ...pin,
            cfg: ctx.config,
            agentDir: ctx.agentDir,
            deadlineMs: EXPECT_JUDGEMENT_DEADLINE_MS,
          }),
          EXPECT_JUDGEMENT_DEADLINE_MS + 500,
          "the check",
        ),
      ),
    );
    const answers = settled.map((entry) =>
      entry.status === "fulfilled" ? partAnswerFromJudgement(entry.value) : null,
    );
    const judged = judgeExpectation(answers, "judgement", partial);
    const failed = settled.find((entry): entry is PromiseRejectedResult => entry.status === "rejected");
    outcome = judged
      ? { ...judged, route: "judgement", model, parts: requests.length, partial, calls: requests.length }
      : {
          verdict: "unchecked",
          route: "judgement",
          model,
          reason: failed ? reasonOf(failed.reason, "the check failed") : "the check gave no answer",
          parts: requests.length,
          partial,
          calls: requests.length,
        };
  } else {
    const run = await runHelperChatChain(ctx, choice, {
      message: buildExpectChatPrompt(params.expect, text, params.page),
      read: parseExpectChatAnswer,
      deadlineMs: EXPECT_CHAT_DEADLINE_MS,
      nextEntryReserveMs: EXPECT_CHAT_NEXT_ENTRY_RESERVE_MS,
      maxTokens: (level) => chatBudgetForLevel(EXPECT_CHAT_MAX_TOKENS, level),
      noun: "the check",
      logLabel: "browser check",
    });
    const partial = text.length > EXPECT_CHAT_MAX_CHARS;
    const calls = 1 + (run.attempts?.length ?? 0);
    const judged = run.ok ? judgeExpectation([run.value], "chat", partial) : null;
    outcome =
      run.ok && judged
        ? { ...judged, route: "chat", model: `${run.provider}/${run.model}`, parts: 1, partial, calls }
        : {
            verdict: "unchecked",
            route: "chat",
            reason: run.ok ? "the check gave no answer" : run.reason,
            parts: 1,
            partial,
            calls,
          };
  }
  // Counts and timings only: never the statement or anything from the page.
  log.info({
    evt: "browser-expect",
    session: ctx?.sessionKey,
    route: outcome.route,
    choice: choice?.step,
    model: outcome.model,
    chars: text.length,
    parts: outcome.parts,
    calls: outcome.calls,
    verdict: outcome.verdict,
    p: outcome.p !== undefined ? Number(outcome.p.toFixed(2)) : undefined,
    ms: now() - started,
    ...(outcome.injected ? { injected: true } : {}),
    ...(outcome.partial ? { incomplete: true } : {}),
  });
  return outcome;
}
