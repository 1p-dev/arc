import type { ModelPurposes, PurposeListRow, PurposeLists } from "@/gateway/modelPurposesApi";
import { useRowAccountTests } from "@/components/account-test/useRowAccountTests";
import { KindLists } from "@/components/settings/model-lists/KindLists";
import { ListScopeNote } from "@/components/settings/ListScopeNote";
import { VoiceModelButton } from "@/components/settings/model-lists/VoiceModelButton";
import { VoiceUsedFor } from "@/components/settings/model-lists/VoiceUses";
import type { VoiceSubTab } from "@/components/settings/voice-tabs";
import { LiveCallSpeechNotes, PerProviderPicks, SavedPickNotes } from "@/components/settings/voice-model-picks";
import { VoiceServicePicker } from "@/components/settings/VoiceServicePicker";
import { VoiceListScope, VoiceRightNowAgents } from "@/components/settings/VoiceListScope";
import { providerFor, useVoiceModels, type VoicePurpose } from "@/components/settings/voice-model-state";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { Notice, NoticeText } from "@/components/ui/notice";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import { SubsectionHeader } from "@/components/SectionHeader";
import { useId, type ComponentProps } from "react";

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
    "models that turn voice notes and recordings into text, in order, and Listening on calls, what a chained call " +
    "listens with. Calls: the installation's call mode, the Realtime list, the providers' switches for calls and " +
    "what each agent's calls listen, think and speak with. A chained call speaks from Speech. Each tab says what " +
    "answers right now, and each row what it is used for (spoken replies, voice notes, calls listening or speaking, " +
    "realtime calls); a model nothing can use from a tab is not on it. A provider that was never connected has no " +
    "row; one whose account cannot serve is greyed with the fix. An agent's own call mode is on its page, " +
    "Default unless chosen.",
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
        "what the call mode is, and where an agent's own voice setting wins.",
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

/**
 * A call's mode for agents with none of their own (voice routing phase 3, `agents.defaults.callMode`), and Realtime,
 * the speech-to-speech models a realtime call runs on, in order (kind `realtime`). An agent's own mode is its Fast
 * voice switch, on its page; the installation's is chained until set here.
 */
function RealtimeCalls({
  state,
  common,
}: {
  state: VoiceState;
  common: Omit<ComponentProps<typeof KindLists>, "kind" | "what" | "use" | "label">;
}) {
  const headingId = useId();
  const modeLine = useId();
  const mode = state.purposes?.callMode ?? "chained";
  return (
    <section aria-labelledby={headingId} className="space-y-4" data-voice-realtime>
      <SubsectionHeader
        headingId={headingId}
        title="Realtime"
        description="The speech-to-speech models a realtime call runs on, in the order they are tried. A call stays on its model until it ends."
      />
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2" data-voice-call-mode>
        <p id={modeLine} className="max-w-[30rem] text-xs leading-[18px] text-muted-foreground">
          Calls of an agent with no call mode of its own. An agent&apos;s own call mode, on its page, wins.
        </p>
        <SegmentedFilter<"chained" | "realtime">
          label="Call mode"
          describedBy={modeLine}
          value={mode}
          disabled={state.saving !== null}
          options={[
            { value: "chained", label: "Listen, think, speak" },
            { value: "realtime", label: "Realtime" },
          ]}
          onChange={(next) => state.setCallMode(next)}
        />
      </div>
      <KindLists
        {...common}
        lists={state.purposes?.purposes["realtime-voice"]?.lists}
        kind="realtime"
        what="the realtime models"
        use="Live calls"
        label="Realtime models"
        rightNow={false}
        automaticHint="A realtime call runs on the first that can serve."
      />
    </section>
  );
}

/**
 * Listening on calls (voice routing phase 3, kind `call-listening`): the streaming transcribers a chained call listens
 * with, each provider's pick first, for an agent with no listening of its own. Read once when a call starts. Live
 * composer dictation listens with the same list (runtime `voice/dictation/routing.ts`), so the heading names it.
 */
function CallListening({
  common,
  lists,
}: {
  common: Omit<ComponentProps<typeof KindLists>, "kind" | "what" | "use" | "label" | "lists">;
  lists: PurposeLists | undefined;
}) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="space-y-4 pt-4" data-voice-call-listening>
      <SubsectionHeader
        headingId={headingId}
        title="Listening on calls and live dictation"
        description="What a chained call listens with, for an agent with no listening of its own, and what live dictation in the chat box listens with. A call stays on it until it ends; dictation moves down the list when a provider is out of credit."
      />
      <KindLists
        {...common}
        lists={lists}
        kind="call-listening"
        what="the call transcribers"
        use="Live calls"
        label="Listening on calls"
        rightNow={false}
        automaticHint="A call listens on the first that can serve."
        pickedHint="Never used by itself. An agent that listens with it still does."
      />
    </section>
  );
}

/** The open voice tab's list. The page (`pages/admin/AdminRouting.tsx`) owns the strip and the header. */
export function VoiceModelsSection({ tab }: { tab: Exclude<VoiceSubTab, "health"> }) {
  useAssistDefinition(VOICE_ASSIST_DEF, "tab");
  const state = useVoiceModels();
  const accountTests = useRowAccountTests();
  const { purposes, loading, error, refresh } = state;
  const answers = purposes?.purposes;
  // Each row says what it is used for, then, for a row that runs on an account, its Test's answer: the Accounts
  // page's own, on the account that would serve (never a real voice).
  const common = {
    lists: lists(purposes, tab),
    loading: loading && !purposes,
    error,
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
        <VoiceServicePicker
          transcription={answers?.transcription?.lists}
          callListening={answers?.["realtime-transcription"]?.lists}
          loading={loading && !purposes}
          refresh={refresh}
        />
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
        <CallListening common={common} lists={answers?.["realtime-transcription"]?.lists} />
      </section>
    );
  }

  if (tab === "calls") {
    return (
      <div className="space-y-10">
        <section className="space-y-6" aria-label="Live call providers">
          <Notice data-voice-live-calls-retired>
            <NoticeText>
              Calls no longer follow this order. A chained call speaks from the Speech list, on the rows that can serve
              a call, and listens from Listening on calls, on the Transcription tab. A provider turned off, never used
              or always used here is still so for every step of a call.
            </NoticeText>
          </Notice>
          <SavedPickNotes answers={[answers?.["realtime-transcription"], answers?.["realtime-voice"]]} />
          <LiveCallSpeechNotes answer={answers?.speech} tab="calls" />
          {/* Its order decides no call, so it has no Right now of its own (mai roll 95); who decides instead stays. */}
          <VoiceRightNowAgents tab="calls" />
          <KindLists
            {...common}
            kind="live-voice"
            what="the live call providers"
            use="Live calls"
            label="Live call providers"
            rightNow={false}
            automaticHint="Its order decides no call now; its switches still hold for calls."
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
        <RealtimeCalls state={state} common={common} />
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
