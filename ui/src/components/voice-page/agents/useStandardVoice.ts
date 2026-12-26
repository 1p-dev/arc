import { useEffect, useState } from "react";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";

/** What an agent on the standard voice speaks with now: its replies' service and voice, and its standard calls' service. */
export type StandardVoice = { provider?: string; voice?: string; callsSpeakOn?: string };

type Route = {
  speech?: { decidedBy?: string; provider?: string; voice?: string };
  call?: { speaksWith?: { provider?: string; decidedBy?: string }; realtime?: unknown };
};

/**
 * The standard voice, from the voice resolver's answer for an agent that uses it (`voice.config.get` with `route`): the
 * runtime answers per agent, so agents are asked in turn until one's replies, and one's standard calls, follow the
 * installation's order. Empty until read, and when every agent has a voice of its own. `revision` asks again. `until`
 * says what ends the asking: both answers, or the replies' alone where nothing says what calls speak on.
 */
export function useStandardVoice(
  agentIds: readonly string[],
  revision: string,
  until: "replies" | "replies-and-calls" = "replies-and-calls",
): StandardVoice {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const [standard, setStandard] = useState<StandardVoice>({});
  const key = agentIds.join("\n");

  useEffect(() => {
    if (status !== "connected" || !key) return;
    let live = true;
    const read = async () => {
      const found: StandardVoice = {};
      for (const agentId of key.split("\n")) {
        let route: Route | undefined;
        try {
          const answer = await gateway.request("voice.config.get", { agentId, route: true });
          route = answer.ok ? (answer.payload as { route?: Route } | undefined)?.route : undefined;
        } catch {
          // The next agent may answer.
        }
        if (!live) return;
        if (!found.provider && route?.speech?.decidedBy === "list" && route.speech.provider) {
          found.provider = route.speech.provider;
          found.voice = route.speech.voice;
        }
        const speaks = route?.call?.realtime ? undefined : route?.call?.speaksWith;
        if (!found.callsSpeakOn && speaks?.decidedBy === "list") found.callsSpeakOn = speaks.provider;
        if (found.provider && (found.callsSpeakOn || until === "replies")) break;
      }
      setStandard(found);
    };
    void read();
    return () => {
      live = false;
    };
  }, [gateway, key, revision, status, until]);

  return standard;
}
