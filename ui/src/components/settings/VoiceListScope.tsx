import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { ListScopeNote } from "@/components/settings/ListScopeNote";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { voiceProviderLabel } from "@/lib/voice-providers";
import { useAgentList } from "@/monitors/hooks";
import { settingsSubTabPath } from "@/pages/agents/agent-settings-tabs";

/**
 * What an agent's voice takes, and the level that decides it, as `voice.config.get` with `route` answers it (the
 * voice resolver's explain, runtime/src/voice/resolver/explain.ts). Only the parts the Voice Models tabs read.
 */
export type AgentVoiceRoute = {
  call: {
    decidedBy: string;
    listensWith?: { provider?: string; model?: string; decidedBy?: string };
    speaksWith: { provider?: string; model?: string; voice?: string; decidedBy?: string };
    /** Present when the call runs realtime, on one speech-to-speech model; `decidedBy` `agent` is its Realtime with. */
    realtime?: { provider: string; model?: string; voice?: string };
  };
  speech: { decidedBy: string; provider?: string };
  /**
   * Each function's answer; a call that would not start carries its refusal, and a realtime call's conversing step
   * what it passed by (the provider its Realtime with names, when that cannot serve).
   */
  answers?: {
    call?: { refusal?: { message: string }; steps?: Array<{ step: string; passedBy?: { key: string; why: string }[] }> };
  };
};

/** Reads each agent's route; a failed read leaves that agent out. */
function readRoutes(gw: ReturnType<typeof useGateway>, key: string): Promise<Record<string, AgentVoiceRoute>> {
  return Promise.all(
    key.split("\n").map(async (agentId) => {
      try {
        const res = await gw.request("voice.config.get", { agentId, route: true });
        const route = res.ok ? (res.payload as { route?: AgentVoiceRoute } | undefined)?.route : undefined;
        return route ? ([[agentId, route]] as const) : [];
      } catch {
        return [];
      }
    }),
  ).then((entries) => Object.fromEntries(entries.flat()) as Record<string, AgentVoiceRoute>);
}

/** Each agent's voice route for this list of agents, read once per list; null until read. Empty: no read. */
function useReadAgentVoiceRoutes(agentIds: readonly string[]): Record<string, AgentVoiceRoute> | null {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const [routes, setRoutes] = useState<Record<string, AgentVoiceRoute> | null>(null);
  const key = agentIds.join("\n");

  useEffect(() => {
    if (status !== "connected" || !key) return;
    let live = true;
    void readRoutes(gw, key).then((read) => {
      if (live) setRoutes(read);
    });
    return () => {
      live = false;
    };
  }, [gw, key, status]);

  return routes;
}

/**
 * The routes a page reads once for all its readers (the Calls tab's Right now and agents table), so each agent's answer
 * is read once. Undefined outside a provider: a reader then reads for itself.
 */
const SharedRoutes = createContext<Record<string, AgentVoiceRoute> | null | undefined>(undefined);

/** Reads every agent's route once for the readers under it. */
export function AgentVoiceRoutesProvider({ children }: { children: ReactNode }) {
  const agents = useAgentList();
  const agentIds = useMemo(() => agents.map((agent) => agent.id), [agents]);
  const routes = useReadAgentVoiceRoutes(agentIds);
  return <SharedRoutes.Provider value={routes}>{children}</SharedRoutes.Provider>;
}

/** Each agent's voice route: the page's shared read when there is one, else its own; null until read. */
export function useAgentVoiceRoutes(agentIds: readonly string[]): Record<string, AgentVoiceRoute> | null {
  const shared = useContext(SharedRoutes);
  const own = useReadAgentVoiceRoutes(shared === undefined ? agentIds : []);
  return shared === undefined ? own : shared;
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
    if (route.call.decidedBy === "call-mode") return [{ id: agent.id, name, why: "its call mode, Realtime", fastVoice: true }];
    // Its Realtime with names the provider its realtime calls run on (2026-11-17).
    if (route.call.realtime && route.call.decidedBy === "agent") {
      return [{ id: agent.id, name, why: `its Realtime with, ${voiceProviderLabel(route.call.realtime.provider)}`, fastVoice: true }];
    }
    // The installation's call mode runs it realtime: no switch of the agent's to hand back.
    if (route.call.decidedBy === "config") return [{ id: agent.id, name, why: "the installation's call mode, realtime" }];
    if (route.call.decidedBy === "agent") {
      const provider = route.call.speaksWith.provider;
      return [{ id: agent.id, name, why: provider ? `its own voice, on ${voiceProviderLabel(provider)}` : "its own voice" }];
    }
    return [];
  });
}

/**
 * Above a Voice Models list, what it is for (Frank, 2026-11-16: he put Microsoft first on Speech and calls still spoke
 * with ElevenLabs). Speech speaks replies, narration and audio, and since voice routing phase 3 a chained call's
 * speaking too, on the first row that can serve a call; the call mode and Realtime are on Live calls.
 */
export function VoiceListScope({ tab }: { tab: "speech" }) {
  return (
    <div data-voice-list-scope={tab}>
      <ListScopeNote scope="speech">
        This list speaks spoken replies, narration and audio, and the calls of an agent with no voice of its own, on
        the first row that can serve a call (the free Microsoft voice speaks replies only). The call mode and the
        Realtime list are on{" "}
        <Link to="/admin/routing/other/voice/calls" className="font-medium text-primary hover:underline">
          Calls
        </Link>
        .
      </ListScopeNote>
    </div>
  );
}

/**
 * Under "Right now" on a Voice Models tab, the voice resolver's answer for the agents the list does not decide for:
 * each agent whose own voice, or its call mode or Realtime with on a call, decides instead, linking to its
 * voice settings, where "Follow the voice lists" hands it back.
 */
export function VoiceRightNowAgents({ tab }: { tab: "speech" | "calls" }) {
  const agents = useAgentList();
  const agentIds = useMemo(() => agents.map((agent) => agent.id), [agents]);
  const routes = useAgentVoiceRoutes(agentIds);

  const bypass = bypassing(tab, agents, routes);
  if (bypass.length === 0) return null;
  // On Calls, the lists a call reads are Speech and Listening on calls: the Live calls order there decides no call.
  const lists = tab === "speech" ? "this list for spoken replies" : "the voice lists for calls";
  return (
    <p className={tab === "calls" ? "text-sm text-muted-foreground" : "text-muted-foreground"} data-voice-list-bypass>
      {bypass.length === 1 ? "This agent does" : "These agents do"} not follow {lists}:{" "}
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
      {bypass.some((entry) => entry.fastVoice) ? ", or set its call mode or Realtime with back there" : ""}.
    </p>
  );
}
