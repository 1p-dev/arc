/**
 * The I/O half of `read` (private-repo/1p/plans/browser-locate/, layer 3): the model chosen
 * under the browser-locate routing scope, as for locate and `expect`, the
 * judgement or chat call, and the one log line. The page never leaves this
 * side call; the agent gets the passage that answers its question.
 *
 * A `*.runtime.ts` boundary, loaded with a dynamic import only when a
 * snapshot carries `read` (runtime/AGENTS.md, lazy loading).
 */

import { answerWithin, reasonOf, runHelperChatChain } from "../../agents/routing/helper-chat.runtime.js";
import { chatBudgetForLevel, judgementPin } from "../../agents/routing/helper-model.js";
import { createHelperModelChooser } from "../../agents/routing/helper-model.runtime.js";
import { BROWSER_LOCATE_ROUTING_SCOPE } from "../../agents/routing/needs.js";
import { curatedTokenizerFamily } from "../../catalog/curated-models.js";
import { judge } from "../../judge/service.js";
import { getTaggedLogger } from "../../logging/tagged-log.js";
import type { LocateContext } from "./locate.runtime.js";
import type { LocatePage } from "./questions.js";
import {
  buildReadChatPrompt,
  chatPassageCount,
  judgeRead,
  parseReadChatAnswer,
  passagesForRead,
  type ReadFound,
  readFromPicks,
} from "./read.js";

/** Each judgement call's deadline, as for locate. */
export const READ_JUDGEMENT_DEADLINE_MS = 5000;
/** The chat route's whole deadline: it reads up to 30k tokens of passages. */
export const READ_CHAT_DEADLINE_MS = 15_000;
const READ_CHAT_NEXT_ENTRY_RESERVE_MS = 4000;
/** Passage ids and a probability, with room for a model that reasons first. */
const READ_CHAT_MAX_TOKENS = 1000;

export type ReadOutcome = {
  found: ReadFound | { kind: "unread"; reason: string };
  route: "judgement" | "chat" | "none";
  /** The model that answered, `provider/model`. */
  model?: string;
  /** Only part of the page was read. */
  partial?: boolean;
  passages: number;
  calls: number;
};

export type ReadParams = { question: string; snapshot: string; page: LocatePage };

const log = getTaggedLogger("browser");

/** The passage of the page that answers the agent's question, asked of the browser-locate helper model. */
export async function readPage(ctx: LocateContext | null, params: ReadParams): Promise<ReadOutcome> {
  const now = ctx?.now ?? Date.now;
  const started = now();
  const passages = passagesForRead(params.snapshot);
  const chooser = ctx
    ? createHelperModelChooser(ctx, {
        scope: BROWSER_LOCATE_ROUTING_SCOPE,
        label: "browser read",
        judgement: !ctx.jailed,
      })
    : null;
  const choice = chooser?.choose() ?? null;
  let outcome: ReadOutcome;
  if (!ctx || !choice) {
    outcome = {
      found: { kind: "unread", reason: chooser?.noModelReason() ?? "no model is available to read the page" },
      route: "none",
      passages: passages.length,
      calls: 0,
    };
  } else if (passages.length === 0) {
    outcome = { found: { kind: "nothing" }, route: choice.kind, passages: 0, calls: 0 };
  } else if (choice.kind === "judgement") {
    const pin = judgementPin(choice);
    const model = pin.model;
    try {
      const judged = await judgeRead({
        question: params.question,
        passages,
        page: params.page,
        tokenizerFamily: curatedTokenizerFamily(choice.provider, choice.model),
        ask: (request) =>
          answerWithin(
            judge({
              state: request.state,
              questions: request.questions,
              ...pin,
              cfg: ctx.config,
              agentDir: ctx.agentDir,
              deadlineMs: READ_JUDGEMENT_DEADLINE_MS,
            }),
            READ_JUDGEMENT_DEADLINE_MS + 500,
            "the reader",
          ),
      });
      const found = readFromPicks(judged.picks, "judgement");
      outcome = {
        // A part of the page went unread, so "nothing answers it" is not known.
        found:
          found.kind === "nothing" && judged.partial
            ? { kind: "unread", reason: "the page is too large to read whole, and the part read does not answer it" }
            : found,
        route: "judgement",
        model,
        partial: judged.partial,
        passages: passages.length,
        calls: judged.calls,
      };
    } catch (error) {
      outcome = {
        found: { kind: "unread", reason: reasonOf(error, "the reader failed") },
        route: "judgement",
        model,
        passages: passages.length,
        calls: 1,
      };
    }
  } else {
    const offered = passages.slice(0, chatPassageCount(passages));
    const partial = offered.length < passages.length;
    const run = await runHelperChatChain(ctx, choice, {
      message: buildReadChatPrompt(params.question, passages, params.page),
      read: (text) => parseReadChatAnswer(text, offered),
      deadlineMs: READ_CHAT_DEADLINE_MS,
      nextEntryReserveMs: READ_CHAT_NEXT_ENTRY_RESERVE_MS,
      maxTokens: (level) => chatBudgetForLevel(READ_CHAT_MAX_TOKENS, level),
      noun: "the reader",
      logLabel: "browser read",
    });
    const calls = 1 + (run.attempts?.length ?? 0);
    if (run.ok) {
      const found = readFromPicks(run.value, "chat");
      outcome = {
        found:
          found.kind === "nothing" && partial
            ? { kind: "unread", reason: "the page is too large to read whole, and the part read does not answer it" }
            : found,
        route: "chat",
        model: `${run.provider}/${run.model}`,
        partial,
        passages: passages.length,
        calls,
      };
    } else {
      outcome = { found: { kind: "unread", reason: run.reason }, route: "chat", passages: passages.length, calls };
    }
  }
  // Counts and timings only: never the question or anything from the page.
  log.info({
    evt: "browser-read",
    session: ctx?.sessionKey,
    route: outcome.route,
    choice: choice?.step,
    model: outcome.model,
    passages: outcome.passages,
    calls: outcome.calls,
    found: outcome.found.kind,
    p: "p" in outcome.found && outcome.found.p !== undefined ? Number(outcome.found.p.toFixed(2)) : undefined,
    ms: now() - started,
    ...(outcome.partial ? { incomplete: true } : {}),
  });
  return outcome;
}
