import { useEffect, useState } from "react";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";

/**
 * One step of a voice function as the voice resolver answers it (`voice.config.get` with `route`, `answers`;
 * runtime/src/voice/resolver/answer.ts). Only what this read-out draws.
 */
export type Step = {
  step: string;
  provider?: string;
  model?: string;
  voice?: string;
  decidedBy: string;
  fixed?: boolean;
  /** The rows it passed by, and why: on a realtime call, the provider its Realtime with names when that cannot serve. */
  passedBy?: { key: string; why: string }[];
};
export type Answer = { mode?: string; steps: Step[]; refusal?: { message: string; code?: string } };
export type Answers = Partial<Record<"call" | "spoken-reply" | "audio-say" | "transcription", Answer>>;

export type VoiceAnswers = {
  /** Null until read, and when the read failed. */
  answers: Answers | null;
  failed: boolean;
  readAgain: () => void;
};

/** The agent's answers, read again whenever `revision` changes (a save), on a reconnect and when asked. */
export function useVoiceAnswers(agentId: string, revision: string): VoiceAnswers {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  // Kept with the agent they were read for, so another agent's answers never show while a read is in flight.
  const [read, setRead] = useState<{ agentId: string; answers: Answers | null } | null>(null);
  // The agent's voice changed elsewhere: read the answers again (`voice.config.changed`).
  const [changes, setChanges] = useState(0);
  useEffect(
    () =>
      gw.on("voice.config.changed", (payload) => {
        if ((payload as { agentId?: string } | undefined)?.agentId === agentId) setChanges((count) => count + 1);
      }),
    [gw, agentId],
  );
  useEffect(() => {
    if (status !== "connected") return;
    let live = true;
    gw.request("voice.config.get", { agentId, route: true })
      .then((res) => {
        const route = res.ok ? (res.payload as { route?: { answers?: Answers } } | undefined)?.route : undefined;
        if (live) setRead({ agentId, answers: route?.answers ?? null });
      })
      .catch(() => {
        if (live) setRead({ agentId, answers: null });
      });
    return () => {
      live = false;
    };
  }, [gw, agentId, revision, status, changes]);
  const mine = read?.agentId === agentId ? read : null;
  return {
    answers: mine?.answers ?? null,
    failed: mine !== null && mine.answers === null,
    readAgain: () => setChanges((count) => count + 1),
  };
}
