import { useCallback, useId, useState, type ReactNode } from "react";
import { Loader2 } from "lucide-react";
import { SectionHeader, SubsectionHeader } from "@/components/SectionHeader";
import { AgentVoiceAnswers } from "@/components/agent-voice/AgentVoiceAnswers";
import { AgentVoiceNotices } from "@/components/agent-voice/AgentVoiceNotices";
import { CurrentVoice } from "@/components/agent-voice/CurrentVoice";
import { FastVoiceSetting } from "@/components/agent-voice/FastVoiceSetting";
import { SpokenRepliesFold } from "@/components/agent-voice/SpokenRepliesFold";
import { VoicePicker } from "@/components/agent-voice/VoicePicker";
import { VoiceSourceChoice } from "@/components/agent-voice/VoiceSourceChoice";
import { useAgentVoice } from "@/components/agent-voice/useAgentVoice";

/**
 * An agent's voice, in both of its homes: the agent page's Voice section (`/agents/<id>/settings/voice`) and Chat
 * settings › All chats › Voice (`ChatAgentVoice`, Frank, 2026-11-15: "make a voice menu item"); what is read and saved
 * is `useAgentVoice`'s. On the agent page it is the page's section, an `h2` titled Voice; in the dialog, whose frame
 * titles the pane, it is a group under it (`nested`, an `h3` titled "Voice for <agent>").
 *
 * Ordered by what decides what (Frank, 2026-11-16: "it has gotten a bit messy - plus when fast voice is on then most
 * of the rest of the stuff can be hidden"): the notices, then Fast voice, which decides how calls run while it is on,
 * then where the voice comes from (its own, or the Voice Models lists), then the provider's voices (`VoicePicker`).
 * While Fast voice is on, the source and the voices decide only spoken replies outside calls, so they fold under one
 * closed row that says the current choice (`SpokenRepliesFold`, which keeps them mounted); nothing in them changes. One component in both
 * homes, rather than tabs, because the source and the voice are one setting serving calls and replies alike while
 * Fast voice is off. Last, what the agent uses now for each voice use and which level decided it (`AgentVoiceAnswers`,
 * the voice resolver's answer).
 */
export function AgentVoiceEditor({ agentId, title = "Voice", nested = false }: { agentId: string; title?: string; nested?: boolean }) {
  const headingId = useId();
  const header = (description?: ReactNode) =>
    nested ? (
      <SubsectionHeader headingId={headingId} title={title} description={description} />
    ) : (
      <SectionHeader headingId={headingId} title={title} description={description} />
    );
  const agentVoice = useAgentVoice(agentId);
  const { loading, config: serverConfig, voices } = agentVoice;

  // The voice chosen in the list, saved with Save; it follows the saved voice whenever that changes (loaded, saved).
  const savedVoiceId = serverConfig.ttsVoiceId ?? "";
  const [draftVoiceId, setDraftVoiceId] = useState<string>(savedVoiceId);
  const [draftFor, setDraftFor] = useState(savedVoiceId);
  if (draftFor !== savedVoiceId) {
    setDraftFor(savedVoiceId);
    setDraftVoiceId(savedVoiceId);
  }

  const handleSave = useCallback(async () => {
    const updated = await agentVoice.saveVoice(draftVoiceId);
    if (updated) setDraftVoiceId(updated.ttsVoiceId ?? "");
  }, [agentVoice, draftVoiceId]);

  if (loading) {
    return (
      <section aria-labelledby={headingId} data-testid="agent-voice" className="space-y-5">
        {header()}
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          Loading the voice settings…
        </div>
      </section>
    );
  }

  const fastVoiceOn = agentVoice.fastVoice.on;

  // One section on the page frame: its header, the notices and Fast voice on the page, then the voice's source and
  // the voices, whose list is the one surface. No card holds the rest.
  return (
    <section aria-labelledby={headingId} data-testid="agent-voice" data-fast-voice={fastVoiceOn ? "on" : "off"} className="space-y-6">
      {header(fastVoiceOn ? undefined : <CurrentVoice config={serverConfig} voices={voices} />)}
      <AgentVoiceNotices voice={agentVoice} />
      <FastVoiceSetting fastVoice={agentVoice.fastVoice} className="max-w-2xl" />
      <SpokenRepliesFold voice={agentVoice} folded={fastVoiceOn} unsaved={draftVoiceId !== savedVoiceId}>
        <VoiceSourceChoice voice={agentVoice} className="max-w-2xl" />
        <VoicePicker voice={agentVoice} draftVoiceId={draftVoiceId} onChoose={setDraftVoiceId} onSave={() => void handleSave()} />
      </SpokenRepliesFold>
      <AgentVoiceAnswers
        agentId={agentId}
        revision={`${serverConfig.updatedAt ?? ""}|${agentVoice.ownVoice}|${fastVoiceOn}`}
        voices={voices}
        saved={{ id: serverConfig.ttsVoiceId, name: serverConfig.ttsVoiceName }}
      />
    </section>
  );
}
