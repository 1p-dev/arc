import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import type { GatewayClient } from "@/gateway/client";
import {
  isCompactionAutoCause,
  isCompactionRequestSource,
  type CompactionAutoCause,
  type CompactionRequestSource,
  type LiveCompaction,
} from "@/lib/compaction-episode";
import { compactionEdgeStatesFor, type RawChatMessage } from "@/lib/message-converter";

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
 *   activity saying it is compacting (a tab opened in the middle of one).
 * - It is cleared by the end of its episode, whatever the outcome; by the send's final or error;
 *   by a durable entry of its episode that ends it; by a chat switch; by two quiet readings of
 *   the chat's activity in a row (the rule "Compact now" uses, since the activity reads "not
 *   compacting" a little before the end reaches the tab); and by an absolute cap above the
 *   runtime's own limits (15 minutes for the in-flight mark, 10 for a run that only compacts).
 * - The card is held back about 400 ms, so a compaction that is skipped at once (a chat with
 *   nothing to compact) never flashes one.
 *
 * `reduceLiveCompaction` is the pure part, so every order the signals can come in is tested.
 */

/** How long the card waits before it shows, so an instant skip does not flash it. */
export const LIVE_COMPACTION_HOLD_MS = 400;
/** The longest a live record stands, above the runtime's 15 minute in-flight mark and 10 minute compact-only run. */
export const LIVE_COMPACTION_CAP_MS = 16 * 60_000;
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
  /** A compacting frame, or an activity reading that says a compaction is under way. */
  | { type: "compacting"; at: number }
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

    case "compacting":
      if (!live) return made({ stage: "running" }, "activity", action.at);
      // A compaction whose end was heard is only waiting for its entries: a reading that is a moment old does not revive it.
      if (state.endedAt > 0) return state;
      if (live.stage === "running" && state.quiet === 0) return state;
      return { ...state, live: live.stage === "running" ? live : { ...live, stage: "running" }, quiet: 0 };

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

/** The chat's activity, for the two quiet readings; null when it cannot be read. */
async function readCompacting(gateway: GatewayClient, sessionKey: string): Promise<boolean | null> {
  try {
    const response = await gateway.request("chat.activity", { sessionKey });
    if (!response.ok) return null;
    const payload = (response.payload ?? {}) as Record<string, unknown>;
    const activity = (payload.sessionActivity ?? payload.activity ?? payload) as Record<string, unknown>;
    return activity.compacting === true;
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
  useEffect(() => {
    if (!polling || !sessionKey) return;
    let alive = true;
    const timer = setInterval(() => {
      void readCompacting(gateway, sessionKey).then((compacting) => {
        if (!alive || compacting === null) return;
        dispatch(compacting ? { type: "compacting", at: Date.now() } : { type: "quiet" });
      });
    }, LIVE_COMPACTION_POLL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [polling, gateway, sessionKey]);

  // A durable entry of the episode that ends it hands over to the entries, which draw the card from then on.
  const operationId = live?.operationId;
  useEffect(() => {
    if (!operationId) return;
    if (compactionEdgeStatesFor(messages, operationId).some((edge) => TERMINAL_STATES.has(edge))) {
      dispatch({ type: "durable" });
    }
  }, [messages, operationId]);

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
  /** A compacting frame, or the chat's activity saying a compaction is under way. */
  const onCompacting = useCallback(() => dispatch({ type: "compacting", at: Date.now() }), []);
  /** A compacting frame ended, or the run it was in stopped. */
  const onStopped = useCallback(() => dispatch({ type: "stopped" }), []);

  // Read by handlers that cannot wait for a render.
  const recordRef = useRef<LiveCompaction | null>(null);
  recordRef.current = live;

  return {
    /** A compaction is live: the chat stands down its working state for it. False once it has ended, while its card waits for its entries. */
    compacting: live !== null && state.endedAt === 0,
    /** The record, until it is cleared. */
    live,
    /** The record the thread draws as a card, once it has waited out its hold. */
    card: cardShown ? live : null,
    recordRef,
    begin,
    settle,
    onStart,
    onEnd,
    onCompacting,
    onStopped,
  };
}
