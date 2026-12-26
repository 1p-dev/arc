/**
 * A chat's fast mode switch as its row stores it. On costs more, so it counts only with `fastModeCostShown` beside it,
 * which is written when the switch is turned on where its cost is shown. An "on" without it was saved before the switch
 * reached the model, or was sent by a page that never showed the cost: the chat runs as if the switch had never been
 * set, and whatever shows the switch says off.
 *
 * A leaf on purpose: no imports, so any layer may read it.
 */

export type ChatFastModeFields = { fastMode?: unknown; fastModeCostShown?: unknown };

/** What fast mode costs, by who pays. The model picker shows the same lines beside the switch. */
export const FAST_MODE_COST_LINES = {
  apiKey: "Fast answers sooner and costs twice the price.",
  /** Names the key price too: the chat can be moved to an API key later. */
  plan: "Fast answers sooner and uses up your plan faster. On an API key it costs twice the price.",
  claudePlan: "Fast has no effect on a Claude plan. It needs an API key.",
  /** Who pays or the rate isn't known, as in a terminal. */
  unknown: "Fast answers sooner and can cost more.",
} as const;

/** The answer in a chat a coding harness runs: Arc sends none of its requests. */
export const FAST_MODE_HARNESS_TEXT = "Fast has no effect in this chat, because a coding harness runs it.";

/** How the answer to turning fast mode on starts. */
export const FAST_MODE_ON_TEXT = "Fast mode is on for this chat.";

/** The switch as a turn follows it; undefined leaves the turn what the agent or the model's configuration gives. */
export function countedChatFastMode(entry: ChatFastModeFields | null | undefined): boolean | undefined {
  if (entry?.fastMode === true) {
    return entry.fastModeCostShown === true ? true : undefined;
  }
  return entry?.fastMode === false ? false : undefined;
}

/** The switch as it is shown: an "on" that doesn't count is off. Undefined when it was never set. */
export function shownChatFastMode(entry: ChatFastModeFields | null | undefined): boolean | undefined {
  return typeof entry?.fastMode === "boolean" ? countedChatFastMode(entry) === true : undefined;
}

/**
 * The switch a chat keeps when its conversation starts over. "On" goes: it was turned on for the model the chat had
 * then. "Off" stays: it costs nothing and somebody chose it. The keys are always named, since most saves merge over
 * the stored row, where a missing key would leave the old "on".
 */
export function fastModeAfterReset(entry: ChatFastModeFields | null | undefined): {
  fastMode: false | undefined;
  fastModeCostShown: undefined;
  fastModeFor: undefined;
} {
  return {
    fastMode: entry?.fastMode === false ? false : undefined,
    fastModeCostShown: undefined,
    fastModeFor: undefined,
  };
}
