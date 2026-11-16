import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { ListScopeNote } from "@/components/settings/ListScopeNote";
import { Notice, NoticeText } from "@/components/ui/notice";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { voiceProviderLabel } from "@/lib/voice-providers";
import { useAgentList } from "@/monitors/hooks";
import { settingsSubTabPath } from "@/pages/agents/agent-settings-tabs";

/**
 * What an agent's voice takes, and the level that decides it, as `voice.config.get` with `route` answers it
 * (runtime/src/voice/agent-voice-route.ts). Only the parts the Voice Models tabs read.
 */
type AgentVoiceRoute = {
  call: { decidedBy: string; speaksWith: { provider?: string } };
  speech: { decidedBy: string; provider?: string };
};

/** Each agent's voice route, read once per agent list; null until read. A failed read leaves that agent out. */
function useAgentVoiceRoutes(agentIds: readonly string[]): Record<string, AgentVoiceRoute> | null {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const [routes, setRoutes] = useState<Record<string, AgentVoiceRoute> | null>(null);
  const key = agentIds.join("\n");

  useEffect(() => {
    if (status !== "connected" || !key) return;
    let live = true;
    void Promise.all(
      key.split("\n").map(async (agentId) => {
        try {
          const res = await gw.request("voice.config.get", { agentId, route: true });
          const route = res.ok ? (res.payload as { route?: AgentVoiceRoute } | undefined)?.route : undefined;
          return route ? ([[agentId, route]] as const) : [];
        } catch {
          return [];
        }
      }),
    ).then((entries) => {
      if (live) setRoutes(Object.fromEntries(entries.flat()));
    });
    return () => {
      live = false;
    };
  }, [gw, key, status]);

  return routes;
}

type Bypass = { id: string; name: string; why: string; fastVoice?: true };

/** The agents a tab's list does not decide for, and why, in the agent list's order. */
function bypassing(
  tab: "speech" | "calls",
  agents: readonly { id: string; name?: string }[],
  routes: Record<string, AgentVoiceRoute> | null,
): Bypass[] {
  return agents.flatMap((agent) => {
    const route = routes?.[agent.id];
    const name = agent.name ?? agent.id;
    if (!route) return [];
    if (tab === "speech") {
      return route.speech.decidedBy === "agent"
        ? [{ id: agent.id, name, why: `its own voice, on ${voiceProviderLabel(route.speech.provider ?? "")}` }]
        : [];
    }
    if (route.call.decidedBy === "fast-voice") return [{ id: agent.id, name, why: "Fast voice, on OpenAI Realtime", fastVoice: true }];
    if (route.call.decidedBy === "agent") {
      const provider = route.call.speaksWith.provider;
      return [{ id: agent.id, name, why: provider ? `its own voice, on ${voiceProviderLabel(provider)}` : "its own voice" }];
    }
    return [];
  });
}

/**
 * Above a Voice Models list, what it is for and who it does not decide for (Frank, 2026-11-16: he put Microsoft first
 * on Speech and calls still spoke with ElevenLabs). Speech says it is for spoken replies and audio, not for calls, and
 * links to Live calls. Both tabs name the agents whose own voice, or Fast voice on a call, bypasses the list, each
 * linking to that agent's voice settings, where "Follow the voice lists" hands it back to the list.
 */
export function VoiceListScope({ tab }: { tab: "speech" | "calls" }) {
  const agents = useAgentList();
  const agentIds = useMemo(() => agents.map((agent) => agent.id), [agents]);
  const routes = useAgentVoiceRoutes(agentIds);
  const bypass = bypassing(tab, agents, routes);
  const use = tab === "speech" ? "spoken replies" : "calls";

  return (
    <div className="space-y-3" data-voice-list-scope={tab}>
      {tab === "speech" ? (
        <ListScopeNote scope="speech">
          This list speaks spoken replies, narration and audio. Calls do not use it: they start on the{" "}
          <Link to="/admin/voice/calls" className="font-medium text-primary hover:underline">
            Live calls
          </Link>{" "}
          list.
        </ListScopeNote>
      ) : null}
      {bypass.length > 0 ? (
        <Notice role="status" data-voice-list-bypass>
          <NoticeText>
            {bypass.length === 1 ? "This agent does" : "These agents do"} not follow this list for {use}:{" "}
            {bypass.map((entry, index) => (
              <span key={entry.id}>
                {index > 0 ? ", " : ""}
                <Link to={settingsSubTabPath(entry.id, "voice")} className="font-medium text-primary hover:underline">
                  {entry.name}
                </Link>{" "}
                ({entry.why})
              </span>
            ))}
            . To hand one back to the list, choose Follow the voice lists in its voice settings
            {bypass.some((entry) => entry.fastVoice) ? ", or switch Fast voice off there" : ""}.
          </NoticeText>
        </Notice>
      ) : null}
    </div>
  );
}
