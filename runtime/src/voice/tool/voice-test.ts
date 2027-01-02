import path from "node:path";
import { loadConfig } from "../../config/config.js";
import { transcribeWithRecordingChain } from "../../media-understanding/recording-transcriber.js";
import { RECORDING_TRANSCRIBER_REFUSAL } from "../../media-understanding/recording-transcription-messages.js";
import { transcribeAudioFileWithProvider } from "../../media-understanding/runtime.js";
import { textToSpeech } from "../../tts/tts.js";
import { getAgentVoiceConfig, hasVoiceBotUrl } from "../config.js";
import { connectedVoiceProviders, resolveVoiceCallConnections, VoiceConnectionError } from "../connection.js";
import { VOICE_NOT_IN_POOL_CODE, voiceNotInPoolMessage } from "../not-in-pool-refusal.js";
import { resolveNewChatCall } from "../resolver/call.js";
import { transcriptionChain } from "../resolver/transcription.js";
import { getVoiceTunnelClient } from "../tunnel-runtime.js";
import { voiceBotSupports } from "../tunnel-slot.js";

/**
 * The `voice` tool's `test` (voice-routing plan, section 04): runs one voice
 * function for real, as its path runs it, and says what it used. A spoken reply
 * and a transcription spend a few characters or seconds on the provider's bill;
 * a call is checked without starting one: its choices, both accounts and the
 * voice service's tunnel.
 */

const SAMPLE = "This is a short test of how I sound.";
const NOT_SPOKEN =
  "The reply was not spoken: no provider on its route could speak it. voice(action=explain, function=spoken-reply) says what was tried.";

type TestResult = { status: "ok" | "error"; [key: string]: unknown };

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".mp3": "audio/mpeg",
  ".opus": "audio/ogg",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
};

async function speak(agentId: string, text: string) {
  return textToSpeech({ text, cfg: loadConfig(), agentId });
}

export async function testSpokenReply(agentId: string, text = SAMPLE): Promise<TestResult> {
  const spoken = await speak(agentId, text);
  return spoken.success
    ? {
        status: "ok",
        function: "spoken-reply",
        spokeOn: spoken.provider,
        latencyMs: spoken.latencyMs,
        ...(spoken.notice ? { notice: spoken.notice } : {}),
      }
    : {
        status: "error",
        function: "spoken-reply",
        error: "not_spoken",
        // A provider's own message can name an endpoint or a key's prefix, so only our sentence is returned.
        message: spoken.notSpokenNotice ?? NOT_SPOKEN,
      };
}

/** Speaks a sentence, then transcribes it through the chain voice notes take, and returns both. */
export async function testTranscription(agentId: string, text = SAMPLE): Promise<TestResult> {
  const spoken = await speak(agentId, text);
  if (!spoken.success || !spoken.audioPath) {
    return {
      status: "error",
      function: "transcription",
      error: "no_sample",
      message: `A sample could not be spoken to transcribe. ${spoken.notSpokenNotice ?? NOT_SPOKEN}`,
    };
  }
  const cfg = loadConfig();
  const mime = MIME_BY_EXTENSION[path.extname(spoken.audioPath).toLowerCase()] ?? "audio/mpeg";
  let heardBy: string | undefined;
  try {
    const result = await transcribeWithRecordingChain(transcriptionChain(cfg, { agentId }), (transcriber) => {
      heardBy = transcriber.provider;
      return transcribeAudioFileWithProvider({ filePath: spoken.audioPath as string, cfg, mime, ...transcriber });
    });
    return {
      status: "ok",
      function: "transcription",
      spokeOn: spoken.provider,
      transcribedBy: heardBy,
      said: text,
      heard: result.text ?? "",
    };
  } catch (error) {
    return {
      status: "error",
      function: "transcription",
      error: "not_transcribed",
      ...(heardBy ? { transcribedBy: heardBy } : {}),
      message:
        error instanceof Error && error.message === RECORDING_TRANSCRIBER_REFUSAL
          ? RECORDING_TRANSCRIBER_REFUSAL
          : "The sample was spoken but could not be transcribed. voice(action=explain, function=transcription) says what was tried.",
    };
  }
}

/** Whether a call from a chat would start for this agent now, and on what, without starting one. */
export async function testCall(agentId: string): Promise<TestResult> {
  const cfg = loadConfig();
  const agentVoice = getAgentVoiceConfig(agentId);
  const connected = connectedVoiceProviders();
  const route = resolveNewChatCall({ agentId, agentVoice, connected }, { cfg, supports: voiceBotSupports });
  const listening = route.answer.steps.find((step) => step.step === "listening");
  const speaking = route.answer.steps.find((step) => step.step === "speaking");
  const plan = {
    mode: route.answer.mode,
    listensWith: { provider: listening?.provider, model: listening?.model, decidedBy: listening?.decidedBy },
    speaksWith: {
      provider: speaking?.provider,
      model: speaking?.model,
      voice: speaking?.voice,
      decidedBy: speaking?.decidedBy,
    },
  };
  if (route.refusal) {
    const { code, message, agentMessage } = route.refusal;
    return { status: "error", function: "call", error: code, message: agentMessage ?? message, plan };
  }
  if (!hasVoiceBotUrl() || !getVoiceTunnelClient()?.isConnected()) {
    return {
      status: "error",
      function: "call",
      error: "voice_service_unreachable",
      message: "The voice service is not connected to this instance, so no call can start now.",
      plan,
    };
  }
  try {
    const accounts = await resolveVoiceCallConnections({
      sttProvider: route.chosen.stt.provider,
      ttsProvider: route.chosen.tts.provider,
      sttUse: route.sttUse,
      ttsUse: route.ttsUse,
      sttCredentialId: route.sttCredentialId,
      ttsCredentialId: route.ttsCredentialId,
    });
    return {
      status: "ok",
      function: "call",
      wouldStart: true,
      plan,
      accounts: { listening: accounts.stt?.profileId ?? null, speaking: accounts.tts?.profileId ?? null },
    };
  } catch (error) {
    return {
      status: "error",
      function: "call",
      error: !(error instanceof VoiceConnectionError)
        ? "connection_failed"
        : error.reason === "not-in-pool"
          ? VOICE_NOT_IN_POOL_CODE
          : "provider_not_connected",
      // The connection's sentence is ours, naming the Accounts page (a pool without the provider: the chat's own pool,
      // never an account); any other failure gets fixed words.
      message: !(error instanceof VoiceConnectionError)
        ? "The call's accounts could not be read."
        : error.reason === "not-in-pool"
          ? voiceNotInPoolMessage(error.poolName)
          : error.message,
      plan,
    };
  }
}
