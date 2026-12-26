import { useMemo } from "react";
import { UserRoundX } from "lucide-react";
import { Notice, NoticeText } from "@/components/ui/notice";
import { Skeleton } from "@/components/ui/skeleton";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import { filterChatCapableAgents } from "@/lib/agent-detail-policy";
import { cn } from "@/lib/utils";
import { useAgentsMonitor } from "@/monitors/hooks";
import { agentsMonitor } from "@/monitors/instances";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { ReadFailed } from "../ReadFailed";
import { AgentVoiceList } from "./AgentVoiceList";
import { AgentVoicePane } from "./AgentVoicePane";
import { notVoiced } from "./not-voiced";
import { useListBesidePane } from "./useListBesidePane";

const AGENTS_ASSIST = defineAssist({
  id: "voice-agents",
  title: "Voice",
  coverage: {
    level: "partial",
    notes:
      "The assistant can say what an agent uses and why, and set or clear its voice, its kind of call and its voice on " +
      "fast calls with the voice tool. Samples are played by the operator.",
  },
  summary:
    "Admin → Voice → Agents: every agent with its voice in a line, and the chosen agent's pane. Voice is the standard " +
    "voice or one of its own, with Change to pick another. When you call it is Same as other agents, Standard call (the " +
    "agent itself listens, thinks and speaks) or Fast call (a live model talks for it), with Voice on fast calls while " +
    "its calls are fast. Voice notes you send it says which service turns them into text, for every agent.",
  skills: ["ui-voice"],
  panel: {
    autoOpen: true,
    title: "Voice",
    placeholder: "Ask about an agent's voice…",
    greeting: "I can say what an agent sounds like and why, and change its voice or its calls for you.",
  },
  prompts: [
    {
      id: "explain-agent-voices",
      label: "Explain my agents' voices",
      prompt:
        "Explain my agents' voices: which use the standard voice, which have one of their own, and what happens when I call each of them.",
    },
  ],
});

/**
 * Voice > Agents: the agents on the left and the chosen one on the right. In a narrow window they take turns: the list,
 * then the agent the address names, with a way back.
 */
export function AgentsTab({ requestedId }: { requestedId: string | null }) {
  useAssistDefinition(AGENTS_ASSIST, "tab");
  const { data, error } = useAgentsMonitor();
  const agents = useMemo(() => filterChatCapableAgents(data?.agents ?? []), [data]);
  const showLoading = useDelayedTrue(!data && !error, LOADER_DELAY_MS);
  const besidePane = useListBesidePane();

  if (!data) {
    return error ? (
      <div className="max-w-5xl">
        <ReadFailed onRetry={() => void agentsMonitor.refresh()}>The agents could not be read.</ReadFailed>
      </div>
    ) : (
      <div aria-busy="true" className="min-h-40 max-w-5xl">
        {showLoading ? <Skeleton className="h-40 w-full rounded-xl lg:w-[280px]" /> : null}
      </div>
    );
  }

  const requested = requestedId ? agents.find((agent) => agent.id === requestedId) : undefined;
  // An address that names no agent here opens none: another agent's voice in its place would be mistaken for it.
  const missing = requestedId !== null && !requested;
  // The first agent that speaks opens by itself, and only beside the list; where the list stands alone, none is marked as
  // chosen.
  const first = agents.find((agent) => !notVoiced(agent)) ?? agents[0];
  const shown = requested ?? (missing || !besidePane ? undefined : first);

  return (
    <div className="flex max-w-5xl flex-col gap-6 lg:flex-row lg:items-start lg:gap-8">
      {missing ? (
        <Notice role="status" data-voice-agent-missing className="lg:order-last lg:min-w-0 lg:flex-1">
          <UserRoundX aria-hidden="true" />
          <NoticeText>The agent in this address isn’t here. Choose one from the list.</NoticeText>
        </Notice>
      ) : null}
      <div className={cn("w-full shrink-0 lg:w-[280px]", requested && "hidden lg:block")}>
        <AgentVoiceList agents={agents} selectedId={shown?.id} />
      </div>
      {shown ? (
        <div className="w-full min-w-0 lg:flex-1">
          <AgentVoicePane agent={shown} />
        </div>
      ) : null}
    </div>
  );
}
