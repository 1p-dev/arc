import { useCallback, useMemo, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import { useGateway } from "@/gateway/hooks";
import {
  useModelPurposes,
  type PurposeAnswer,
  type PurposeProvider,
  type PurposeRow,
} from "@/gateway/modelPurposesApi";
import { ModelChoiceList } from "@/components/settings/model-lists/ModelChoiceList";
import { KindLists } from "@/components/settings/model-lists/KindLists";
import {
  choiceKey,
  patchConfig,
  purposeGroups,
  saveErrorText,
  settingProviderId,
} from "@/components/settings/model-lists/purposes";
import { voiceProviderLabel } from "@/lib/voice-providers";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { Notice, NoticeText } from "@/components/ui/notice";

// Admin > Voice Models > Models. Every list reads `models.purposes` and writes the
// setting the runtime reads:
// - spoken replies, narration, live calls and Fast voice run on the agent's
//   own voice provider, so each is one pick per provider:
//   `agents.defaults.voiceModels.{speech, narration, realtimeTranscription,
//   realtimeVoice}[provider]`. Picking the catalogue's default clears the pick,
//   so the provider follows the catalogue;
// - files (voice notes, recordings, attachments) are two lists (routable model
//   lists plan, phase 5), the one chain every transcription follows: the first
//   model in the routable list that can serve transcribes, and the next one
//   does when it fails. The rows and the order are the runtime's
//   (`models.purposes`, `transcription`: `lists`); a move writes both lists
//   (`routing.kind.set`), and Reset returns the default order.
// - spoken replies, narration and `audio_say` choose their provider by one list (phase 6), drawn first in the
//   Spoken replies section: the first provider that can serve speaks, the next one does when it fails and says so,
//   and the free Microsoft voice is a row in it. The model each provider speaks with stays below, one pick each.
// An agent's own voice setting wins over all of these, and an agent is never moved to another provider's voice.

type VoiceModelsKey = "speech" | "narration" | "realtimeTranscription" | "realtimeVoice";

const VOICE_MODELS_KEY: Record<"speech" | "narration" | "realtime-transcription" | "realtime-voice", VoiceModelsKey> = {
  speech: "speech",
  narration: "narration",
  "realtime-transcription": "realtimeTranscription",
  "realtime-voice": "realtimeVoice",
};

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
    "Admin → Voice Models → Models: the models agents speak replies and narration with, transcribe files and live calls " +
    "with, and run Fast voice calls on, one pick per voice provider (files: two lists, the order voice notes and recordings are transcribed in). " +
    "A provider whose connection cannot serve voice is greyed out, with the way to the Providers page. Fast voice stays each agent's own switch, off by default.",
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

function providerLabel(provider: PurposeProvider): string {
  return provider.label ?? voiceProviderLabel(provider.provider);
}

function voiceFacts(row: PurposeRow): string[] {
  const facts: string[] = [];
  if (row.realtime === true) facts.push("Streams, for live calls");
  if (row.realtime === false) facts.push("Files only");
  if (row.voices && row.voices.length > 0) facts.push(`${row.voices.length} voices`);
  if (row.instructions) facts.push("Takes speaking instructions");
  if (row.liveCalls === false) facts.push("Not on live calls, which speak with the default");
  return facts;
}

function Section({
  id,
  title,
  description,
  children,
}: {
  id: string;
  title: string;
  description: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="space-y-4" aria-labelledby={id}>
      <div>
        <h2 id={id} className="text-lg font-semibold">
          {title}
        </h2>
        <p className="text-sm text-muted-foreground mt-1">{description}</p>
      </div>
      {children}
    </section>
  );
}

/** What each provider's saved pick turned into, where it is not simply in use. */
function SavedPickNotes({ answer }: { answer: PurposeAnswer | undefined }) {
  const notes = (answer?.providers ?? []).flatMap((provider) => {
    const current = provider.current;
    if (!current || current.status === "current") return [];
    const row = provider.rows.find((entry) => entry.id === current.row);
    const text =
      current.status === "replaced"
        ? `${providerLabel(provider)}: the saved ${current.saved} was replaced by ${row?.name ?? current.row}.`
        : `${providerLabel(provider)}: the saved ${current.saved} is no longer offered for this, so ${row?.name ?? "the default"} is used.`;
    return [text];
  });
  if (notes.length === 0) return null;
  return (
    <Notice tone="warning" accent>
      <NoticeText>
        <ul className="space-y-1">
          {notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      </NoticeText>
    </Notice>
  );
}

/** One pick per voice provider: the card in use on each is its saved pick, else its default. */
function PerProviderList({
  purpose,
  label,
  answer,
  saving,
  onPick,
}: {
  purpose: keyof typeof VOICE_MODELS_KEY;
  label: string;
  answer: PurposeAnswer | undefined;
  saving: string | null;
  onPick: (purpose: keyof typeof VOICE_MODELS_KEY, provider: PurposeProvider, row: PurposeRow) => void;
}) {
  const groups = useMemo(() => {
    const all = purposeGroups(answer, { facts: voiceFacts }).map(
      (group) => ({ ...group, label: group.label ?? voiceProviderLabel(group.provider) }),
    );
    return [...all.filter((group) => group.usable), ...all.filter((group) => !group.usable)];
  }, [answer]);
  const inUse = useMemo(
    () =>
      Object.fromEntries(
        (answer?.providers ?? []).map((provider) => [provider.provider, provider.current?.row ?? provider.default]),
      ),
    [answer],
  );
  return (
    <>
      <SavedPickNotes answer={answer} />
      <ModelChoiceList
        label={label}
        groups={groups}
        selected={null}
        selectedByProvider={inUse}
        onPick={(pick) => {
          const provider = pick ? answer?.providers.find((entry) => entry.provider === pick.group.provider) : undefined;
          const row = provider?.rows.find((entry) => entry.id === pick?.row.id);
          if (provider && row) onPick(purpose, provider, row);
        }}
        saving={saving}
        empty={<>No voice provider offers a model for this yet.</>}
      />
    </>
  );
}

export function VoiceModelsSection() {
  useAssistDefinition(VOICE_ASSIST_DEF, "tab");
  const gw = useGateway();
  const { purposes, loading, error, refresh } = useModelPurposes();
  const [saving, setSaving] = useState<string | null>(null);

  const save = useCallback(
    async (key: string, patch: Record<string, unknown>, done: string) => {
      setSaving(key);
      try {
        await patchConfig(gw, patch);
        await refresh();
        toast.success(done);
      } catch (err) {
        toast.error(saveErrorText("the voice model", err));
      } finally {
        setSaving(null);
      }
    },
    [gw, refresh],
  );

  const pickVoiceModel = useCallback(
    (purpose: keyof typeof VOICE_MODELS_KEY, provider: PurposeProvider, row: PurposeRow) => {
      const inUse = provider.current?.row ?? provider.default;
      if (row.id === inUse && (provider.current?.status ?? "current") === "current") return;
      // The catalogue's default clears the pick, so the provider follows the catalogue.
      const value = row.id === provider.default ? null : row.id;
      void save(
        choiceKey(provider.provider, row.id),
        { agents: { defaults: { voiceModels: { [VOICE_MODELS_KEY[purpose]]: { [settingProviderId(provider)]: value } } } } },
        value ? `${providerLabel(provider)} now uses ${row.name}` : `${providerLabel(provider)} follows the catalogue's default`,
      );
    },
    [save],
  );

  if (loading && !purposes) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" /> Loading models…
      </div>
    );
  }
  if (error && !purposes) {
    return <p className="text-sm text-destructive">{error}</p>;
  }
  const answers = purposes?.purposes;

  return (
    <div className="space-y-10">
      <Section
        id="voice-speech-heading"
        title="Spoken replies"
        description={
          <>
            Which voice provider speaks a reply aloud, a narration or an <code>audio_say</code> clip, in the order they
            are tried, and the model each provider speaks with, which also serves live calls. An agent with a voice of its
            own speaks on that voice's provider, whatever this order says.
          </>
        }
      >
        <KindLists
          kind="spoken-replies"
          lists={answers?.speech?.lists}
          refresh={refresh}
          what="the speech providers"
          routableHint="Tried first to last. The first provider that can serve speaks, and the next one takes over when it fails, saying so."
          notRoutableHint="Never picked by itself or as a failover."
        />
        <PerProviderList
          purpose="speech"
          label="Spoken reply models"
          answer={answers?.speech}
          saving={saving}
          onPick={pickVoiceModel}
        />
      </Section>

      <Section
        id="voice-live-calls-heading"
        title="Live calls"
        description={
          <>
            Which voice provider a live call starts on for an agent with no voice of its own: the first provider here that
            can serve. The call's provider is fixed when it starts, and nothing switches during a call. An agent with a
            voice of its own calls on that voice's provider, whatever this order says, and a provider that cannot serve
            fails the call's start with its reason.
          </>
        }
      >
        <KindLists
          kind="live-voice"
          lists={purposes?.liveVoice?.lists}
          refresh={refresh}
          what="the live call providers"
          routableHint="Tried first to last. A call starts on the first provider that can serve, and stays on it."
          notRoutableHint="Never picked by itself. An agent whose own voice is on it still calls on it."
        />
      </Section>

      <Section
        id="voice-narration-heading"
        title="Narration"
        description={
          <>
            The model an agent narrates with when it reads something expressively, such as a voiceover, for each voice
            provider. Narration speaks on the provider the Spoken replies list above puts first.
          </>
        }
      >
        <PerProviderList
          purpose="narration"
          label="Narration models"
          answer={answers?.narration}
          saving={saving}
          onPick={pickVoiceModel}
        />
      </Section>

      <Section
        id="voice-files-heading"
        title="Transcription: files"
        description={
          <>
            The models that turn voice notes, chat recordings and audio attachments into text, in the order they are
            tried: the first one that can serve transcribes, and the next one does when it fails.
          </>
        }
      >
        {answers?.transcription?.custom ? (
          <Notice>
            <NoticeText>
              This installation lists command-line transcribers in its config (tools.media.audio). They run before the
              models below.
            </NoticeText>
          </Notice>
        ) : null}
        <KindLists
          kind="transcription"
          lists={answers?.transcription?.lists}
          refresh={refresh}
          what="the transcription models"
          routableHint="Tried first to last. The first model that can serve transcribes, and the next one takes over when it fails."
          notRoutableHint="Never picked by itself or as a failover."
        />
      </Section>

      <Section
        id="voice-live-heading"
        title="Transcription: live calls"
        description={
          <>
            The model that listens on a live call, for each voice provider. Only models that stream are listed.
          </>
        }
      >
        <PerProviderList
          purpose="realtime-transcription"
          label="Live call transcription models"
          answer={answers?.["realtime-transcription"]}
          saving={saving}
          onPick={pickVoiceModel}
        />
      </Section>

      <Section
        id="voice-realtime-heading"
        title="Fast voice"
        description={
          <>
            The speech-to-speech model a call runs on when an agent has Fast voice switched on. It is each agent's own
            switch, off by default, on the agent's page; choosing a model here switches nothing on.
          </>
        }
      >
        <PerProviderList
          purpose="realtime-voice"
          label="Fast voice models"
          answer={answers?.["realtime-voice"]}
          saving={saving}
          onPick={pickVoiceModel}
        />
      </Section>

    </div>
  );
}
