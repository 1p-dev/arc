import { useCallback, useEffect, useReducer, useRef } from "react";
import type { GatewayClient } from "@/gateway/client";
import { useGateway } from "@/gateway/hooks";
import type { OrchestrationEvent } from "@/gateway/orchestrationEvents";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import {
  compactFailedText,
  NOTHING_TO_COMPACT_TEXT,
  readCompactAnswer,
  readCompactEnd,
  readCompactStart,
  type CompactAnswer,
} from "./compact-now";
import { IDLE_COMPACT_STATE, reduceCompact, type CompactPhase } from "./compact-progress";

export type { CompactPhase };

/** How often a compaction in progress is checked against the chat's own state, in case its end event was missed. */
const BACKSTOP_MS = 10_000;

/** The chat's activity as it says whether a compaction is under way and a turn is running; null when it cannot be read. */
async function readActivity(
  gateway: GatewayClient,
  sessionKey: string,
): Promise<{ compacting: boolean; active: boolean } | null> {
  try {
    const response = await gateway.request("chat.activity", { sessionKey });
    if (!response.ok) return null;
    const payload = (response.payload ?? {}) as Record<string, unknown>;
    const activity = (payload.sessionActivity ?? payload.activity ?? payload) as Record<string, unknown>;
    return { compacting: activity.compacting === true, active: activity.active === true };
  } catch {
    return null;
  }
}

/**
 * "Compact now" and the compaction in progress, whoever started it.
 *
 * `chat.compact` answers as soon as the request is placed (a new episode latched,
 * an episode already under way joined, a running turn that will compact at its next
 * safe point, or a chat with no transcript yet, which latches nothing), and never
 * says how it ends. The chat says that itself: `chat.compaction.start` when an
 * episode latches, whatever the source, and one `chat.compaction.end` for it with
 * `{ sessionKey, episodeId, completed, benign?, reason? }`, which also covers a
 * skip, a failure and a run that made nothing. Both carry the chat's key as the
 * entity and in the payload. The tab shows the compaction from the answer or from
 * the start event until its end, and for a press says "nothing to compact" or
 * "could not be compacted" from the end's own `completed` and `benign` (or a needless-skip reason, `readCompactEnd`), worded by
 * its `reason` when that is a refusal no retry changes (`compactFailedText`). An
 * end belongs to one episode, so one for another is ignored (`compact-progress.ts`
 * holds the rules). A compaction the trigger, idle or an agent started shows the
 * same way. After `joined_turn` the tab waits for a start for this chat.
 * `chat.activity` every ten seconds is only a backstop for a missed end, and it
 * finishes a compaction only after two quiet readings in a row, since it reads
 * "not compacting" a little before the end reaches the tab. A compaction already
 * under way when the tab opens is read from it too.
 *
 * `onEnded` runs when a compaction ends, so the list of past compactions can read
 * the row it added.
 */
export function useCompactNow(sessionKey: string, onEnded: () => void) {
  const gateway = useGateway();
  const [state, dispatch] = useReducer(reduceCompact, IDLE_COMPACT_STATE);
  const alive = useRef(true);
  const phaseRef = useRef<CompactPhase>("idle");
  phaseRef.current = state.phase;
  // A press is answered before the screen has drawn "asking", so a second one in the same moment is refused here.
  const pressing = useRef(false);
  const onEndedRef = useRef(onEnded);
  onEndedRef.current = onEnded;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // The list of past compactions reads again each time one ends.
  const endedSeen = useRef(0);
  useEffect(() => {
    if (state.ended === endedSeen.current) return;
    endedSeen.current = state.ended;
    onEndedRef.current();
  }, [state.ended]);

  // A compaction already under way when the tab opens.
  useEffect(() => {
    void readActivity(gateway, sessionKey).then((activity) => {
      if (alive.current && activity?.compacting) dispatch({ type: "under_way" });
    });
  }, [gateway, sessionKey]);

  useOrchestrationEvents(
    useCallback(
      (event: OrchestrationEvent) => {
        // The events carry the chat's canonical key as the entity and in the payload.
        if (event.entityId !== sessionKey && event.payload?.sessionKey !== sessionKey) return;
        if (event.type === "chat.compaction.start") {
          dispatch({ type: "started", episodeId: readCompactStart(event.payload) });
        } else if (event.type === "chat.compaction.end") {
          dispatch({ type: "ended", end: readCompactEnd(event.payload) });
        }
      },
      [sessionKey],
    ),
  );

  useEffect(() => {
    if (state.phase === "idle" || state.phase === "asking") return;
    const timer = setInterval(() => {
      void readActivity(gateway, sessionKey).then((activity) => {
        if (!alive.current || !activity) return;
        dispatch({ type: "activity", compacting: activity.compacting, turnRunning: activity.active });
      });
    }, BACKSTOP_MS);
    return () => clearInterval(timer);
  }, [state.phase, gateway, sessionKey]);

  const press = useCallback(async () => {
    if (phaseRef.current !== "idle" || pressing.current) return;
    pressing.current = true;
    dispatch({ type: "press" });
    let answer: CompactAnswer;
    try {
      const response = await gateway.request("chat.compact", { sessionKey });
      answer = response.ok ? readCompactAnswer(response.payload) : { kind: "failed" };
    } catch {
      answer = { kind: "failed" };
    }
    pressing.current = false;
    if (alive.current) dispatch({ type: "answer", answer });
  }, [gateway, sessionKey]);

  const notice =
    state.notice === "nothing"
      ? NOTHING_TO_COMPACT_TEXT
      : state.notice === "failed"
        ? compactFailedText(state.noticeReason)
        : null;
  return { phase: state.phase, notice, press };
}
