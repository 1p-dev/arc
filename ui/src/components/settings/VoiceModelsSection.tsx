import type { ModelPurposes, PurposeListRow } from "@/gateway/modelPurposesApi";
import { useRowAccountTests } from "@/components/account-test/useRowAccountTests";
import { KindLists } from "@/components/settings/model-lists/KindLists";
import { ListScopeNote } from "@/components/settings/ListScopeNote";
import { VoiceModelButton } from "@/components/settings/model-lists/VoiceModelButton";
import { VoiceUsedFor } from "@/components/settings/model-lists/VoiceUses";
import type { VoiceSubTab } from "@/components/settings/voice-tabs";
import { LiveCallSpeechNotes, PerProviderPicks, SavedPickNotes } from "@/components/settings/voice-model-picks";
import { VoiceListScope, VoiceRightNowAgents } from "@/components/settings/VoiceListScope";
import { providerFor, useVoiceModels, type VoicePurpose } from "@/components/settings/voice-model-state";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { Notice, NoticeText } from "@/components/ui/notice";

// Admin > Voice Models: a tab for each kind of voice use (the routing experience,
// section 05, frame 5), each on the routing list with "Right now" at its top:
// - Speech: the providers spoken replies, narration and `audio_say` choose by
//   (kind `spoken-replies`), the free Microsoft voice a row like the others, with
//   the model each provider speaks with on its row, and narration's model under
//   the list;
// - Transcription: the models voice notes, recordings and attachments are
//   transcribed with (kind `transcription`);
// - Live calls: the providers a call for an agent with no voice of its own starts
//   on (kind `live-voice`, bound: a call never switches), with the models each
//   listens and speaks with on its row, and Fast voice under the list. A call
//   speaks with the provider's one voice model, the same pick as on Speech,
//   when it can stream it; Speaks with shows the model a call really speaks
//   with, offers only those, and both tabs say when the voice model is for
//   spoken replies only (ElevenLabs' Eleven v4, until the connected voice-bot
//   speaks Text to Dialogue: the runtime's mark follows the voice-bot).
// Rows, places and order are the runtime's (`models.purposes`); a drag writes the
// order and a move across the line one switch (`KindLists`). A model on a row is
// one pick per provider, `agents.defaults.voiceModels.{speech, narration,
// realtimeTranscription, realtimeVoice}[provider]`; picking the catalogue's
// default clears it. An agent's own voice setting wins over all of these, and
// "Right now" on Speech and Live calls names the agents it does: the voice
// resolver's answer for each agent (VoiceRightNowAgents).

const VOICE_ASSIST_DEF = defineAssist({
  id: "settings-voice",
  title: "Voice Models",
  coverage: {
    level: "partial",
    notes:
      "The assistant speaks, transcribes and sets an agent's own voice with its tools; choosing the installation's " +
      "voice models on this tab is the operator's pick (config settings). An agent's own voice setting wins.",
  },
  summary:
    "Admin → Voice Models: a tab for each kind of voice use. Speech: the providers that speak replies, in the order " +
    "they are tried, the model each speaks with on its row, and narration's model under the list. Transcription: the " +
    "models that turn voice notes and recordings into text, in order. Live calls: the providers a call starts on, in " +
    "order, the models each listens and speaks with on its row, and Fast voice under the list. Each tab says what " +
    "answers right now, and each row what it is used for (spoken replies, voice notes, calls listening or speaking, " +
    "Fast voice); a model nothing can use from a tab is not on it. A provider that was never connected has no row; " +
    "one whose account cannot serve is greyed " +
    "with the fix. Fast voice stays each agent's own switch, off by default.",
  skills: ["ui-voice"],
  panel: {
    autoOpen: true,
    title: "Voice Models",
    placeholder: "Ask about voice models…",
    greeting: "I can explain which models your agents speak and listen with, and how to change one.",
  },
  prompts: [
    {
      id: "explain-voice-models",
      label: "Explain my voice models",
      prompt:
        "Explain the voice models on my installation: which model speaks my agents' replies, which transcribes, " +
        "what Fast voice is, and where an agent's own voice setting wins.",
    },
  ],
});

type VoiceState = ReturnType<typeof useVoiceModels>;

/** A model button on a list's row, for the row's provider; `liveCalls` for the speech model a call speaks with. */
function rowModel(state: VoiceState, purpose: VoicePurpose, label: string, liveCalls?: boolean) {
  return (row: { provider: string; name: string }) => {
    const provider = providerFor(state.purposes?.purposes[purpose], row.provider);
    return provider ? (
      <VoiceModelButton
        label={label}
        providerName={row.name}
        provider={provider}
        saving={state.saving !== null}
        liveCalls={liveCalls}
        onPick={(choice) => state.pick(purpose, provider, choice)}
      />
    ) : null;
  };
}

