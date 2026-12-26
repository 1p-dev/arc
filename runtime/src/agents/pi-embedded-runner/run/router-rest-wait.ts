import { sleepWithAbort } from "../../../infra/backoff.js";
import { isGatewayDraining } from "../../../process/command-queue.js";
import { type TurnOrigin, turnIsInside } from "../../../sessions/message-origin.js";
import { userSpeakerKind } from "../../../sessions/message-speaker.js";
import type { InputSystemEntry } from "../../../sessions/system-entry.js";
import { presentTerminalModelFailure, type TerminalModelFailurePresentation } from "../../model-fallback-failure.js";
import { providerDisplayName } from "../../providers/provider-issue.js";
import { isOperatorRun } from "../operator-run.js";
import { type ModelSwitchTarget, registerRunModelSwitch } from "./model-switch-seam.js";
import type { RunEmbeddedPiAgentParams } from "./params.js";

/**
 * Waiting out a router's rest after a provider overload, for a message the operator typed or a teammate sent.
 *
 * The router rests the account for a minute by default and answers every call in between with the same refusal
 * (`providers/router-upstream-overload.ts`), so a turn with no other account and no fallback failed within seconds of
 * an overload that would have passed. Only four turns wait: one the operator's own message starts, one a teammate's
 * message starts inside this installation, the continuation of either after a restart, and the one that tells a sender
 * its message went unanswered. A teammate's message is
 * never sent again from the session-input queue, which settles a failed turn as processed once its message is in the
 * transcript: the same turn waits instead, so it cannot be acted on twice. Its sender is told when the second try fails
 * (`unansweredNoticeFor`, session-input/sender-notice.ts). Timers, webhooks and messages from outside do not wait.
 *
 * The wait happens between two passes of the run, outside the main lane and the turn limit, and inside the chat's own
 * lane: other chats keep their slots, and a second message in this chat waits its turn behind this one.
 */

/** A router that asks for longer than this is not waited for: the error shows straight away. */
export const ROUTER_REST_WAIT_MAX_MS = 90_000;
/** Spread over the first seconds after the rest, so every chat on the provider does not return at once. */
const RETURN_SPREAD_MS = 5_000;
/** Below this the notice says "shortly" and not "in about a minute". */
const ABOUT_A_MINUTE_FROM_MS = 45_000;
/** How soon a wait notices that the gateway is stopping, so it never holds a restart back. */
const DRAIN_CHECK_MS = 1_000;

/**
 * Pure. Whether a teammate's message starts this run, in a chain of work the operator is behind: a turn that waits, and
 * whose sender hears when an overload ends it without an answer. Asked here and not in `isOperatorRun`, which also
 * decides who goes first in the lane and in the turn limit's queue.
 */
export function isInsideTeammateRun(run: RunEmbeddedPiAgentParams, turn: TurnOrigin): boolean {
  // A message whose recording was too long to put in its text starts its turn as an entry of this type, under the
  // message's id (`session-input/gateway.ts`). Any other entry is the runtime's; queued ones have matching ids too.
  const entry = run.inputSystemEntry;
  const isMessage =
    entry === undefined || (entry.type === "audio-transcript-ready" && entry.idempotencyKey === run.clientMessageId);
  const startedByRuntime = !isMessage || (run.inputSystemEntries?.length ?? 0) > 0;
  if (run.trigger !== "user" || run.compactOnly !== undefined || startedByRuntime) {
    return false;
  }
  const row = { role: "user", provenance: run.inputProvenance, teamChat: run.teamChat?.record };
  return userSpeakerKind(row) === "teammate" && turnIsInside(turn);
}

/**
 * Pure. Whether an entry tells a session that an overload left its message unanswered: the notice itself
 * (`session-input/sender-notice.ts`), or the line about the target's run that stands in for it (`session-end-notice.ts`).
 */
function tellsOfUnansweredMessage(entry: InputSystemEntry | undefined): boolean {
  return (entry?.type === "team-chat-undelivered" || entry?.type === "session-end") && entry.data?.unanswered === true;
}

/**
 * Whether a run's turn waits: the operator's own message or a teammate's starts it, or it continues, after a restart, a
 * turn the operator was behind, or it brings the word that an overload left a message unanswered, which the same
 * overload could otherwise lose.
 */
