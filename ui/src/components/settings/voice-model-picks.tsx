import { useCallback, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { useGateway } from "@/gateway/hooks";
import { useModelPurposes, type PurposeAnswer, type PurposeProvider, type PurposeRow } from "@/gateway/modelPurposesApi";
import { VoiceModelButton } from "@/components/settings/model-lists/VoiceModelButton";
import { choiceKey, patchConfig, saveErrorText, settingProviderId } from "@/components/settings/model-lists/purposes";
import { voiceProviderLabel } from "@/lib/voice-providers";
import { Notice, NoticeText } from "@/components/ui/notice";

/**
 * The model each voice provider uses for a job, one pick per provider:
 * `agents.defaults.voiceModels.{speech, narration, realtimeTranscription,
 * realtimeVoice}[provider]`. Picking the catalogue's default clears it, so the
 * provider follows the catalogue. The Voice Models tabs draw these on a list's
 * rows and under it.
 */

export type VoicePurpose = "speech" | "narration" | "realtime-transcription" | "realtime-voice";

const VOICE_MODELS_KEY: Record<VoicePurpose, "speech" | "narration" | "realtimeTranscription" | "realtimeVoice"> = {
  speech: "speech",
  narration: "narration",
  "realtime-transcription": "realtimeTranscription",
  "realtime-voice": "realtimeVoice",
};

export function providerLabel(provider: PurposeProvider): string {
  return provider.label ?? voiceProviderLabel(provider.provider);
}

/** A provider's models for a voice job, by its id; a provider with no account has no row, so no models either. */
export function providerFor(answer: PurposeAnswer | undefined, provider: string): PurposeProvider | undefined {
  const entry = answer?.providers.find((candidate) => candidate.provider === provider);
  return entry && entry.rows.length > 0 && entry.reason !== "not-connected" ? entry : undefined;
}

/** What each provider's saved pick turned into, where it is not simply in use. */
export function SavedPickNotes({ answers }: { answers: Array<PurposeAnswer | undefined> }) {
  const notes = answers.flatMap((answer) =>
    (answer?.providers ?? []).flatMap((provider) => {
      const current = provider.current;
      if (!current || current.status === "current") return [];
      const row = provider.rows.find((entry) => entry.id === current.row);
      return [
        current.status === "replaced"
          ? `${providerLabel(provider)}: the saved ${current.saved} was replaced by ${row?.name ?? current.row}.`
          : `${providerLabel(provider)}: the saved ${current.saved} is no longer offered for this, so ${row?.name ?? "the default"} is used.`,
      ];
    }),
  );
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

/** Under a list: one model per provider with an account, for a job the list's order does not choose (narration, Fast voice). */
export function PerProviderPicks({
  id,
  title,
  description,
  label,
  purpose,
  answer,
  saving,
  onPick,
}: {
  id: string;
  title: string;
  description: ReactNode;
  label: string;
  purpose: VoicePurpose;
  answer: PurposeAnswer | undefined;
  saving: string | null;
  onPick: (purpose: VoicePurpose, provider: PurposeProvider, row: PurposeRow) => void;
}) {
  const providers = (answer?.providers ?? []).filter((provider) => providerFor(answer, provider.provider));
  return (
    <section className="space-y-3" aria-labelledby={id} data-voice-picks={purpose}>
      <div>
        <h2 id={id} className="text-base font-semibold">
          {title}
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">{description}</p>
      </div>
      {providers.length === 0 ? (
        <p className="text-sm text-muted-foreground">No connected voice provider offers a model for this.</p>
      ) : (
        <ul className="divide-y divide-border rounded-2xl bg-card shadow-surface">
          {providers.map((provider) => (
            <li key={provider.provider} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 px-4 py-2.5 text-sm">
              <span className="font-medium">{providerLabel(provider)}</span>
              <VoiceModelButton
                label={label}
                providerName={providerLabel(provider)}
                provider={provider}
                saving={saving !== null}
                onPick={(row) => onPick(purpose, provider, row)}
              />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** The voice tabs' one read and one write of a provider's model. */
export function useVoiceModels() {
  const gw = useGateway();
  const state = useModelPurposes();
  const [saving, setSaving] = useState<string | null>(null);
  const { refresh } = state;

  const pick = useCallback(
    async (purpose: VoicePurpose, provider: PurposeProvider, row: PurposeRow) => {
      const inUse = provider.current?.row ?? provider.default;
      if (row.id === inUse && (provider.current?.status ?? "current") === "current") return;
      // The catalogue's default clears the pick, so the provider follows the catalogue.
      const value = row.id === provider.default ? null : row.id;
      setSaving(choiceKey(provider.provider, row.id));
      try {
        await patchConfig(gw, {
          agents: { defaults: { voiceModels: { [VOICE_MODELS_KEY[purpose]]: { [settingProviderId(provider)]: value } } } },
        });
        await refresh();
        toast.success(value ? `${providerLabel(provider)} now uses ${row.name}` : `${providerLabel(provider)} follows the catalogue's default`);
      } catch (err) {
        toast.error(saveErrorText("the voice model", err));
      } finally {
        setSaving(null);
      }
    },
    [gw, refresh],
  );

  return { ...state, saving, pick: (purpose: VoicePurpose, provider: PurposeProvider, row: PurposeRow) => void pick(purpose, provider, row) };
}

