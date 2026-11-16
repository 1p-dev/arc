import { useCallback, useId, useState, type ReactNode } from "react";
import { Loader2 } from "lucide-react";
import { SectionHeader, SubsectionHeader } from "@/components/SectionHeader";
import { AgentVoiceAnswers, CallNow, RepliesNotSpoken } from "@/components/agent-voice/AgentVoiceAnswers";
import { useVoiceAnswers } from "@/components/agent-voice/useVoiceAnswers";
import { AgentVoiceNotices } from "@/components/agent-voice/AgentVoiceNotices";
import { CurrentVoice } from "@/components/agent-voice/CurrentVoice";
import { CallModeSetting } from "@/components/agent-voice/CallModeSetting";
import { RealtimeWithSetting } from "@/components/agent-voice/RealtimeWithSetting";
import { SpokenRepliesFold } from "@/components/agent-voice/SpokenRepliesFold";
import { VoicePicker } from "@/components/agent-voice/VoicePicker";
import { VoiceProviderChoice } from "@/components/agent-voice/VoiceProviderChoice";
import { VoiceSourceChoice } from "@/components/agent-voice/VoiceSourceChoice";
import { useAgentVoice } from "@/components/agent-voice/useAgentVoice";

/**
 * An agent's voice, in both of its homes: the agent page's Voice section (`/agents/<id>/settings/voice`) and Chat
 * settings › All chats › Voice (`ChatAgentVoice`, Frank, 2026-11-15: "make a voice menu item"); what is read and saved
 * is `useAgentVoice`'s. On the agent page it is the page's section, an `h2` titled Voice; in the dialog, whose frame
 * titles the pane, it is a group under it (`nested`, an `h3` titled "<agent>'s voice", on Chat settings' Calls tab).
 *
 * Ordered by what decides what (Frank, 2026-11-16: "it has gotten a bit messy - plus when fast voice is on then most
 * of the rest of the stuff can be hidden"): the notices, then Call mode, which decides how calls run, and under it,
 * while its calls are realtime, Realtime with, the provider and voice they run on (`RealtimeWithSetting`, 2026-11-17),
 * then where the voice comes from (its own, or the Voice Models lists), then the provider's voices (`VoicePicker`).
 * While its calls are realtime, the source and the voices fold under one closed row that says the current choice
 * (`SpokenRepliesFold`, which keeps them mounted); nothing in them changes. One component in both
 * homes, rather than tabs, because the source and the voice are one setting serving calls and replies alike while
 * calls are chained. Under Call mode, one line says what a call uses now (`CallNow`); the voices have a provider choice
 * when more than one is connected (`VoiceProviderChoice`, Frank, 2026-11-16: "how do i select grok"); last, what the
 * agent uses now for each voice use and which level decided it (`AgentVoiceAnswers`). Both read the voice resolver's
 * answer once (`useVoiceAnswers`).
 */
export function AgentVoiceEditor({
  agentId,
  title = "Voice",
  nested = false,
  showAnswers = true,
}: {
  agentId: string;
  title?: string;
  nested?: boolean;
  /** What the agent uses now for each voice use, at the foot; Chat settings' Calls tab leaves it to the agent's page. */
  showAnswers?: boolean;
}) {
  const headingId = useId();
  const header = (description?: ReactNode) =>
    nested ? (
      <SubsectionHeader headingId={headingId} title={title} description={description} />
    ) : (
      <SectionHeader headingId={headingId} title={title} description={description} />
    );
  const agentVoice = useAgentVoice(agentId);
  const { loading, config: serverConfig, voices } = agentVoice;
  // The voice resolver's answers, read again after every save: what a call uses now, and every use at the foot.
  const answers = useVoiceAnswers(
    agentId,
    `${serverConfig.updatedAt ?? ""}|${agentVoice.ownVoice}|${agentVoice.fastVoice.mode ?? "default"}|${agentVoice.realtimeWith.provider ?? ""}:${agentVoice.realtimeWith.voice ?? ""}`,
  );
  const saved = { id: serverConfig.ttsVoiceId, name: serverConfig.ttsVoiceName };

  // The voice chosen in the list, saved with Save; it follows the saved voice whenever that changes (loaded, saved).
  const savedVoiceId = serverConfig.ttsVoiceId ?? "";
  const [draftVoiceId, setDraftVoiceId] = useState<string>(savedVoiceId);
  const [draftFor, setDraftFor] = useState(savedVoiceId);
  if (draftFor !== savedVoiceId) {
    setDraftFor(savedVoiceId);
    setDraftVoiceId(savedVoiceId);
  }
  // Another provider's voices are a new list: the choice starts again there from the saved voice, which that list does
  // not hold, so nothing is chosen and there is nothing to save until a voice of it is picked.
  const shownProvider = agentVoice.provider ?? "";
  const [draftProvider, setDraftProvider] = useState(shownProvider);
  if (draftProvider !== shownProvider) {
    setDraftProvider(shownProvider);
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

  // Whether its calls run realtime now, as the voice resolver answers it: its own call mode, else the installation's,
  // and only while a Realtime row can serve. Until the answer is read, its own call mode says.
  const fastVoiceOn = answers?.call
    ? answers.call.steps.some((step) => step.step === "conversing")
    : agentVoice.fastVoice.on;
  // Chat settings' Calls tab keeps the voice's source and picker under one row; the agent's page does while its calls
  // run realtime, when the voice decides only spoken replies outside calls.
  const voiceFolded = nested || fastVoiceOn;
  // Realtime with, under Call mode, wherever its calls are realtime: its own Realtime, or Default on an installation
  // whose calls are realtime.
  const realtimeCalls = agentVoice.fastVoice.mode === "realtime" || (agentVoice.fastVoice.mode === undefined && fastVoiceOn);

  // One section on the page frame: its header, the notices and Fast voice on the page, then the voice's source and
  // the voices, whose list is the one surface. No card holds the rest.
  return (
    <section aria-labelledby={headingId} data-testid="agent-voice" data-fast-voice={fastVoiceOn ? "on" : "off"} className="space-y-6">
      {/* The voice in a line, where the fold's row does not already say it (Fast voice off on the agent's page). */}
      {header(
        voiceFolded ? undefined : (
          <CurrentVoice
            config={serverConfig}
            voices={voices}
            ownVoice={agentVoice.ownVoice}
            providerLabel={agentVoice.providerLabel}
          />
        ),
      )}
      <AgentVoiceNotices voice={agentVoice} />
      <div className="max-w-2xl space-y-2">
        <CallModeSetting fastVoice={agentVoice.fastVoice} />
        {realtimeCalls ? <RealtimeWithSetting realtimeWith={agentVoice.realtimeWith} className="pt-2" /> : null}
        <CallNow answers={answers} voices={voices} saved={saved} ownMode={agentVoice.fastVoice.mode} />
        <RepliesNotSpoken answers={answers} />
      </div>
      <SpokenRepliesFold
        voice={agentVoice}
        folded={voiceFolded}
        fastVoiceOn={fastVoiceOn}
        unsaved={draftVoiceId !== savedVoiceId}
      >
        <VoiceSourceChoice voice={agentVoice} className="max-w-2xl" />
        <VoiceProviderChoice voice={agentVoice} />
        <VoicePicker voice={agentVoice} draftVoiceId={draftVoiceId} onChoose={setDraftVoiceId} onSave={() => void handleSave()} />
      </SpokenRepliesFold>
      {showAnswers ? <AgentVoiceAnswers answers={answers} voices={voices} saved={saved} nested={nested} /> : null}
    </section>
  );
}
