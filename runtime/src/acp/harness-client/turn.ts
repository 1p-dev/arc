/**
 * One turn on an open harness session: `session/prompt`, with every `session/update` the session hears meanwhile
 * streamed as the runtime's events, ended by the prompt's answer (`done` with its stop reason) or its failure.
 *
 * A turn told to stop (its signal aborts) sends `session/cancel` for this session alone. It then ends what the session
 * runs, as a stop always has (nothing of a turn Arc ends keeps running): once the turn has answered the cancel, or
 * after the grace when it has not, when the turn is let go as cancelled. A turn whose caller stops reading is given up
 * the same way. Ending means this session's own processes, never a sibling's (`HarnessLiveSession.endProcesses`).
 */

import { harnessRunsOnOwnSignIn } from "../../canon/harnesses/index.js";
import { harnessTurnUsageFromPromptResult } from "../../sessions/harness-turn-usage.js";
import type { AcpRuntimeEvent } from "../runtime/types.js";
import { isSessionGoneError } from "./connection.js";
import { harnessUpdateEvent } from "./events.js";
import type { HarnessLiveSession } from "./live-session.js";
import { harnessNoticeText, readHarnessFailureNotice, readHarnessUpdateNotice } from "./notices.js";
import { withoutHarnessSessionSecrets } from "./session-facts.js";
import { describeHarnessFailure } from "./turn-failure.js";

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
}): AsyncGenerator<AcpRuntimeEvent> {
  const { session } = params;
  const { definition } = session.plan;
  const events = new TurnEvents();
  let stopped = false;
  let failed = false;
  let letGo = false;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    if (stopped) {
      return;
    }
    stopped = true;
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
      events.finish(
        stopped
          ? { type: "done", stopReason: "cancelled" }
          : { type: "error", code: "ACP_TURN_FAILED", message: `${definition.displayName} ended mid-turn: ${reason}.` },
      );
    },
  });
  if (params.signal?.aborted) {
    stop();
  } else {
    params.signal?.addEventListener("abort", stop, { once: true });
  }
  void session
    .request<{ stopReason?: unknown; usage?: unknown }>("session/prompt", { prompt: [...params.prompt] })
    .then((answer) => {
      const stopReason = typeof answer?.stopReason === "string" ? answer.stopReason : undefined;
      // Only a harness Arc's endpoint never sees reports its own usage here: every other is read from the endpoint's
      // call log, and its adapter's report covers different things for each (`commands/acp-turn-endpoint-usage.ts`).
      const usage = harnessRunsOnOwnSignIn(definition.id) ? harnessTurnUsageFromPromptResult(answer?.usage) : undefined;
      events.finish({ type: "done", ...(stopReason ? { stopReason } : {}), ...(usage ? { usage } : {}) });
    })
    .catch((error: unknown) => {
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
      // A failure the harness named as a limit is that limit's entry, read from its record, not its words.
      const notice = stopped ? undefined : readHarnessFailureNotice(error, definition.acp.notices);
      if (notice) {
        events.push({ type: "status", text: harnessNoticeText(definition.displayName, notice), notice });
      }
      events.finish(
        stopped
          ? { type: "done", stopReason: "cancelled" }
          : {
              type: "error",
              code: "ACP_TURN_FAILED",
              // An adapter's answer may quote what it was sent: the session's own secrets are taken out first.
              message: withoutHarnessSessionSecrets(
                session.plan.sessionKey,
                describeHarnessFailure({ harness: definition.id, command: definition.acp.command, error }),
              ),
            },
      );
    });
  try {
    yield* events.drain();
  } finally {
    clearTimeout(graceTimer);
    params.signal?.removeEventListener("abort", stop);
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
