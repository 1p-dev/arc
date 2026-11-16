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
 *
 * A pressed compaction whose episode is known keeps it: a start for another id is
 * another compaction's (one that ended just before the press can announce late),
 * so it does not take the press's place and leave its own end unsaid.
 *
 * The chat's activity is only a backstop for an end that never came, and it reads
 * "not compacting" a little before the end event reaches the tab (the flag is
 * cleared before the request publishes the end, the end can wait for the event
 * poll, and the cache call hands over to the separate compactor in between). So
 * one quiet reading never finishes a compaction: two in a row do, and the count
 * starts again whenever a compaction is seen.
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
  /** With the notice "failed": the reason the chat gave, which words what to do. */
  noticeReason: string | null;
  /** How many compactions have ended here: the list of past compactions reads again when it rises. */
  ended: number;
  /** Readings in a row that found nothing compacting (and, for a compaction waiting for a turn, the turn over). */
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
  noticeReason: null,
  ended: 0,
  quiet: 0,
};

type Outcome = { notice: CompactNotice; reason: string | null };
const NO_NOTICE: Outcome = { notice: null, reason: null };

/** How an end reads for a compaction the press asked for: nothing to say when it completed. */
function noticeFor(end: CompactEnd): Outcome {
  if (end.completed) return NO_NOTICE;
  return end.benign ? { notice: "nothing", reason: null } : { notice: "failed", reason: end.reason };
}

function finish(state: CompactState, outcome: Outcome): CompactState {
  return { ...IDLE_COMPACT_STATE, notice: outcome.notice, noticeReason: outcome.reason, ended: state.ended + 1 };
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
      if (answer.waitingForTurn) {
        // The turn's compaction may have begun before this answer arrived, and its start named the episode. A start
        // whose end was held too is a compaction that is already over (an earlier one), not the one this press waits
        // for, so only the last start with no held end is taken, and with none the press goes on waiting.
        const open = state.heldStarts.filter((id) => id === null || !state.heldEnds.some((end) => end.episodeId === id));
        if (open.length > 0) {
          return { ...state, phase: "running", episodeId: open[open.length - 1], heldEnds: [], heldStarts: [] };
        }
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
      // A pressed compaction with a known episode keeps it. Another id is another compaction's start (one that ended
      // just before the press can announce late), and if its own end is missed the backstop finishes it.
      if (state.pressed && state.episodeId !== null) return state;
      // The episode was not known (the tab opened mid-compaction, or the answer named none), so this names it; or it
      // is a new one after an unpressed one whose end was missed, which the press did not ask for.
      return { ...state, episodeId: action.episodeId, pressed: state.episodeId === null && state.pressed };

    case "ended": {
      const { end } = action;
      if (state.phase === "asking") return { ...state, heldEnds: [...state.heldEnds, end].slice(-8) };
      // Nothing is under way, or the compaction waits for a turn and has not begun: this end is another's.
      if (state.phase === "idle" || state.phase === "waiting_for_turn") return state;
      if (end.episodeId && state.episodeId && end.episodeId !== state.episodeId) return state;
      return finish(state, state.pressed ? noticeFor(end) : NO_NOTICE);
    }

    case "under_way":
      return state.phase === "idle"
        ? { ...IDLE_COMPACT_STATE, phase: "running", ended: state.ended }
        : state;

    case "activity": {
      if (state.phase === "idle" || state.phase === "asking") return state;
      // A compaction waiting for its turn has not begun: it is also kept while the turn runs. When the turn ends
      // without serving it, the runtime queues a run that only compacts straight after the turn, whose start is a
      // moment behind the turn's end. A compaction that runs is read "not compacting" a little before its end
      // reaches the tab. Either way, two quiet readings in a row, not one, mean no end or start is coming.
      const seen = action.compacting || (state.phase === "waiting_for_turn" && action.turnRunning);
      if (seen) return state.quiet === 0 ? state : { ...state, quiet: 0 };
      return state.quiet >= 1 ? finish(state, NO_NOTICE) : { ...state, quiet: state.quiet + 1 };
    }
  }
}
