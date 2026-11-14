/**
 * A run's calls to the person's computer, one at a time and in the order the model wrote them, and the calls of
 * one assistant turn stopped at the first input that failed.
 *
 * The agent loop runs the tool calls of one assistant message at the same time (`pi-agent-core`'s default
 * `toolExecution: "parallel"`): it prepares them in order, then starts every one before any can finish. Three
 * clicks sent in one turn would reach the computer in whatever order their gateway round trips came back. So each
 * call takes its place here before it awaits anything, which is the order the loop started them in, and waits for
 * the one before it.
 *
 * The same property tells a turn apart. A run's calls overlap only when they came in one message, because the
 * next message is written after every result of this one is in. So a call that arrives while another of this run
 * is still in flight belongs to that one's turn, and a call that arrives to none in flight starts a new one. An
 * input that fails marks its turn, and every input queued behind it in that turn is not sent, in the words of
 * Anthropic's contract for parallel calls (the operator's brief, 2026-11-14). Looks (a snapshot, a screenshot)
 * still run: they change nothing and show where the turn stopped. When the loop runs a batch one call at a time
 * instead (a batch with `tools_load` in it), no two calls overlap, the order holds by construction, and each call
 * is its own turn here.
 */

import type { AnyAgentTool } from "./common.js";
import { INPUT_ACTION_COMMANDS } from "./nodes-input.read.js";

export const NOT_EXECUTED_TEXT = "Not executed: an earlier action in this turn failed.";

/** A call that waited behind another is never sent once its run has been stopped meanwhile. */
export const STOPPED_TEXT = "Not executed: the run was stopped.";

export type TurnOrder = <T>(
  acts: boolean,
  task: () => Promise<T>,
  failed?: (result: T) => boolean,
  signal?: AbortSignal,
) => Promise<T>;

/** One per tool instance, which is one per run. */
export function createTurnOrder(): TurnOrder {
  let tail: Promise<void> = Promise.resolve();
  let inFlight = 0;
  let turn = { failed: false };
  return async function inOrder<T>(
    acts: boolean,
    task: () => Promise<T>,
    failed?: (result: T) => boolean,
    signal?: AbortSignal,
  ): Promise<T> {
    // Everything up to the first await runs as the loop starts the call, in the model's order.
    if (inFlight === 0) {
      turn = { failed: false };
    }
    const mine = turn;
    inFlight += 1;
    const ahead = tail;
    let release = (): void => {};
    tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await ahead;
      if (signal?.aborted) {
        throw new Error(STOPPED_TEXT);
      }
      if (acts && mine.failed) {
        throw new Error(NOT_EXECUTED_TEXT);
      }
      let result: T;
      try {
        result = await task();
      } catch (err) {
        if (acts) {
          mine.failed = true;
        }
        throw err;
      }
      if (acts && failed?.(result)) {
        mine.failed = true;
      }
      return result;
    } finally {
      inFlight -= 1;
      release();
    }
  };
}

/**
 * The actions that are calls to the person's screen: one run's go one at a time, in the order the model wrote
 * them. The acting ones also stop the rest of their turn's when one fails; the looks only wait their turn.
 */
const ACTING_ACTIONS: ReadonlySet<string> = new Set([...Object.keys(INPUT_ACTION_COMMANDS), "input_steps"]);
const ORDERED_ACTIONS: ReadonlySet<string> = new Set([
  ...ACTING_ACTIONS,
  "displays",
  "windows",
  "screen_capture",
  "ui_snapshot",
  "ui_verify",
]);

/**
 * The `nodes` tool with its calls to the computer in order, one run's worth of state per call of this function.
 *
 * It must be the OUTERMOST wrapper of the tool (`pi-tools.wrap.ts`): the agent loop starts the calls of one
 * message in the model's order, and the wrappers beneath (the before-tool-call hook, which a plugin can make as
 * slow as it likes, and the abort signal) await before they reach the tool. Taking the place here, before any of
 * them, is what keeps the order the model wrote. Every other action runs as it always has.
 */
export function orderDesktopCalls(tool: AnyAgentTool, runSignal?: AbortSignal): AnyAgentTool {
  const run = tool.execute;
  if (!run) {
    return tool;
  }
  const inOrder = createTurnOrder();
  return {
    ...tool,
    execute: async (toolCallId, args, signal, onUpdate) => {
      const named = (args as Record<string, unknown>).action;
      const asked = typeof named === "string" ? named.trim() : "";
      const stop = signal && runSignal ? AbortSignal.any([signal, runSignal]) : (signal ?? runSignal);
      // A run already stopped when the call arrives gets the abort wrapper's own error from beneath, which the
      // failure classifier reads, and not this module's plain one.
      if (!ORDERED_ACTIONS.has(asked) || stop?.aborted) {
        return await run(toolCallId, args, signal, onUpdate);
      }
      return await inOrder(
        ACTING_ACTIONS.has(asked),
        () => run(toolCallId, args, signal, onUpdate),
        (result) => {
          // A list that stopped, or a verb the computer does not offer: nothing was sent, and what follows in
          // this turn was written for a world where it was.
          const details = result.details as { ok?: unknown; status?: unknown } | undefined;
          return details?.ok === false || details?.status === "unsupported";
        },
        stop,
      );
    },
  };
}
