import { useEffect, useState } from "react";
import { useGateway } from "@/gateway/hooks";
import { listProviderVoices } from "@/gateway/voiceGatewayApi";
import type { VoiceProviderVoiceRecord } from "@/gateway/voiceSettingsApi";

/**
 * A provider's voices, to name a voice the runtime answers by id and to play its sample. Read once per provider and kept
 * for a few minutes for every reader, because an ElevenLabs list is two requests to the account each time. The Change
 * window's own list (`useAgentVoice`) is read apart, so its Refresh always asks again.
 */
const KEEP_MS = 5 * 60_000;

type Kept = { at: number; voices: Promise<VoiceProviderVoiceRecord[]> };
const kept = new WeakMap<object, Map<string, Kept>>();
const NONE: VoiceProviderVoiceRecord[] = [];

function readVoices(gateway: ReturnType<typeof useGateway>, provider: string): Promise<VoiceProviderVoiceRecord[]> {
  const mine = kept.get(gateway) ?? new Map<string, Kept>();
  kept.set(gateway, mine);
  const had = mine.get(provider);
  if (had && Date.now() - had.at < KEEP_MS) return had.voices;
  const voices = listProviderVoices(gateway, { provider });
  mine.set(provider, { at: Date.now(), voices });
  // A failed read is not kept: the next reader asks again.
  voices.catch(() => mine.delete(provider));
  return voices;
}

/** The provider's voices; empty for no provider, until read, and when the read failed (a voice then shows no name). */
export function useProviderVoices(provider: string | undefined): readonly VoiceProviderVoiceRecord[] {
  const gateway = useGateway();
  // Kept with the provider it was read for, so another provider's voices never name this one's.
  const [read, setRead] = useState<{ provider: string; voices: VoiceProviderVoiceRecord[] } | null>(null);
  useEffect(() => {
    if (!provider) return;
    let live = true;
    readVoices(gateway, provider)
      .then((voices) => {
        if (live) setRead({ provider, voices });
      })
      .catch(() => {
        if (live) setRead({ provider, voices: NONE });
      });
    return () => {
      live = false;
    };
  }, [gateway, provider]);
  return provider && read?.provider === provider ? read.voices : NONE;
}
