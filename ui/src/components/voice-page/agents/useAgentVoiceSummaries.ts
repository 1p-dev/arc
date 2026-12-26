import { useEffect, useState } from "react";
import { ownCallMode, type AgentVoiceConfig } from "@/components/agent-voice/useAgentVoice";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { useModelPurposes } from "@/gateway/modelPurposesApi";

/** What an agent's line in the list needs: its stored voice, and whether a call with it is a fast one now. */
export type AgentVoiceSummary = { config: AgentVoiceConfig; ownVoice: boolean; fastCalls: boolean };

type Payload = { config?: AgentVoiceConfig; ownVoice?: boolean; route?: { call?: { realtime?: unknown } } };

/**
 * How many agents the list asks about at a time. The runtime answers one request after another on the thread that serves
 * everyone, so asking for all of them at once held up the chosen agent, and the last ones ran out of time.
 */
const AT_A_TIME = 2;

/**
 * Each agent's summary, by id, as the runtime answers it (`voice.config.get`). An agent shows as soon as its own answer
 * is in, and is read again when its voice changes anywhere (`voice.config.changed`) and on a reconnect. One whose read
 * failed is null, and its line says so.
 *
 * The voice resolver's answer (`route`) costs the runtime far more than the stored settings, and here it only says
 * whether calls are fast. A call is never fast while its mode is a standard one, so it is asked only for an agent whose
 * own mode, or else the installation's, is fast: always for that agent itself, never taken from another's answer.
 */
export function useAgentVoiceSummaries(agentIds: readonly string[]): Record<string, AgentVoiceSummary | null> {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const { purposes, error: purposesError } = useModelPurposes();
  const [summaries, setSummaries] = useState<Record<string, AgentVoiceSummary | null>>({});
  const key = agentIds.join("\n");
  // Where the installation's kind of call can't be read, every agent is asked in full.
  const installationCalls = purposes ? (purposes.callMode ?? "chained") : purposesError ? "unknown" : undefined;

  useEffect(() => {
    if (status !== "connected" || !key || !installationCalls) return;
    let live = true;
    const ids = key.split("\n");
    const ask = async (agentId: string, route: boolean): Promise<Payload | null> => {
      try {
        const answer = await gateway.request("voice.config.get", { agentId, ...(route ? { route } : {}) });
        return answer.ok ? ((answer.payload ?? {}) as Payload) : null;
      } catch {
        return null;
      }
    };
    const read = async (agentId: string) => {
      const show = (summary: AgentVoiceSummary | null) => {
        if (live) setSummaries((had) => ({ ...had, [agentId]: summary }));
      };
      const inFull = installationCalls !== "chained";
      let answer = await ask(agentId, inFull);
      if (!inFull && live && answer && ownCallMode(answer.config ?? {}) === "realtime") answer = await ask(agentId, true);
      show(
        answer && {
          config: answer.config ?? {},
          ownVoice: answer.ownVoice === true,
          fastCalls: Boolean(answer.route?.call?.realtime),
        },
      );
    };
    const waiting = [...ids];
    const readWaiting = async () => {
      for (let id = waiting.shift(); live && id !== undefined; id = waiting.shift()) await read(id);
    };
    for (let reader = 0; reader < AT_A_TIME; reader += 1) void readWaiting();
    const off = gateway.on("voice.config.changed", (payload) => {
      const changed = (payload as { agentId?: string } | undefined)?.agentId;
      if (changed && ids.includes(changed)) void read(changed);
    });
    return () => {
      live = false;
      off();
    };
  }, [gateway, installationCalls, key, status]);

  return summaries;
}
