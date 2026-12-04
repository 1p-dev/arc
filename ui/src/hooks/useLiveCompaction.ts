import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import type { GatewayClient } from "@/gateway/client";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";
import {
  isCompactionAutoCause,
  isCompactionRequestSource,
  type CompactionAutoCause,
  type CompactionRequestSource,
  type LiveCompaction,
} from "@/lib/compaction-episode";
import {
  compactionEdgeStatesFor,
  compactionEpisodesInTail,
  maxTranscriptSeqOf,
  type RawChatMessage,
  type TranscriptCompactionEdge,
} from "@/lib/message-converter";

/**
 * The tab's live record of a compaction, for the time its durable entries are late.
 *
 * A run that only compacts (`/compact`, "Compact now", idle) writes its `requested` and `running`
 * entries after its cache-reusing call, about twenty seconds, on purpose: an earlier entry would
 * change the request the provider's cache holds. The chat's compaction card is drawn from those
 * entries, so for the whole call it had nothing to draw and the chat showed the generic working
 * state instead. The runtime announces the episode meanwhile (`chat.compaction.start` and
 * `.end`, with the episode id, which is the `operationId` of the entries that follow), and this
 * record is what the tab keeps of that: at most one, `{ operationId?, stage, requestSource?,
 * autoCause? }`, which the converter draws as one more status row at the tail until an entry with
 * the same `operationId` is in the transcript (`lib/message-converter.ts`).
 *
 * It is state the transcript cannot confirm while the entries are late, so every way it can stay
 * wrong has a way out:
 * - It is made by this tab's own `/compact` send (a "requested" stage, before anything is
 *   announced), by the announced start of an episode, by a compacting frame, and by the chat's
 *   activity saying it is compacting (a tab opened in the middle of one), which names the
 *   episode when the runtime says which.
 * - It is cleared by the end of its episode, whatever the outcome; by the send's final or error;
 *   by a durable entry of its episode that ends it, or any compaction entry that ends one and was
 *   written after the record began (the entries may carry another id than the announcement); by a
 *   chat switch; by two quiet readings of the chat's activity in a row (the rule "Compact now"
 *   uses, since the activity reads "not compacting" a little before the end reaches the tab); and
 *   by an absolute cap above the runtime's own limits (35 minutes for the in-flight mark, 10 for
 *   a run that only compacts).
 * - It owns the chat's "compacting" flag, the one the composer's Stop and the working state read:
 *   the flag is the record, so it cannot outlive it, whichever tab or run made it.
 * - The card is held back about 400 ms, so a compaction that is skipped at once (a chat with
 *   nothing to compact) never flashes one.
 *
 * `reduceLiveCompaction` is the pure part, so every order the signals can come in is tested.
 */

/** How long the card waits before it shows, so an instant skip does not flash it. */
export const LIVE_COMPACTION_HOLD_MS = 400;
/**
 * The longest a live record stands: a minute above the runtime's in-flight mark, which holds a chat "compacting" for 35
 * minutes (`COMPACTING_ENTRY_MAX_AGE_MS`, runtime/src/gateway/session-activity.ts: the longest requested compaction,
 * 25 minutes, and 10 more), and so above its 10 minute compact-only run and 15 minute separate compactor. A last resort:
 * the end event and the quiet readings end a record long before.
 */
export const LIVE_COMPACTION_CAP_MS = 36 * 60_000;
/** How often the chat's activity is read while an announced compaction is shown. */
export const LIVE_COMPACTION_POLL_MS = 10_000;
/**
 * How long a compaction that was made keeps its card after its end is heard, for its entries to be read. The runtime
 * publishes the end before the tab has read what the call wrote, and the entries are read a moment later; clearing at
 * the end left the chat with no card for that moment, between the live one and the one the entries draw.
 */
export const LIVE_COMPACTION_SETTLE_MS = 5_000;
/** Quiet readings in a row that end a record the end event did not. */
const QUIET_READINGS_TO_END = 2;

/** Where the record came from, which decides what may end it. */
export type LiveOrigin = "send" | "event" | "activity";

