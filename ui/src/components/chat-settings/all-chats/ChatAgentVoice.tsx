import { useId } from "react";
import { Link as RouterLink } from "react-router-dom";
import { ChevronRight, Globe, Loader2, Lock, Unplug, type LucideIcon } from "lucide-react";
import { SECTION_LIST_CLASS, SubsectionHeader } from "@/components/SectionHeader";
import { Notice, NoticeText } from "@/components/ui/notice";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select";
import { AgentVoiceNotices, VoiceProviderNotConnected } from "@/components/agent-voice/AgentVoiceNotices";
import { CurrentVoice } from "@/components/agent-voice/CurrentVoice";
import { FastVoiceSetting } from "@/components/agent-voice/FastVoiceSetting";
import { useAgentVoice, type AgentVoice } from "@/components/agent-voice/useAgentVoice";
import type { VoiceProviderVoiceRecord } from "@/gateway/voiceSettingsApi";
import { isRemoteAgent } from "@/lib/agent-detail-policy";
import { PASSTHROUGH_AGENT_ID } from "@/lib/agent-project-policy";
import { settingsSubTabPath } from "@/pages/agents/agent-settings-tabs";
import { ChatWideSettingRow } from "./ChatWideSettingRow";
import { useChatAgent } from "./useChatAgent";

/** What the part says for an agent that does not speak here, and why. */
const NOT_VOICED: Readonly<Record<"remote" | "passthrough" | "sandboxed", { icon: LucideIcon; text: string }>> = {
  remote: { icon: Globe, text: "Its voice is set on the instance it runs on." },
  passthrough: { icon: Unplug, text: "No tools: it only relays to its model, so it does not speak replies or take calls." },
  sandboxed: { icon: Lock, text: "Sandboxed: it does not speak replies or take calls." },
};

/** "Premade", "Professional": a voice group's label, as the agent page's list heads it. */
const labelCase = (text: string) => text.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

function groupByCategory(voices: readonly VoiceProviderVoiceRecord[]): Array<[string, VoiceProviderVoiceRecord[]]> {
  const groups = new Map<string, VoiceProviderVoiceRecord[]>();
  for (const voice of voices) {
    const category = voice.category ?? "other";
    groups.set(category, [...(groups.get(category) ?? []), voice]);
  }
  return [...groups.entries()];
}

/**
 * Chat settings › All chats › Messages › Voice for <agent> (Frank, 2026-11-15: "can we add voice settings to the all
 * chats settings in chat modal popup - for the specific agent we're on ofc"). The voice is the agent's, so it applies
 * to all of that agent's chats, which is why it stands under All chats. It reads and writes the agent page's own
 * voice (`useAgentVoice`: `voice.config.get` and `voice.config.set`) and draws its pieces (`FastVoiceSetting`,
 * `AgentVoiceNotices`, `CurrentVoice`): the voice, chosen from the provider's list and saved at once, and Fast voice.
 * Previews, search and the filters stay on the agent's Voice section, which the link at the foot opens. There is no
 * default voice for all agents to set here: an agent with no voice of its own speaks with its provider's default.
 */
export function ChatAgentVoice({ sessionKey, agentId: givenAgentId }: { sessionKey: string | null; agentId?: string }) {
  const headingId = useId();
  const { roster, agentId, agent, name } = useChatAgent(sessionKey, givenAgentId);
  const notVoiced = !agent
    ? null
    : isRemoteAgent(agent)
      ? "remote"
      : agent.id === PASSTHROUGH_AGENT_ID
        ? "passthrough"
        : agent.sandbox
          ? "sandboxed"
          : null;

  return (
    <section aria-labelledby={headingId} data-chat-agent-voice className="space-y-3">
      <SubsectionHeader
        headingId={headingId}
        title={`Voice for ${name}`}
        description={`How ${name} sounds when it speaks a reply or takes a call. It applies to all of ${name}'s chats.`}
      />
      {!roster ? (
        <Loading />
      ) : notVoiced ? (
        <NotVoiced kind={notVoiced} />
      ) : (
        <VoiceSettings key={agentId} agentId={agentId} name={name} />
      )}
    </section>
  );
}

function VoiceSettings({ agentId, name }: { agentId: string; name: string }) {
  const voice = useAgentVoice(agentId);
  if (voice.loading) return <Loading />;
  return (
    <>
      <AgentVoiceNotices voice={voice} />
      {!voice.providerConnected ? <VoiceProviderNotConnected voice={voice} /> : null}
      <div className={SECTION_LIST_CLASS}>
        <ChatWideSettingRow
          title="Voice"
          help={<CurrentVoice config={voice.config} voices={voice.voices} />}
          control={(titleId) => (voice.providerConnected ? <VoicePicker voice={voice} labelledBy={titleId} /> : null)}
        />
        <FastVoiceSetting fastVoice={voice.fastVoice} className="px-5 py-4" />
      </div>
      <RouterLink
        to={settingsSubTabPath(agentId, "voice")}
        data-more-voice-settings
        className="inline-flex items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
      >
        {`More voice settings, with previews and search, on ${name}'s Voice page`}
        <ChevronRight aria-hidden="true" className="h-3.5 w-3.5" />
      </RouterLink>
    </>
  );
}

/** The provider's voices in one drop-down, by group as the agent page lists them; choosing one saves it at once. */
function VoicePicker({ voice, labelledBy }: { voice: AgentVoice; labelledBy: string }) {
  const saved = voice.config.ttsVoiceId ?? "";
  const listed = voice.voices.some((entry) => entry.voiceId === saved);
  return (
    <Select
      value={listed ? saved : ""}
      disabled={voice.saving || voice.voicesLoading || voice.voices.length === 0}
      onValueChange={(next) => {
        if (next && next !== saved) void voice.saveVoice(next);
      }}
    >
      <SelectTrigger aria-labelledby={labelledBy} data-voice-picker className="h-8 w-52 text-xs">
        <SelectValue placeholder={voice.voicesLoading ? "Loading voices…" : voice.voices.length === 0 ? "No voices" : "Choose a voice"} />
      </SelectTrigger>
      <SelectContent className="max-h-80">
        {groupByCategory(voice.voices).map(([category, voices]) => (
          <SelectGroup key={category}>
            <SelectLabel className="text-xs font-medium text-muted-foreground">{labelCase(category)}</SelectLabel>
            {voices.map((entry) => (
              <SelectItem key={entry.voiceId} value={entry.voiceId} className="text-xs">
                {entry.name}
              </SelectItem>
            ))}
          </SelectGroup>
        ))}
      </SelectContent>
    </Select>
  );
}

function Loading() {
  return (
    <Notice role="status">
      <Loader2 aria-hidden="true" className="animate-spin" />
      <NoticeText className="text-muted-foreground">Loading the voice settings…</NoticeText>
    </Notice>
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
