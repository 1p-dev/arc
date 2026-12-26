import { useCallback, useState } from "react";
import { toast } from "sonner";
import { useGateway } from "@/gateway/hooks";
import { useModelPurposes, type PurposeAnswer, type PurposeProvider, type PurposeRow } from "@/gateway/modelPurposesApi";
import { choiceKey, patchConfig, saveErrorText, settingProviderId } from "@/components/settings/model-lists/purposes";
import { voiceProviderLabel } from "@/lib/voice-providers";

/**
 * The model each voice provider uses for a job, one pick per provider:
 * `agents.defaults.voiceModels.{speech, narration, realtimeTranscription,
 * realtimeVoice}[provider]`. Picking the catalogue's default clears it, so the
 * provider follows the catalogue. The Voice page's Services tab draws these on a list's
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

  // The installation's call mode, for an agent with none of its own: chained clears it, chained being the default.
  const setCallMode = useCallback(
    async (mode: "chained" | "realtime") => {
      setSaving("call-mode");
      try {
        await patchConfig(gw, { agents: { defaults: { callMode: mode === "chained" ? null : mode } } });
        await refresh();
        toast.success(mode === "realtime" ? "Calls run on a realtime model" : "Calls listen, think and speak apart");
      } catch (err) {
        toast.error(saveErrorText("the call mode", err));
      } finally {
        setSaving(null);
      }
    },
    [gw, refresh],
  );

  return {
    ...state,
    saving,
    pick: (purpose: VoicePurpose, provider: PurposeProvider, row: PurposeRow) => void pick(purpose, provider, row),
    setCallMode: (mode: "chained" | "realtime") => void setCallMode(mode),
  };
}