export type LiveState = {
  /** The record as the converter draws it; one object until a field changes, so it can key a memo. */
  live: LiveCompaction | null;
  origin: LiveOrigin;
  /** When the record began, in epoch milliseconds. */
  at: number;
  /** Activity readings in a row that found nothing compacting. */
  quiet: number;
  /** When a compaction that was made ended, while its card waits for its entries; 0 while it goes on. */
  endedAt: number;
};

export const IDLE_LIVE_STATE: LiveState = { live: null, origin: "activity", at: 0, quiet: 0, endedAt: 0 };

export type LiveAction =
  /** This tab sent `/compact`. */
  | { type: "send"; at: number }
  /** `chat.compaction.start`: an episode began, whoever asked. */
  | {
      type: "start";
      at: number;
      episodeId: string | null;
      requestSource?: CompactionRequestSource;
      autoCause?: CompactionAutoCause;
    }
  /** `chat.compaction.end`: an episode ended, in any way; `completed` says a compaction was made. */
  | { type: "end"; at: number; episodeId: string | null; completed: boolean }
  /**
   * A compacting frame, or an activity reading that says a compaction is under way. A reading names the episode when the
   * runtime says which (`compactionEpisodeId`), which is how a tab opened in the middle of one draws the card its entries
   * will draw, not a second one.
   */
  | { type: "compacting"; at: number; episodeId?: string | null }
  /** An activity reading that says nothing is compacting. */
  | { type: "quiet" }
  /** A durable entry of the record's episode ended it. */
  | { type: "durable" }
  /** The `/compact` send came back: its final or error, or the long wait for it ran out. */
  | { type: "settled"; outcome: "final" | "error" | "timeout" }
  /** A compacting frame's end, or the end of the run it was in: a compaction no start has named is over with it. */
  | { type: "stopped" }
  | { type: "expire"; at: number }
  | { type: "reset" };

function made(live: LiveCompaction, origin: LiveOrigin, at: number): LiveState {
  return { live, origin, at, quiet: 0, endedAt: 0 };
}

