/**
 * One turn on an open harness session: `session/prompt`, with every `session/update` the session hears meanwhile
 * streamed as the runtime's events, ended by the prompt's answer (`done` with its stop reason) or its failure.
 *
 * A turn told to stop (its signal aborts) sends `session/cancel` for this session alone. It then ends what the session
 * runs, as a stop always has (nothing of a turn Arc ends keeps running): once the turn has answered the cancel, or
 * after the grace when it has not, when the turn is let go as cancelled. A turn whose caller stops reading is given up
 * the same way. Ending means this session's own processes, never a sibling's (`HarnessLiveSession.endProcesses`).
 */

import { harnessSignIn } from "../../agents/harnesses/sign-in.js";
import type { HarnessDefinition } from "../../canon/harnesses/index.js";
import {
  claudeSignInRefusalMessage,
  endpointRefusalTurnMessage,
  failedTurnProxyCallMessage,
  harnessTurnEndpointCalls,
  harnessTurnEndpointRefusal,
  type HarnessTurnEndpointCalls,
} from "../../commands/acp-turn-endpoint-usage.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { HarnessTurnUsage } from "../../sessions/harness-turn-usage.js";
import type { AcpHarnessNotice, AcpRuntimeEvent, AcpSteerOutcome } from "../runtime/types.js";
import { isSessionGoneError } from "./connection.js";
import { harnessUpdateEvent } from "./events.js";
import type { HarnessLiveSession } from "./live-session.js";
import { harnessNoticeText, readHarnessFailureNotice, readHarnessUpdateNotice } from "./notices.js";
import { withoutHarnessSessionSecrets } from "./session-facts.js";
import { usesSessionPromptSteering } from "./steering.js";
import { describeHarnessFailure, harnessFailureEndpoint, harnessUsageNoticeOf } from "./turn-failure.js";

const log = createSubsystemLogger("harness-client");
const MAX_REFUSAL_TEXT_TAIL_CHARS = 2_048;

type PromptAnswer = { stopReason?: unknown; usage?: unknown };

function addTurnUsage(a: HarnessTurnUsage | undefined, b: HarnessTurnUsage | undefined): HarnessTurnUsage | undefined {
  if (!a) {
    return b;
  }
  if (!b) {
    return a;
  }
  return {
    calls: a.calls + b.calls,
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    costUsd: a.costUsd + b.costUsd,
  };
}

/**
 * Pure. When a harness definition declares `acp.terminalErrorChunks` (such as Antigravity CLI, which surfaces upstream
 * 4xx/5xx errors as an `agent_message_chunk` followed by `stopReason: "end_turn"`, T-1213), returns the trimmed error
 * text if the turn's final text chunk matches one of the adapter's declared patterns; otherwise undefined.
 */
export function matchTerminalErrorChunk(
  lastTextChunk: string | undefined,
  config: HarnessDefinition["acp"]["terminalErrorChunks"],
): string | undefined {
  if (!config?.patterns.length || !lastTextChunk) {
    return undefined;
  }
  const trimmed = lastTextChunk.trim();
  if (!trimmed) {
    return undefined;
  }
  return config.patterns.some((pattern) => pattern.test(trimmed)) ? trimmed : undefined;
}

/**
 * How long a cancelled turn may take to end by itself before its processes are ended. Well inside the manager's
 * let-go (`ACP_STOPPED_TURN_GRACE_MS`, 15 s), so they are gone before the next message can start a turn.
 */
export const HARNESS_CANCELLED_TURN_GRACE_MS = 5_000;

class TurnEvents {
  private readonly queue: AcpRuntimeEvent[] = [];
  private wake: (() => void) | undefined;
  finished = false;

  push(event: AcpRuntimeEvent): void {
    if (this.finished) {
      return;
    }
    this.queue.push(event);
    this.wake?.();
  }

  finish(last?: AcpRuntimeEvent): void {
    if (this.finished) {
      return;
    }
    if (last) {
      this.queue.push(last);
    }
    this.finished = true;
    this.wake?.();
  }

