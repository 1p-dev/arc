import { useCallback, useEffect, useRef, useState } from "react";
import type { GatewayClient } from "@/gateway/client";
import { useGateway } from "@/gateway/hooks";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import type { OrchestrationEvent } from "@/gateway/orchestrationEvents";
import {
  COMPACT_FAILED_TEXT,
  NOTHING_TO_COMPACT_TEXT,
  readCompactAnswer,
  type CompactAnswer,
} from "./compact-now";

export type CompactPhase = "idle" | "asking" | "running" | "waiting_for_turn";

/** How often a compaction in progress is checked against the chat's own state, in case its end was missed. */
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
 * "Compact now" and the compaction in progress, whoever started it. A press
 * calls `chat.compact`, which answers once the request is placed. The tab then
 * shows the compaction until the chat's own signal says it ended (the
 * `chat.compaction.end` event for this chat), checked against `chat.activity`
 * every few seconds as a backstop. A compaction under way when the tab opens, or
 * one the trigger or idle starts while it is open, is shown the same way. A
 * second press while one shows does nothing; with a turn running or with none,
 * the runtime makes one compaction. `onEnded` runs when one ends, so the list
 * of past compactions can read the new row.
 */
export function useCompactNow(sessionKey: string, onEnded: () => void) {
  const gateway = useGateway();
  const [phase, setPhase] = useState<CompactPhase>("idle");
  const [notice, setNotice] = useState<string | null>(null);
  const phaseRef = useRef<CompactPhase>("idle");
  const alive = useRef(true);
  const endedWhileAsking = useRef(false);
  const onEndedRef = useRef(onEnded);
  onEndedRef.current = onEnded;

  const go = useCallback((next: CompactPhase) => {
    phaseRef.current = next;
    setPhase(next);
  }, []);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // A compaction already under way when the tab opens.
  useEffect(() => {
    void readActivity(gateway, sessionKey).then((activity) => {
      if (alive.current && activity?.compacting && phaseRef.current === "idle") go("running");
    });
  }, [gateway, sessionKey, go]);

  useOrchestrationEvents(
    useCallback(
      (event: OrchestrationEvent) => {
        if (event.entityId !== sessionKey) return;
        if (event.type === "chat.compaction.start") {
          setNotice(null);
          if (phaseRef.current !== "running") go("running");
        } else if (event.type === "chat.compaction.end") {
          if (phaseRef.current === "asking") endedWhileAsking.current = true;
          setNotice(null);
          go("idle");
          onEndedRef.current();
        }
      },
      [sessionKey, go],
    ),
  );

  useEffect(() => {
    if (phase === "idle" || phase === "asking") return;
    const timer = setInterval(() => {
      void readActivity(gateway, sessionKey).then((activity) => {
        if (!alive.current || !activity || activity.compacting) return;
        // A compaction waiting for its turn has not begun: it is over only once the turn is.
        if (phase === "waiting_for_turn" && activity.active) return;
        go("idle");
        onEndedRef.current();
      });
    }, BACKSTOP_MS);
    return () => clearInterval(timer);
  }, [phase, gateway, sessionKey, go]);

  const press = useCallback(async () => {
    if (phaseRef.current !== "idle") return;
    go("asking");
    endedWhileAsking.current = false;
    setNotice(null);
    let answer: CompactAnswer;
    try {
      const response = await gateway.request("chat.compact", { sessionKey });
      answer = response.ok ? readCompactAnswer(response.payload) : { kind: "failed" };
    } catch {
      answer = { kind: "failed" };
    }
    if (!alive.current) return;
    if (answer.kind === "running") {
      // Its end can come before its answer is read: then there is nothing left to show.
      if (endedWhileAsking.current) go("idle");
      else go(answer.waitingForTurn ? "waiting_for_turn" : "running");
      return;
    }
    go("idle");
    if (answer.kind === "done") onEndedRef.current();
    else setNotice(answer.kind === "nothing" && answer.benign ? NOTHING_TO_COMPACT_TEXT : COMPACT_FAILED_TEXT);
  }, [gateway, sessionKey, go]);

  return { phase, notice, press };
}