export function reduceLiveCompaction(state: LiveState, action: LiveAction): LiveState {
  const { live } = state;
  switch (action.type) {
    case "send":
      // One that is already shown is the compaction the command joined: its end is what ends it, not this send.
      return live ? state : made({ stage: "requested", requestSource: "user" }, "send", action.at);

    case "start": {
      const facts = {
        ...(action.requestSource ? { requestSource: action.requestSource } : {}),
        ...(action.autoCause ? { autoCause: action.autoCause } : {}),
      };
      if (!action.episodeId) return reduceLiveCompaction(state, { type: "compacting", at: action.at });
      // The start of the episode whose end was heard says nothing new.
      if (live && state.endedAt > 0 && live.operationId === action.episodeId) return state;
      if (!live) return made({ operationId: action.episodeId, stage: "running", ...facts }, "event", action.at);
      if (live.operationId && live.operationId !== action.episodeId) {
        // Another episode: the one on screen ended without its end being heard.
        return made({ operationId: action.episodeId, stage: "running", ...facts }, "event", action.at);
      }
      // This record's own episode, named for the first time, or heard again.
      const next: LiveCompaction = {
        operationId: action.episodeId,
        stage: "running",
        ...(live.requestSource || action.requestSource ? { requestSource: action.requestSource ?? live.requestSource } : {}),
        ...(live.autoCause || action.autoCause ? { autoCause: action.autoCause ?? live.autoCause } : {}),
      };
      const same =
        live.operationId === next.operationId &&
        live.stage === next.stage &&
        live.requestSource === next.requestSource &&
        live.autoCause === next.autoCause;
      if (same) return state.quiet === 0 ? state : { ...state, quiet: 0 };
      return { ...state, live: next, quiet: 0 };
    }

    case "compacting": {
      const episodeId = action.episodeId ?? undefined;
      if (!live) return made({ ...(episodeId ? { operationId: episodeId } : {}), stage: "running" }, "activity", action.at);
      // Another episode than the one on screen: that one ended without its end being heard, as for a start.
      if (episodeId && live.operationId && live.operationId !== episodeId) {
        return made({ operationId: episodeId, stage: "running" }, "activity", action.at);
      }
      // A compaction whose end was heard is only waiting for its entries: a reading that is a moment old does not revive it.
      if (state.endedAt > 0) return state;
      // A record that was never named learns its episode from the reading that names it.
      const named: LiveCompaction = episodeId && !live.operationId ? { ...live, operationId: episodeId } : live;
      const next: LiveCompaction = named.stage === "running" ? named : { ...named, stage: "running" };
      if (next === live && state.quiet === 0) return state;
      return { ...state, live: next, quiet: 0 };
    }

    case "quiet": {
      // A send that has announced nothing yet is ended by its own final: the chat is idle until the runtime latches it.
      if (!live || state.endedAt > 0 || (state.origin === "send" && live.stage === "requested")) return state;
      return state.quiet + 1 >= QUIET_READINGS_TO_END ? IDLE_LIVE_STATE : { ...state, quiet: state.quiet + 1 };
    }

    case "end": {
      if (!live) return state;
      // Whose end it is. An episode this record has not named: a record the tab made itself waits for its own
      // episode's end, which the start names first; one made from activity names none, and the end that comes is its.
      const mine = live.operationId ? live.operationId === action.episodeId : state.origin !== "send";
      if (!mine) return state;
      // A compaction that did nothing leaves nothing to wait for. One that was made has entries on the way, which the
      // card stays for (see LIVE_COMPACTION_SETTLE_MS); they end it, or the settle time does.
      if (!action.completed) return IDLE_LIVE_STATE;
      return state.endedAt > 0 ? state : { ...state, endedAt: action.at };
    }

    case "durable":
      return IDLE_LIVE_STATE;

    case "stopped":
      // Only a record the activity or a frame made and no start named: the run it was in has stopped, so it is over.
      // A named episode has its own end, and a request this tab sent has its send's.
      return live && state.origin === "activity" && !live.operationId ? IDLE_LIVE_STATE : state;

    case "settled":
      if (!live || state.origin !== "send") return state;
      // The long wait ending says nothing about the compaction, which can take longer: only a request that never
      // announced anything is let go.
      if (action.outcome === "timeout" && live.stage !== "requested") return state;
      return IDLE_LIVE_STATE;

    case "expire":
      if (!live) return state;
      if (state.endedAt > 0 && action.at - state.endedAt > LIVE_COMPACTION_SETTLE_MS) return IDLE_LIVE_STATE;
      return action.at - state.at > LIVE_COMPACTION_CAP_MS ? IDLE_LIVE_STATE : state;

    case "reset":
      return state.live === null ? state : IDLE_LIVE_STATE;
  }
}

/** The compaction entries' states that end an episode. */
const TERMINAL_STATES: ReadonlySet<string> = new Set(["completed", "failed", "cancelled", "skipped"]);

/**
 * Whether an episode has ended: its LAST state is a terminal one. A terminal entry among others is not its end: the
 * compact-only store can write `skipped` under the request's id and the separate compactor then carries on under that
 * same id (`running`, then `completed`), so the first terminal state read says nothing of the compaction being over.
 */
const episodeEnded = (edges: readonly TranscriptCompactionEdge[]): boolean =>
  edges.length > 0 && TERMINAL_STATES.has(edges[edges.length - 1].state);

/**
 * Whether the transcript holds a compaction that has ended and is the record's own, by position and not by id (the id the
 * entries carry may not be the record's, for a runtime that announced one and wrote another). It is the record's own when it
 * began after the record did, which is when none of its entries stood in the transcript at the position the record began at:
 * an earlier compaction whose last entry was only read late has entries from before, and is not it. The one exception is a
 * record made from the chat's activity (a tab opened in the middle of a compaction): the compaction already under way in
 * the history it came with, last read as open, is the one it stands for.
 */
export function compactionSupersedes(
  episodes: ReadonlyArray<{ edges: readonly TranscriptCompactionEdge[] }>,
  baseline: number,
  origin: LiveOrigin,
): boolean {
  return episodes.some(({ edges }) => {
    if (!episodeEnded(edges)) return false;
    const before = edges.filter((edge) => edge.seq <= baseline);
    if (before.length === 0) return true;
    return origin === "activity" && !TERMINAL_STATES.has(before[before.length - 1].state);
  });
}