export function waitsOutRouterRest(run: RunEmbeddedPiAgentParams, turn: TurnOrigin): boolean {
  if (isOperatorRun(run, turn) || isInsideTeammateRun(run, turn)) {
    return true;
  }
  const entries = run.inputSystemEntries ?? (run.inputSystemEntry ? [run.inputSystemEntry] : []);
  const waits = entries[0]?.type === "gateway-restart" || tellsOfUnansweredMessage(entries[0]);
  return entries.length === 1 && waits && turnIsInside(turn);
}

export type RouterRest = { until: number; provider: string; model: string };

/** How long to wait for `until`, or undefined when it is not worth waiting for. */
export function routerRestWaitMs(until: number, now: number, random: () => number = Math.random): number | undefined {
  const rest = Math.max(0, until - now);
  return rest > ROUTER_REST_WAIT_MAX_MS ? undefined : rest + Math.floor(random() * RETURN_SPREAD_MS);
}

export function routerRestNoticeText(provider: string, waitMs: number): string {
  const when = waitMs < ABOUT_A_MINUTE_FROM_MS ? "shortly" : "in about a minute";
  return `${providerDisplayName(provider)} is overloaded. Arc will try again ${when}.`;
}

/** The second refusal, as the turn's plain text and as the chat's error card, which shows only words it is given. */
export function routerRestFailure(failed: { provider: string; model: string; error: string }): {
  text: string;
  card: TerminalModelFailurePresentation;
} {
  const title = `${providerDisplayName(failed.provider)} is still overloaded after a second try`;
  const message = "Please try again in a few minutes.";
  const card = presentTerminalModelFailure({ attempts: [{ ...failed, reason: "overloaded", dispatched: true }] });
  return { text: `${title}. ${message}`, card: { ...card, title, message } };
}

export type RouterRestWaitOutcome =
  /** The rest is over, or the operator chose another account: try again. */
  | { kind: "over" }
  /** The operator chose another model or effort: the turn goes on with it. */
  | { kind: "switched"; target: ModelSwitchTarget }
  /** Stop was pressed, or the gateway is stopping or restarting. */
  | { kind: "ended" };

export async function waitOutRouterRest(params: {
  waitMs: number;
  sessionKey: string | undefined;
  current: ModelSwitchTarget;
  /** The caller can move the turn to another model (`acceptsModelSwitch`). */
  acceptsModelSwitch: boolean;
  /** Whether the operator has changed the chat's account since the wait began. */
  accountChanged: () => boolean;
  /**
   * Whether another message of this chat waits behind the turn. Moving to another model gives the chat's lane up, so
   * that message would run first and this one would be left unanswered: the choice then applies from the next message.
   */
  messageWaitsBehind: () => boolean;
  abortSignal?: AbortSignal;
}): Promise<RouterRestWaitOutcome> {
  const wake = new AbortController();
  let outcome: RouterRestWaitOutcome = { kind: "over" };
  const end = (next: RouterRestWaitOutcome) => {
    outcome = next;
    wake.abort();
  };
  const onStop = () => end({ kind: "ended" });
  if (params.abortSignal?.aborted) {
    return { kind: "ended" };
  }
  params.abortSignal?.addEventListener("abort", onStop, { once: true });
  const unregister = registerRunModelSwitch([params.sessionKey], (target) => {
    const sameModel =
      target.provider.toLowerCase() === params.current.provider.toLowerCase() && target.model === params.current.model;
    const sameEffort = target.thinkLevel === undefined || target.thinkLevel === params.current.thinkLevel;
    if (sameModel && sameEffort) {
      if (params.accountChanged()) {
        end({ kind: "over" });
      }
      return { accepted: false, reason: "unchanged" };
    }
    if (!params.acceptsModelSwitch || params.messageWaitsBehind()) {
      return { accepted: false, reason: "no_live_run" };
    }
    end({ kind: "switched", target });
    return { accepted: true };
  });
  try {
    const until = Date.now() + params.waitMs;
    while (!wake.signal.aborted && Date.now() < until) {
      if (isGatewayDraining()) {
        return { kind: "ended" };
      }
      // Woken early rejects; `outcome` says why.
      await sleepWithAbort(Math.min(DRAIN_CHECK_MS, until - Date.now()), wake.signal).catch(() => {});
    }
    // One that starts in the last sleep would refuse the second pass, and the turn would end as an error.
    return isGatewayDraining() ? { kind: "ended" } : outcome;
  } finally {
    unregister();
    params.abortSignal?.removeEventListener("abort", onStop);
  }
}