  async *drain(): AsyncGenerator<AcpRuntimeEvent> {
    for (;;) {
      const next = this.queue.shift();
      if (next) {
        yield next;
        continue;
      }
      if (this.finished) {
        return;
      }
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
      this.wake = undefined;
    }
  }
}

export async function* runHarnessTurn(params: {
  session: HarnessLiveSession;
  prompt: readonly unknown[];
  signal?: AbortSignal;
  cancelGraceMs?: number;
  /** The prompt failed (not stopped): its error as the adapter gave it, for a reader of its record. Never throws. */
  onFailure?: (error: unknown) => void;
  /** Whether that error is the limit of the session's own sign-in, and when it lifts, where the error says so. */
  limitOf?: (error: unknown) => { resetsAt?: number } | undefined;
  /** Clock override for tests. */
  now?: () => number;
  /** Endpoint proxy-call outcome reader for the active turn; defaults to `harnessTurnEndpointCalls`. */
  readEndpointCalls?: (query: { sessionKey: string; sinceMs: number }) => HarnessTurnEndpointCalls | undefined;
}): AsyncGenerator<AcpRuntimeEvent> {
  const { session } = params;
  const { definition } = session.plan;
  const now = params.now ?? Date.now;
  const turnStartedAt = now();
  const events = new TurnEvents();
  let stopped = false;
  let failed = false;
  let letGo = false;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  let activePromptId = 1;
  let nextPromptId = 2;
  let accumulatedUsage: HarnessTurnUsage | undefined;
  let lastTextChunk: string | undefined;
  let textSinceTool = "";
  let hasAnswerTextSinceTool = false;
  let steered = false;
  let lastOutputAt: number | undefined;
  let handoff:
    | {
        fromId: number;
        toId: number;
        resolve: (outcome: AcpSteerOutcome) => void;
        done: Promise<AcpSteerOutcome>;
      }
    | undefined;

  const resolveHandoff = (outcome: AcpSteerOutcome) => {
    const current = handoff;
    if (!current) {
      return;
    }
    handoff = undefined;
    steered ||= outcome === "injected";
    current.resolve(outcome);
  };

  const endpointCalls = () => {
    const readCalls = params.readEndpointCalls ?? harnessTurnEndpointCalls;
    return readCalls({ sessionKey: session.plan.sessionKey, sinceMs: turnStartedAt });
  };
  // Anthropic's refusal of another app on a Claude sign-in, said in Arc's own words however the harness puts it.
  const claudeRefusal = () =>
    definition.id === "claude" ? undefined : claudeSignInRefusalMessage(endpointCalls(), lastOutputAt);

  const finishWithAnswer = (answer: PromptAnswer | undefined) => {
    const stopReason = typeof answer?.stopReason === "string" ? answer.stopReason : undefined;
    if (!stopped && stopReason !== "cancelled") {
      const terminalError = matchTerminalErrorChunk(lastTextChunk, definition.acp.terminalErrorChunks);
      if (terminalError) {
        finishWithError(new Error(terminalError));
        return;
      }
      const calls = endpointCalls();
      if (!steered) {
        const refusal = harnessTurnEndpointRefusal({ sessionKey: session.plan.sessionKey, sinceMs: turnStartedAt });
        const refusalMessage = endpointRefusalTurnMessage(calls, refusal, hasAnswerTextSinceTool, textSinceTool);
        if (refusalMessage) {
          finishWithError(new Error(refusalMessage), refusalMessage);
          return;
        }
      }
      const proxyFailure = failedTurnProxyCallMessage(calls, lastOutputAt);
      if (proxyFailure) {
        finishWithError(new Error(proxyFailure));
        return;
      }
    }
    // Only a harness Arc's endpoint never sees reports its own usage here: every other is read from the endpoint's
    // call log, and its adapter's report covers different things for each (`commands/acp-turn-endpoint-usage.ts`).
    const usage = addTurnUsage(accumulatedUsage, harnessSignIn(definition.id)?.turnUsage(answer?.usage));
    events.finish({
      type: "done",
      ...(stopReason ? { stopReason } : {}),
      ...(usage ? { usage } : {}),
    });
  };

  /** The limit a failure is, in Arc's words or the harness's own usage notice; none for any other failure. */
  const limitTextOf = (error: unknown, notice: AcpHarnessNotice | undefined): string | undefined => {
    let ownLimit: { resetsAt?: number } | undefined;
    try {
      ownLimit = notice ? undefined : params.limitOf?.(error);
    } catch {
      // A reader of the failure never changes how the turn ends.
    }
    const reached = notice ?? (ownLimit ? { kind: "usage-limit" as const, reached: true, ...ownLimit } : undefined);
    const text = reached ? harnessNoticeText(definition.displayName, reached) : harnessUsageNoticeOf(error);
    return text ? withoutHarnessSessionSecrets(session.plan.sessionKey, text) : undefined;
  };

  const finishWithError = (error: unknown, knownRefusal?: string) => {
    failed = !stopped;
    if (!stopped) {
      try {
        params.onFailure?.(error);
      } catch {
        // A reader of the failure never changes how the turn ends.
      }
    }
    // The adapter holds no such session any more (its CLI died while it lived on): the runtime opens it again once
    // and sends the turn again, by the answer's code, never its words.
    if (!stopped && isSessionGoneError(error)) {
      session.markGone();
    }
    const refusal = stopped || knownRefusal ? undefined : claudeRefusal();
    // A failure the harness named as a limit is that limit's entry, read from its record, not its words.
    const notice = stopped ? undefined : readHarnessFailureNotice(error, definition.acp.notices);
    if (notice) {
      events.push({
        type: "status",
        text: harnessNoticeText(definition.displayName, notice),
        notice,
      });
    }
    const limitText = stopped ? undefined : limitTextOf(error, notice);
    if (!stopped && knownRefusal) {
      events.finish({
        type: "error",
        code: "ACP_TURN_FAILED",
        knownRefusal: true,
        message: withoutHarnessSessionSecrets(session.plan.sessionKey, knownRefusal),
      });
      return;
    }
    events.finish(
      stopped
        ? { type: "done", stopReason: "cancelled" }
        : {
            type: "error",
            code: "ACP_TURN_FAILED",
            ...(limitText ? { limitText } : {}),
            // An adapter's answer may quote what it was sent: the session's own secrets are taken out first.
            message: withoutHarnessSessionSecrets(
              session.plan.sessionKey,
              describeHarnessFailure({
                harness: definition.id,
                command: definition.acp.command,
                error: refusal ? new Error(refusal) : error,
                endpoint: harnessFailureEndpoint(session.plan.sessionKey),
              }),
            ),
          },
    );
  };

  const watchPrompt = (promptId: number, request: Promise<PromptAnswer>) => {
    void request.then(
      (answer) => {
        // A steered `session/prompt` superseded this one (or this one ended naturally just as the steer landed): keep
        // the turn open on the steering prompt, carrying forward any usage this prompt already reported (none on an
        // early superseded `end_turn`; real usage if it finished naturally right before the steer arrived).
        if (handoff && handoff.fromId === promptId) {
          accumulatedUsage = addTurnUsage(accumulatedUsage, harnessSignIn(definition.id)?.turnUsage(answer?.usage));
          activePromptId = handoff.toId;
          lastTextChunk = undefined;
          resolveHandoff("injected");
          return;
        }
        // Unusual scheduling: the steering prompt resolved before the superseded prompt's yield arrived.
        if (handoff && handoff.toId === promptId) {
          activePromptId = promptId;
          resolveHandoff("injected");
          finishWithAnswer(answer);
          return;
        }
        if (promptId !== activePromptId) {
          return;
        }
        finishWithAnswer(answer);
      },
      (error: unknown) => {
        // The steering prompt was refused before taking over (e.g. `-32603` while waiting for a permission or question
        // answer): abort the handoff so the original prompt stays alive and the caller takes its fallback path.
        if (handoff && handoff.toId === promptId) {
          const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
          log.warn(
            `evt=harness-steer-failed session=${session.plan.sessionKey} harness=${definition.id} ` +
              `code=${typeof code === "number" || typeof code === "string" ? code : "none"}`,
          );
          resolveHandoff("failed");
          return;
        }
        // The earlier prompt failed while a steer prompt was already on the wire: hand ownership to the steer prompt
        // so it is not orphaned, while still notifying the failure watch for the earlier prompt.
        if (handoff && handoff.fromId === promptId) {
          if (!stopped) {
            try {
              params.onFailure?.(error);
            } catch {
              // A reader of the failure never changes how the turn ends.
            }
          }
          activePromptId = handoff.toId;
          resolveHandoff("injected");
          return;
        }
        if (promptId !== activePromptId) {
          return;
        }
        finishWithError(error);
      },
    );
  };

  const steerPrompt = async (text: string, withdrawn?: () => boolean): Promise<AcpSteerOutcome> => {
    while (handoff) {
      await handoff.done;
    }
    if (stopped || events.finished || withdrawn?.()) {
      return "no-turn";
    }
    const fromId = activePromptId;
    const toId = nextPromptId++;
    let resolve!: (outcome: AcpSteerOutcome) => void;
    const done = new Promise<AcpSteerOutcome>((res) => {
      resolve = res;
    });
    handoff = { fromId, toId, resolve, done };
    watchPrompt(toId, session.request<PromptAnswer>("session/prompt", { prompt: [{ type: "text", text }] }));
    return await done;
  };

  if (params.signal?.aborted) {
    return;
  }
  const stop = () => {
    if (stopped) {
      return;
    }
    stopped = true;
    resolveHandoff("failed");
    void session.notify("session/cancel");
    graceTimer = setTimeout(() => {
      letGo = true;
      events.finish({ type: "done", stopReason: "cancelled" });
    }, params.cancelGraceMs ?? HARNESS_CANCELLED_TURN_GRACE_MS);
  };
  session.setSink({
    update: (update) => {
      const event = harnessUpdateEvent(update, definition.acp);
      if (event) {
        if (event.type === "text_delta") {
          if (event.stream !== "thought" && event.text) {
            textSinceTool = (textSinceTool + event.text).slice(-MAX_REFUSAL_TEXT_TAIL_CHARS);
          }
          if (event.text.trim()) {
            lastTextChunk = event.text;
            hasAnswerTextSinceTool ||= event.stream !== "thought";
            lastOutputAt = now();
          }
        } else if (event.type === "tool_call") {
          lastTextChunk = undefined;
          if (event.tag === "tool_call") {
            textSinceTool = "";
            hasAnswerTextSinceTool = false;
          }
          lastOutputAt = now();
        }
        events.push(event);
      }
      // A limit the harness reported (`acp.notices`), written by the turn as Arc's own typed entry.
      const notice = readHarnessUpdateNotice(update, definition.acp.notices);
      if (notice) {
        events.push({ type: "status", text: harnessNoticeText(definition.displayName, notice), notice });
      }
    },
    lost: (reason) => {
      failed = !stopped;
      resolveHandoff("failed");
      events.finish(
        stopped
          ? { type: "done", stopReason: "cancelled" }
          : {
              type: "error",
              code: "ACP_TURN_FAILED",
              message: `${definition.displayName} ended mid-turn: ${reason}.`,
              endReason: reason,
            },
      );
    },
    onSteered: () => {
      steered = true;
    },
    ...(usesSessionPromptSteering(definition) ? { steerPrompt } : {}),
  });
  params.signal?.addEventListener("abort", stop, { once: true });
  watchPrompt(activePromptId, session.request<PromptAnswer>("session/prompt", { prompt: [...params.prompt] }));
  try {
    yield* events.drain();
  } finally {
    clearTimeout(graceTimer);
    params.signal?.removeEventListener("abort", stop);
    resolveHandoff("failed");
    harnessTurnEndpointRefusal({ sessionKey: session.plan.sessionKey, sinceMs: turnStartedAt }, { clear: true });
    session.setSink(undefined);
    session.turnEnded(stopped || !events.finished ? "killed" : failed ? "failed" : "done");
    if (!events.finished) {
      // The caller stopped reading: the turn is given up.
      stopped = true;
      void session.notify("session/cancel");
      await session.endProcesses("given-up");
    } else if (stopped) {
      await session.endProcesses(letGo ? "cancel-not-answered" : "stopped");
    }
  }
}