function lists(purposes: ModelPurposes | null, tab: Exclude<VoiceSubTab, "health">) {
  if (tab === "calls") return purposes?.liveVoice?.lists;
  return tab === "speech" ? purposes?.purposes.speech?.lists : purposes?.purposes.transcription?.lists;
}

/** The open voice tab's list. The page (`pages/admin/AdminVoice.tsx`) owns the strip and the header. */
export function VoiceModelsSection({ tab }: { tab: Exclude<VoiceSubTab, "health"> }) {
  useAssistDefinition(VOICE_ASSIST_DEF, "tab");
  const state = useVoiceModels();
  const accountTests = useRowAccountTests();
  const { purposes, loading, error, refresh } = state;
  const answers = purposes?.purposes;
  if (error && !purposes) {
    return <p className="text-sm text-destructive">{error}</p>;
  }
  // Each row says what it is used for, then, for a row that runs on an account, its Test's answer: the Accounts
  // page's own, on the account that would serve (never a real voice).
  const common = {
    lists: lists(purposes, tab),
    loading: loading && !purposes,
    refresh,
    renderStatus: (row: PurposeListRow) => {
      const test = accountTests.status(row);
      return row.uses?.length || test ? (
        <>
          <VoiceUsedFor uses={row.uses} />
          {test}
        </>
      ) : null;
    },
  } as const;

  if (tab === "transcription") {
    return (
      <section className="space-y-6" aria-label="Transcription models">
        <ListScopeNote scope="transcription">
          Voice notes, recordings and attachments in chats follow this list. A transcriber installed on this machine,
          such as Whisper, takes Discord voice channels and the mention check on group voice notes first, and phone
          lines always listen with OpenAI.
        </ListScopeNote>
        {answers?.transcription?.custom ? (
          <Notice>
            <NoticeText>
              This installation lists command-line transcribers in its config (tools.media.audio). They run before the
              models below for Discord voice channels and the mention check on group voice notes.
            </NoticeText>
          </Notice>
        ) : null}
        <KindLists
          {...common}
          kind="transcription"
          what="the transcription models"
          use="Transcription"
          label="Transcription models"
          automaticHint="Tried in this order. The first that can serve transcribes."
          renderControls={accountTests.controls}
        />
      </section>
    );
  }

  if (tab === "calls") {
    return (
      <div className="space-y-10">
        <section className="space-y-6" aria-label="Live call providers">
          <SavedPickNotes answers={[answers?.["realtime-transcription"], answers?.["realtime-voice"]]} />
          <LiveCallSpeechNotes answer={answers?.speech} tab="calls" />
          <KindLists
            {...common}
            kind="live-voice"
            what="the live call providers"
            use="Live calls"
            label="Live call providers"
            rightNowExtra={<VoiceRightNowAgents tab="calls" />}
            automaticHint="A call starts on the first that can serve, and stays on it until it ends."
            pickedHint="Never used by itself. An agent whose own voice is on it still calls on it."
            renderControls={(row) => (
              <>
                {rowModel(state, "realtime-transcription", "Listens with")(row)}
                {rowModel(state, "speech", "Speaks with", true)(row)}
                {accountTests.controls(row)}
              </>
            )}
          />
        </section>
        <PerProviderPicks
          id="voice-fast-heading"
          title="Fast voice"
          description="The speech-to-speech model a call runs on when an agent has Fast voice switched on. It is each agent's own switch, off by default, on the agent's page; choosing a model here switches nothing on."
          label="Fast voice"
          purpose="realtime-voice"
          answer={answers?.["realtime-voice"]}
          saving={state.saving}
          onPick={state.pick}
        />
      </div>
    );
  }

  return (
    <div className="space-y-10">
      <section className="space-y-6" aria-label="Speech providers">
        <VoiceListScope tab="speech" />
        <SavedPickNotes answers={[answers?.speech, answers?.narration]} />
        <LiveCallSpeechNotes answer={answers?.speech} tab="speech" />
        <KindLists
          {...common}
          kind="spoken-replies"
          what="the speech providers"
          use="Spoken replies"
          label="Speech providers"
          rightNowExtra={<VoiceRightNowAgents tab="speech" />}
          automaticHint="Tried in this order. The first that can serve speaks, and the next one takes over when it fails, saying so."
          renderControls={(row) => (
            <>
              {rowModel(state, "speech", "Voice model")(row)}
              {accountTests.controls(row)}
            </>
          )}
        />
      </section>
      <PerProviderPicks
        id="voice-narration-heading"
        title="Narration"
        description="The model each provider narrates with when an agent reads something expressively, such as a voiceover. Narration speaks on the provider the list above puts first."
        label="Narration"
        purpose="narration"
        answer={answers?.narration}
        saving={state.saving}
        onPick={state.pick}
      />
    </div>
  );
}
