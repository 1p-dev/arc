import { callerTurnContext, runInPhoneLineTurn } from "player-one/plugin-sdk/speech-runtime";
import type { VoiceCallTtsConfig } from "./config.js";
import type { CoreConfig } from "./core-bridge.js";
import { deepMergeDefined } from "./deep-merge.js";
import { convertPcmToMulaw8k } from "./telephony-audio.js";

export type TelephonyTtsRuntime = {
  textToSpeechTelephony: (params: {
    text: string;
    cfg: CoreConfig;
    prefsPath?: string;
    /** The turn the speech is for: a caller's, always outside (T-1207). */
    turnContext?: { unattended: boolean; outside: boolean; poolId?: string };
  }) => Promise<{
    success: boolean;
    audioBuffer?: Buffer;
    sampleRate?: number;
    provider?: string;
    error?: string;
  }>;
};

export type TelephonyTtsProvider = {
  /** Speech for one call, paid by the pool that call was settled on. */
  synthesizeForTelephony: (text: string, providerCallId: string) => Promise<Buffer>;
};

export function createTelephonyTtsProvider(params: {
  coreConfig: CoreConfig;
  ttsOverride?: VoiceCallTtsConfig;
  runtime: TelephonyTtsRuntime;
  /** The account pool a call was settled on; none is the Default Pool. Throws when it can't be told. */
  poolOfCall: (providerCallId: string) => Promise<string | undefined>;
}): TelephonyTtsProvider {
  const { coreConfig, ttsOverride, runtime, poolOfCall } = params;
  const mergedConfig = applyTtsOverride(coreConfig, ttsOverride);

  return {
    synthesizeForTelephony: async (text: string, providerCallId: string) => {
      const poolId = await poolOfCall(providerCallId);
      const say = () =>
        runtime.textToSpeechTelephony({
          text,
          cfg: mergedConfig,
          // A caller's turn, whatever number calls (Mai, D-1206): a voice whose account is off for other people never
          // speaks on a call, and the next one on the Spoken replies list that may does.
          turnContext: callerTurnContext(poolId),
        });
      // An agent may speak on the call from its own run: the call's pool pays, not that agent's chat's.
      const result = await runInPhoneLineTurn(poolId, say);

      if (!result.success || !result.audioBuffer || !result.sampleRate) {
        throw new Error(result.error ?? "TTS conversion failed");
      }

      return convertPcmToMulaw8k(result.audioBuffer, result.sampleRate);
    },
  };
}

function applyTtsOverride(coreConfig: CoreConfig, override?: VoiceCallTtsConfig): CoreConfig {
  if (!override) {
    return coreConfig;
  }

  const base = coreConfig.messages?.tts;
  const merged = mergeTtsConfig(base, override);
  if (!merged) {
    return coreConfig;
  }

  return {
    ...coreConfig,
    messages: {
      ...coreConfig.messages,
      tts: merged,
    },
  };
}

function mergeTtsConfig(base?: VoiceCallTtsConfig, override?: VoiceCallTtsConfig): VoiceCallTtsConfig | undefined {
  if (!base && !override) {
    return undefined;
  }
  if (!override) {
    return base;
  }
  if (!base) {
    return override;
  }
  return deepMergeDefined(base, override) as VoiceCallTtsConfig;
}