/** What the chat's activity says of a compaction: whether one is under way and, when the runtime says, which. */
export type CompactingReading = { compacting: boolean; episodeId: string | null };

/** Reads the compaction part of an activity record, which the history snapshot, a push and `chat.activity` all carry. */
export function readCompactingActivity(activity: Record<string, unknown> | null | undefined): CompactingReading {
  const id = activity?.compactionEpisodeId;
  return {
    compacting: activity?.compacting === true,
    episodeId: typeof id === "string" && id.trim() ? id.trim() : null,
  };
}

/** The chat's activity, for the two quiet readings; null when it cannot be read. */
async function readCompacting(gateway: GatewayClient, sessionKey: string): Promise<CompactingReading | null> {
  try {
    const response = await gateway.request("chat.activity", { sessionKey });
    if (!response.ok) return null;
    const payload = (response.payload ?? {}) as Record<string, unknown>;
    const activity = (payload.sessionActivity ?? payload.activity ?? payload) as Record<string, unknown>;
    return readCompactingActivity(activity);
  } catch {
    return null;
  }
}

const textOf = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);

/**
 * The live compaction of one chat, and the signals that feed it. `messages` are the durable rows,
 * which say when an entry of the record's episode has landed.
 */
export function useLiveCompaction(params: {
  gateway: GatewayClient;
  sessionKey: string | null | undefined;
  messages: readonly RawChatMessage[];
}) {
  const { gateway, sessionKey, messages } = params;
  const [state, dispatch] = useReducer(reduceLiveCompaction, IDLE_LIVE_STATE);
  const live = state.live;

  /** The record, once the card has waited out its hold. The record alone is what the rest of the chat stands down for. */
  const [cardShown, setCardShown] = useState(false);
  const hasRecord = live !== null;
  useEffect(() => {
    if (!hasRecord) {
      setCardShown(false);
      return;
    }
    const timer = setTimeout(() => setCardShown(true), LIVE_COMPACTION_HOLD_MS);
    return () => clearTimeout(timer);
  }, [hasRecord]);

  // A chat switch starts again: nothing of the last chat's compaction is this one's.
  useEffect(() => {
    dispatch({ type: "reset" });
    return () => dispatch({ type: "reset" });
  }, [sessionKey]);

  // The absolute cap.
  useEffect(() => {
    if (!hasRecord) return;
    const remaining = Math.max(0, LIVE_COMPACTION_CAP_MS - (Date.now() - state.at));
    const timer = setTimeout(() => dispatch({ type: "expire", at: Date.now() }), remaining + 1);
    return () => clearTimeout(timer);
  }, [hasRecord, state.at]);

  // A compaction that was made has ended, and its card waits for its entries: they end it, or this does.
  const endedAt = state.endedAt;
  useEffect(() => {
    if (!endedAt) return;
    const timer = setTimeout(() => dispatch({ type: "expire", at: Date.now() }), LIVE_COMPACTION_SETTLE_MS + 1);
    return () => clearTimeout(timer);
  }, [endedAt]);

  // The chat's own state, read now and then, as the end event's backstop. A request this tab sent that the runtime has
  // not announced is left to its send.
  const polling = live !== null && state.endedAt === 0 && (state.origin !== "send" || live.stage === "running");
  const pollGenRef = useRef(0);
  useEffect(() => {
    pollGenRef.current += 1;
    return () => {
      pollGenRef.current += 1;
    };
  }, [polling, gateway, sessionKey]);

  useVisiblePolling(
    () => {
      if (!sessionKey) return;
      const gen = pollGenRef.current;
      void readCompacting(gateway, sessionKey).then((reading) => {
        if (pollGenRef.current !== gen || reading === null) return;
        dispatch(
          reading.compacting
            ? { type: "compacting", at: Date.now(), episodeId: reading.episodeId }
            : { type: "quiet" },
        );
      });
    },
    polling && Boolean(sessionKey),
    LIVE_COMPACTION_POLL_MS,
  );

  // Where the transcript stood when the record began, so the entries written since are known as this compaction's
  // whatever id they carry. Taken in the render the record first shows in, which holds the history that came with it
  // (the sync sets both together); a transcript that has not loaded yet has none to take, and is taken at its first
  // read, so the older compactions it holds are not mistaken for newer ones.
  const baselineRef = useRef<number | null>(null);
  const newestSeq = useMemo(() => (hasRecord ? maxTranscriptSeqOf(messages) : 0), [hasRecord, messages]);
  if (!hasRecord) baselineRef.current = null;
  else if (baselineRef.current === null && newestSeq > 0) baselineRef.current = newestSeq;
  const baseline = baselineRef.current;

  // A compaction in the transcript that began after the record did and has ended is the record's own end, whatever id its
  // entries carry (see `compactionSupersedes`): the entries of one compaction are under the id the runtime announced for
  // it since runtime commit 9e3c3dfc61, before that they could carry another, and a chat compacts once at a time. Read in
  // the render, not after it, so the card is never drawn for a render beside the entries that replace it.
  const origin = state.origin;
  const superseded = useMemo(
    () => hasRecord && baseline !== null && compactionSupersedes(compactionEpisodesInTail(messages), baseline, origin),
    [hasRecord, baseline, messages, origin],
  );

  // A durable entry of the episode that ends it hands over to the entries, which draw the card from then on. The episode
  // has ended when its last state is a terminal one, not when one of its states is.
  const operationId = live?.operationId;
  useEffect(() => {
    if (superseded) {
      dispatch({ type: "durable" });
      return;
    }
    if (!operationId) return;
    const states = compactionEdgeStatesFor(messages, operationId);
    if (states.length > 0 && TERMINAL_STATES.has(states[states.length - 1])) {
      dispatch({ type: "durable" });
    }
  }, [messages, operationId, superseded]);

  /** This tab's own `/compact` was sent. */
  const begin = useCallback(() => dispatch({ type: "send", at: Date.now() }), []);
  /** The send came back. */
  const settle = useCallback(
    (outcome: "final" | "error" | "timeout") => dispatch({ type: "settled", outcome }),
    [],
  );
  /** `chat.compaction.start`'s payload. */
  const onStart = useCallback((payload: Record<string, unknown> | undefined) => {
    const requestSource = isCompactionRequestSource(payload?.requestSource) ? payload.requestSource : undefined;
    const autoCause = isCompactionAutoCause(payload?.autoCause) ? payload.autoCause : undefined;
    dispatch({
      type: "start",
      at: Date.now(),
      episodeId: textOf(payload?.episodeId),
      ...(requestSource ? { requestSource } : {}),
      ...(autoCause ? { autoCause } : {}),
    });
  }, []);
  /** `chat.compaction.end`'s payload. */
  const onEnd = useCallback((payload: Record<string, unknown> | undefined) => {
    dispatch({
      type: "end",
      at: Date.now(),
      episodeId: textOf(payload?.episodeId),
      completed: payload?.completed === true,
    });
  }, []);
  /** A compacting frame, or the chat's activity saying a compaction is under way, and which one when it says. */
  const onCompacting = useCallback(
    (episodeId?: string | null) => dispatch({ type: "compacting", at: Date.now(), episodeId: textOf(episodeId) }),
    [],
  );
  /** A compacting frame ended, or the run it was in stopped. */
  const onStopped = useCallback(() => dispatch({ type: "stopped" }), []);

  // Read by handlers that cannot wait for a render.
  const recordRef = useRef<LiveCompaction | null>(null);
  recordRef.current = live;

  return {
    /**
     * A compaction is live: the chat stands down its working state for it, and the composer's Stop reads it. This is the
     * chat's only "compacting" flag, so it is false the moment the record is: once it has ended, while its card waits for
     * its entries, and once its entries have ended it.
     */
    compacting: live !== null && state.endedAt === 0 && !superseded,
    /** The record, until it is cleared. */
    live,
    /** The record the thread draws as a card, once it has waited out its hold and until its entries have ended it. */
    card: cardShown && !superseded ? live : null,
    recordRef,
    begin,
    settle,
    onStart,
    onEnd,
    onCompacting,
    onStopped,
  };
}
