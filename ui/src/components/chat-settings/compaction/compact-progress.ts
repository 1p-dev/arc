import type { CompactAnswer, CompactEnd } from "./compact-now";

/**
 * What the tab shows of a compaction, folded from a press, the gateway's answer to
 * it, and the chat's own start and end events. Pure, so every order the events can
 * come in is tested as written.
 *
 * Three rules keep it honest:
 * - An end belongs to one episode. While the compaction on screen has a known
 *   episode, an end for another is ignored: an end for an earlier compaction can
 *   arrive while a press waits for its answer or after it.
 * - An end that arrives while the press waits for its answer is held. The answer
 *   names the episode, and if the held end is that one the compaction is over.
 *   A start held the same way matters only to a press that joined a running turn:
 *   that answer names no episode, and the turn's compaction may have begun
 *   before the answer arrived.
 * - How it ended is said only for a compaction the press asked for. One the
 *   trigger, idle or an agent started is shown while it runs and nothing more.
 */
export type CompactPhase = "idle" | "asking" | "running" | "waiting_for_turn";
export type CompactNotice = "nothing" | "failed" | null;

export type CompactState = {
  phase: CompactPhase;
  /** The compaction on screen, once its episode is known. */
  episodeId: string | null;
  /** The press asked for it (started it, joined it, or waits for it), so how it ends is said. */
  pressed: boolean;
  /** Ends that came while the press waited for its answer. */
  heldEnds: readonly CompactEnd[];
  /** Episodes that started while the press waited for its answer (null: a start that named none). */
  heldStarts: readonly (string | null)[];
  notice: CompactNotice;
  /** How many compactions have ended here: the list of past compactions reads again when it rises. */
  ended: number;
  /** Readings in a row that found the turn a waiting compaction was waiting for over, and nothing compacting. */
  quiet: number;
};

export type CompactAction =
  | { type: "press" }
  | { type: "answer"; answer: CompactAnswer }
  | { type: "started"; episodeId: string | null }
  | { type: "ended"; end: CompactEnd }
  /** The chat's activity says a compaction is under way (the tab opened in the middle of one). */
  | { type: "under_way" }
  /** The backstop's reading of the chat's activity: a compaction under way, a turn running. */
  | { type: "activity"; compacting: boolean; turnRunning: boolean };

export const IDLE_COMPACT_STATE: CompactState = {
  phase: "idle",
  episodeId: null,
  pressed: false,
  heldEnds: [],
  heldStarts: [],
  notice: null,
  ended: 0,
  quiet: 0,
};

/** How an end reads for a compaction the press asked for: nothing to say when it completed. */
function noticeFor(end: CompactEnd): CompactNotice {
  if (end.completed) return null;
  return end.benign ? "nothing" : "failed";
}

function finish(state: CompactState, notice: CompactNotice): CompactState {
  return { ...IDLE_COMPACT_STATE, notice, ended: state.ended + 1 };
}

export function reduceCompact(state: CompactState, action: CompactAction): CompactState {
  switch (action.type) {
    case "press":
      return state.phase === "idle" ? { ...IDLE_COMPACT_STATE, phase: "asking", pressed: true, ended: state.ended } : state;

    case "answer": {
      if (state.phase !== "asking") return state;
      const { answer } = action;
      if (answer.kind === "failed") return { ...IDLE_COMPACT_STATE, notice: "failed", ended: state.ended };
      if (answer.kind === "nothing") return { ...IDLE_COMPACT_STATE, notice: "nothing", ended: state.ended };
      const early = answer.episodeId ? state.heldEnds.find((end) => end.episodeId === answer.episodeId) : undefined;
      if (early) return finish(state, noticeFor(early));
      if (answer.waitingForTurn && state.heldStarts.length > 0) {
        // The turn's compaction began before this answer arrived, and its start named the episode.
        const begun = state.heldStarts[state.heldStarts.length - 1];
        const over = begun ? state.heldEnds.find((end) => end.episodeId === begun) : undefined;
        if (over) return finish(state, noticeFor(over));
        return { ...state, phase: "running", episodeId: begun, heldEnds: [], heldStarts: [] };
      }
      return {
        ...state,
        phase: answer.waitingForTurn ? "waiting_for_turn" : "running",
        episodeId: answer.episodeId,
        heldEnds: [],
        heldStarts: [],
      };
    }

    case "started":
      // While the press waits, its answer says which compaction is its own; a start is held for one that names none.
      if (state.phase === "asking") return { ...state, heldStarts: [...state.heldStarts, action.episodeId].slice(-8) };
      if (state.phase === "waiting_for_turn") return { ...state, phase: "running", episodeId: action.episodeId, quiet: 0 };
      if (state.phase === "idle") {
        return { ...IDLE_COMPACT_STATE, phase: "running", episodeId: action.episodeId, ended: state.ended };
      }
      // Running: the same compaction's start again, which changes nothing.
      if (!action.episodeId || action.episodeId === state.episodeId) return state;
      // The episode was not known (the tab opened mid-compaction), so this names it; or it is a new one
      // after one whose end was missed, which the press did not ask for.
      return { ...state, episodeId: action.episodeId, pressed: state.episodeId === null && state.pressed };

    case "ended": {
      const { end } = action;
      if (state.phase === "asking") return { ...state, heldEnds: [...state.heldEnds, end].slice(-8) };
      // Nothing is under way, or the compaction waits for a turn and has not begun: this end is another's.
      if (state.phase === "idle" || state.phase === "waiting_for_turn") return state;
      if (end.episodeId && state.episodeId && end.episodeId !== state.episodeId) return state;
      return finish(state, state.pressed ? noticeFor(end) : null);
    }

    case "under_way":
      return state.phase === "idle"
        ? { ...IDLE_COMPACT_STATE, phase: "running", ended: state.ended }
        : state;

    case "activity": {
      if (state.phase === "idle" || state.phase === "asking") return state;
      if (state.phase === "waiting_for_turn") {
        // A compaction waiting for its turn has not begun. When the turn ends without serving it, the runtime queues
        // a run that only compacts straight after the turn, whose start is a moment behind the turn's end: two quiet
        // readings in a row, not one, mean it is not coming.
        if (action.compacting || action.turnRunning) return state.quiet === 0 ? state : { ...state, quiet: 0 };
        return state.quiet >= 1 ? finish(state, null) : { ...state, quiet: state.quiet + 1 };
      }
      return action.compacting ? state : finish(state, null);
    }
  }
}
