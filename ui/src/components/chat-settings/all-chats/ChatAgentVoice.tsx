import { useId } from "react";
import { Globe, Lock, Unplug, type LucideIcon } from "lucide-react";
import { AgentVoiceEditor } from "@/components/AgentVoiceEditor";
import { SubsectionHeader } from "@/components/SectionHeader";
import { Notice, NoticeText } from "@/components/ui/notice";
import { isRemoteAgent } from "@/lib/agent-detail-policy";
import { PASSTHROUGH_AGENT_ID } from "@/lib/agent-project-policy";
import { LoadingLine } from "../LoadingLine";
import { useChatAgent } from "./useChatAgent";

/** What the part says for an agent that does not speak here, and why. */
const NOT_VOICED: Readonly<Record<"remote" | "passthrough" | "sandboxed", { icon: LucideIcon; text: string }>> = {
  remote: { icon: Globe, text: "Its voice is set on the instance it runs on." },
  passthrough: { icon: Unplug, text: "No tools: it only relays to its model, so it does not speak replies or take calls." },
  sandboxed: { icon: Lock, text: "Sandboxed: it does not speak replies or take calls." },
};

/**
 * Chat settings › All chats › Voice › Calls, "<agent>'s voice" (Frank, 2026-11-15: "can we add voice settings to the all
 * chats settings in chat modal popup - for the specific agent we're on ofc", then "make a voice menu item"). The voice
 * is the agent's, so it applies to all of that agent's chats, which is why it stands under All chats. It is the agent
 * page's own Voice section (`AgentVoiceEditor`, nested under the pane's title): the notices, Fast voice, and the
 * provider's voices to search, filter, preview and choose, saved with Save. An agent that does not speak here
 * (sandboxed, shared from another instance, passthrough) gets one line saying why, and no read of its voice.
 */
export function ChatAgentVoice({ sessionKey, agentId: givenAgentId }: { sessionKey: string | null; agentId?: string }) {
  const headingId = useId();
  const { roster, agentId, agent, name } = useChatAgent(sessionKey, givenAgentId);
  // The agent's own voice, which is who speaks on its calls and in its replies, in every chat with it.
  const title = `${name}'s voice`;
  const notVoiced = !agent
    ? null
    : isRemoteAgent(agent)
      ? "remote"
      : agent.id === PASSTHROUGH_AGENT_ID
        ? "passthrough"
        : agent.sandbox
          ? "sandboxed"
          : null;

  // The tab holds the call voice and what a call uses now; every use's answer stays on the agent's page.
  if (roster && !notVoiced)
    return <AgentVoiceEditor key={agentId} agentId={agentId} title={title} nested showAnswers={false} />;

  return (
    <section aria-labelledby={headingId} data-chat-agent-voice className="space-y-3">
      <SubsectionHeader headingId={headingId} title={title} />
      {!roster ? <LoadingLine>Loading the voice settings…</LoadingLine> : notVoiced ? <NotVoiced kind={notVoiced} /> : null}
    </section>
  );
}

function NotVoiced({ kind }: { kind: keyof typeof NOT_VOICED }) {
  const { icon: Icon, text } = NOT_VOICED[kind];
  return (
    <Notice data-voice-not-voiced={kind}>
      <Icon aria-hidden="true" />
      <NoticeText>{text}</NoticeText>
    </Notice>
  );
}
