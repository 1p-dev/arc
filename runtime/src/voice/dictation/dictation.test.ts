import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type WebSocket from "ws";
import { ensureAuthProfileStore, isProfileInCooldown, saveAuthProfileStore } from "../../agents/auth-profiles.js";
import type { AccountUseStore } from "../../agents/auth-profiles/account-use-refusal.js";
import { currentTurnUseScope } from "../../agents/turn-use-scope.js";
import type { GatewayRequestHandlerOptions } from "../../gateway/server-methods/types.js";
import {
  createVoiceDictationHandlers,
  resolveDictationTurnUseContext,
} from "../../gateway/server-methods/voice-dictation.js";
import {
  AUDIO_SILENCE_SAMPLE_RATE,
  encodePcm16Wav,
  tryDecodePcm16WavBuffer,
} from "../../media-understanding/audio-silence.js";
import { withStateDirEnv } from "../../test-helpers/state-dir-env.js";
import * as ElevenLabsMod from "./providers-elevenlabs.js";
const { buildElevenLabsSttUrl, ElevenLabsLiveSttSession } = ElevenLabsMod;
const ELEVENLABS_MAX_COALESCED_MS = ElevenLabsMod.ELEVENLABS_MAX_COALESCED_MS ?? 250;
const ELEVENLABS_MAX_PENDING_MS = ElevenLabsMod.ELEVENLABS_MAX_PENDING_MS ?? 10_000;
const ELEVENLABS_MIN_SEND_INTERVAL_MS = ElevenLabsMod.ELEVENLABS_MIN_SEND_INTERVAL_MS ?? 40;
const ELEVENLABS_READY_FALLBACK_MS = ElevenLabsMod.ELEVENLABS_READY_FALLBACK_MS ?? 500;
import { buildOpenAiDictationSessionUpdate, OpenAiLiveSttSession, resamplePcm16Mono } from "./providers-openai.js";
import { buildXaiSttUrl, parseXaiSttMessage, XaiLiveSttSession } from "./providers-xai.js";
import { checkDictationAccountUse, resolveDictationRoutePlan, type DictationRoutingDeps } from "./routing.js";
import {
  activeDictationSessionCount,
  cancelDictationSession,
  closeDictationSessionsForConn,
  DictationAccountUseError,
  pushDictationAudio,
  startDictationSession,
  stopDictationSession,
  type DictationManagerDeps,
} from "./sessions.js";
import type { DictationEventPayload, LiveSttConnectParams, LiveSttSession } from "./types.js";

class FakeSocket extends EventEmitter {
  readyState = 1; // WebSocket.OPEN
  sent: Array<string | Buffer> = [];
  closed = false;

  send(data: string | Buffer): void {
    this.sent.push(data);
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.readyState = 3;
    this.emit("close", 1000, Buffer.from("done"));
  }
}

describe("dictation routing & account rules", () => {
  it("picks live providers strictly from Listening on calls and respects accountUseRefusal seam", async () => {
    const plan = await resolveDictationRoutePlan(
      { cfg: {} },
      {
        connectedProviders: () => ["xai", "openai"],
        resolveListeningCandidates: () => [
          { provider: "xai", model: "grok-voice-transcribe-2.0", allowed: true },
          { provider: "openai", model: "gpt-transcribe", allowed: false },
        ],
        resolveCallConnections: async ({ sttProvider }) => ({
          stt: {
            provider: sttProvider!,
            apiKey: "test-key", // secret-scan-ok: unit-test dummy credential
            profileId: sttProvider === "xai" ? "xai:off-in-arc" : "openai:active",
          },
        }),
        accountUseRefusal: ({ profileId }) =>
          profileId === "xai:off-in-arc" ? "Account is switched off in Arc." : undefined,
        resolveTranscriptionChain: () => [{ provider: "player-one-voice", model: "whisper-large-v3-turbo" }],
      },
    );

    expect(plan.liveCandidates).toHaveLength(1);
    expect(plan.liveCandidates[0].provider).toBe("openai");
    expect(plan.liveCandidates[0].model).toBe("gpt-transcribe");
    expect(plan.liveRefusals).toEqual(["xai: Account is switched off in Arc."]);
    expect(plan.chunkedChain).toEqual([{ provider: "player-one-voice", model: "whisper-large-v3-turbo" }]);
  });

  it("never picks a live provider outside Listening on calls candidates", async () => {
    const plan = await resolveDictationRoutePlan(
      { cfg: {} },
      {
        connectedProviders: () => ["elevenlabs"],
        resolveListeningCandidates: () => [],
        resolveTranscriptionChain: () => [{ provider: "player-one-voice", model: "whisper-large-v3-turbo" }],
      },
    );

    expect(plan.liveCandidates).toEqual([]);
    expect(plan.chunkedChain).toEqual([{ provider: "player-one-voice", model: "whisper-large-v3-turbo" }]);
  });

  it("applies accountUseRefusal seam to chunked fallback rows as well (P2-3)", async () => {
    const plan = await resolveDictationRoutePlan(
      { cfg: {} },
      {
        connectedProviders: () => [],
        resolveListeningCandidates: () => [],
        resolveTranscriptionChain: () => [
          { provider: "openai", model: "gpt-transcribe" },
          { provider: "player-one-voice", model: "whisper-large-v3-turbo" },
        ],
        accountUseRefusal: ({ provider }) => (provider === "openai" ? "OpenAI is switched off in Arc." : undefined),
      },
    );

    expect(plan.chunkedChain).toEqual([{ provider: "player-one-voice", model: "whisper-large-v3-turbo" }]);
    expect(plan.chunkedRefusals).toEqual(["openai: OpenAI is switched off in Arc."]);
  });
});

describe("live STT provider adapters", () => {
  it("builds xAI URL with keyterm seam and parses interim/final payloads", async () => {
    const url = buildXaiSttUrl({
      baseUrl: "https://api.x.ai/v1",
      model: "grok-voice-transcribe-2.0",
      sampleRate: 16_000,
      language: "en",
      keyterms: ["Player One", "Fold"],
    });
    expect(url.startsWith("wss://api.x.ai/v1/stt?")).toBe(true);
    expect(url).toContain("model=grok-voice-transcribe-2.0");
    expect(url).toContain("interim_results=true");
    expect(url).toContain("keyterm=Player+One");
    expect(url).toContain("keyterm=Fold");

    expect(parseXaiSttMessage({ transcript: "hello wor", is_final: false })).toEqual({
      kind: "interim",
      text: "hello wor",
    });
    expect(parseXaiSttMessage({ data: { data: { transcript: "hello world", is_final: true } } })).toEqual({
      kind: "segment_final",
      text: "hello world",
    });
    expect(
      parseXaiSttMessage({ data: { data: { transcript: "hello world", is_final: true, speech_final: true } } }),
    ).toEqual({
      kind: "utterance_final",
      text: "hello world",
    });

    const sock = new FakeSocket();
    const interims: string[] = [];
    const finals: string[] = [];
    const session = new XaiLiveSttSession(
      {
        provider: "xai",
        model: "grok-voice-transcribe-2.0",
        apiKey: "test-key", // secret-scan-ok: unit-test dummy
        sampleRate: 16_000,
        callbacks: {
          onInterim: (t) => interims.push(t),
          onFinal: (t) => finals.push(t),
          onError: () => {},
          onClose: () => {},
        },
      },
      () => sock as unknown as WebSocket,
    );
    const p = session.connect();
    sock.emit("open");
    await p;
    sock.emit("message", Buffer.from(JSON.stringify({ transcript: "testing", is_final: false })));
    sock.emit(
      "message",
      Buffer.from(JSON.stringify({ transcript: "testing one two", is_final: true, speech_final: true })),
    );
    expect(interims).toEqual(["testing"]);
    expect(finals).toEqual(["testing one two"]);
    session.close();
  });

  it("replays Frank's 3 live xAI takes (4514455b, fc330882, 77363078) without doubling utterance finals", async () => {
    const runXai = async (messages: Array<Record<string, unknown>>) => {
      const sock = new FakeSocket();
      const interims: string[] = [];
      const finals: string[] = [];
      const session = new XaiLiveSttSession(
        {
          provider: "xai",
          model: "grok-voice-transcribe-2.0",
          apiKey: "test-key", // secret-scan-ok: unit-test dummy
          sampleRate: 16_000,
          callbacks: {
            onInterim: (t) => interims.push(t),
            onFinal: (t) => finals.push(t),
            onError: () => {},
            onClose: () => {},
          },
        },
        () => sock as unknown as WebSocket,
      );
      const p = session.connect();
      sock.emit("open");
      await p;
      for (const msg of messages) {
        sock.emit("message", Buffer.from(JSON.stringify(msg)));
      }
      session.close();
      return { interims, finals };
    };

    // Take 1 (4514455b): 41, 31, 36, 21 segment finals + 132 utterance final
    const t1Seg1 = "Hey, okay well, I'm just trying this out."; // 41
    const t1Seg2 = "And seeing how the voice works."; // 31
    const t1Seg3 = "Let's check if it will keep up fast,"; // 36
    const t1Seg4 = "auto-send when ready."; // 21
    const t1Full = `${t1Seg1} ${t1Seg2} ${t1Seg3} ${t1Seg4}`; // 132
    expect(t1Seg1.length).toBe(41);
    expect(t1Seg2.length).toBe(31);
    expect(t1Seg3.length).toBe(36);
    expect(t1Seg4.length).toBe(21);
    expect(t1Full.length).toBe(132);

    const r1 = await runXai([
      { transcript: t1Seg1, is_final: true, speech_final: false },
      { transcript: t1Seg2, is_final: true, speech_final: false },
      { transcript: t1Seg3, is_final: true, speech_final: false },
      { transcript: t1Seg4, is_final: true, speech_final: false },
      { transcript: t1Full, is_final: true, speech_final: true },
    ]);
    expect(r1.finals).toEqual([t1Full]);
    expect(r1.interims.at(-1)).toBe(t1Full);

    // Take 3 (77363078): 58, 5 (with speech_final omitted) + 64 utterance final
    const t3Seg1 = "I mean, actually showed the text, the last sentence twice."; // 58
    const t3Seg2 = "Once."; // 5
    const t3Full = `${t3Seg1} ${t3Seg2}`; // 64
    expect(t3Seg1.length).toBe(58);
    expect(t3Seg2.length).toBe(5);
    expect(t3Full.length).toBe(64);

    const r3 = await runXai([
      { transcript: t3Seg1, is_final: true },
      { transcript: t3Seg2, is_final: true },
      { transcript: t3Full, is_final: true, speech_final: true },
    ]);
    expect(r3.finals).toEqual([t3Full]);

    // Take 2 (fc330882): 23, 20, then 181 (speech_final) and 24 (trailing segment same ms)
    const t2Seg1 = "Testing the longer take"; // 23
    const t2Seg2 = "with multiple pauses"; // 20
    const t2Tail = "right at the end of turn"; // 24
    const t2Full = `${t2Seg1} ${t2Seg2} and checking whether the whole utterance arrives cleanly without repeating chunks across boundaries ${t2Tail}`;
    const r2 = await runXai([
      { transcript: t2Seg1, is_final: true, speech_final: false },
      { transcript: t2Seg2, is_final: true, speech_final: false },
      { transcript: t2Full, is_final: true, speech_final: true },
      { transcript: t2Tail, is_final: true, speech_final: false },
    ]);
    expect(r2.finals).toEqual([t2Full]);
    // Trailing 24-char segment already at end of 181-char utterance must not re-appear as interim.
    expect(r2.interims).not.toContain(t2Tail);

    // F2 (PX3): empty speech_final flushes pending segment_finals as an utterance boundary without losing them.
    expect(parseXaiSttMessage({ transcript: "", is_final: true, speech_final: true })).toEqual({
      kind: "utterance_final",
      text: "",
    });
    const rEmptyBoundary = await runXai([
      { transcript: "Hello there.", is_final: true, speech_final: false },
      { transcript: "", is_final: true, speech_final: true },
      { transcript: "Second one.", is_final: true, speech_final: true },
    ]);
    expect(rEmptyBoundary.finals).toEqual(["Hello there.", "Second one."]);

    // F3 (PX4 & PX5): interims clear lastUtteranceFinalNorm, and suffix match requires a word boundary.
    const rRepeatAfterInterim = await runXai([
      { transcript: "Okay.", is_final: true, speech_final: true },
      { transcript: "Ok", is_final: false },
      { transcript: "Okay.", is_final: true, speech_final: false },
    ]);
    expect(rRepeatAfterInterim.interims.at(-1)).toBe("Okay.");

    const rCharSuffix = await runXai([
      { transcript: "Come home.", is_final: true, speech_final: true },
      { transcript: "me", is_final: false },
      { transcript: "me.", is_final: true, speech_final: false },
    ]);
    expect(rCharSuffix.interims.at(-1)).toBe("me.");

    // Character suffix even with NO interim (same ms) must NOT drop "me." after "Come home.".
    const rCharSuffixNoInterim = await runXai([
      { transcript: "Come home.", is_final: true, speech_final: true },
      { transcript: "me.", is_final: true, speech_final: false },
    ]);
    expect(rCharSuffixNoInterim.interims.at(-1)).toBe("me.");
  });

  it("configures OpenAI GA transcription session, resamples 16k -> 24k PCM, and emits deltas/finals", async () => {
    const update = buildOpenAiDictationSessionUpdate({
      model: "gpt-transcribe",
      language: "en",
      prompt: "Player One",
    });
    expect(update.session.type).toBe("transcription");
    expect(update.session.audio.input.transcription).toEqual({
      model: "gpt-transcribe",
      language: "en",
      prompt: "Player One",
    });

    const pcm16k = Buffer.alloc(320); // 160 samples (10 ms at 16 kHz)
    const pcm24k = resamplePcm16Mono(pcm16k, 16_000, 24_000);
    expect(pcm24k.length).toBe(480); // 240 samples (10 ms at 24 kHz)

    const sock = new FakeSocket();
    const interims: string[] = [];
    const finals: string[] = [];
    const session = new OpenAiLiveSttSession(
      {
        provider: "openai",
        model: "gpt-transcribe",
        apiKey: "test-key", // secret-scan-ok: unit-test dummy
        sampleRate: 16_000,
        callbacks: {
          onInterim: (t) => interims.push(t),
          onFinal: (t) => finals.push(t),
          onError: () => {},
          onClose: () => {},
        },
      },
      () => sock as unknown as WebSocket,
    );
    const p = session.connect();
    sock.emit("open");
    await p;
    sock.emit(
      "message",
      Buffer.from(JSON.stringify({ type: "conversation.item.input_audio_transcription.delta", delta: "Hel" })),
    );
    sock.emit(
      "message",
      Buffer.from(JSON.stringify({ type: "conversation.item.input_audio_transcription.delta", delta: "lo" })),
    );
    sock.emit(
      "message",
      Buffer.from(
        JSON.stringify({
          type: "conversation.item.input_audio_transcription.completed",
          item_id: "item-1",
          transcript: "Hello.",
        }),
      ),
    );
    // Duplicate completed for same item_id must not emit a second final.
    sock.emit(
      "message",
      Buffer.from(
        JSON.stringify({
          type: "conversation.item.input_audio_transcription.completed",
          item_id: "item-1",
          transcript: "Hello.",
        }),
      ),
    );
    expect(interims).toEqual(["Hel", "Hello"]);
    expect(finals).toEqual(["Hello."]);
    session.close();
  });

  it("builds ElevenLabs realtime URL, omits keyterms when absent, and parses partial/committed", async () => {
    const url = buildElevenLabsSttUrl({
      baseUrl: "https://api.elevenlabs.io/v1",
      model: "scribe_v2_realtime",
      language: "en",
    });
    expect(url.startsWith("wss://api.elevenlabs.io/v1/speech-to-text/realtime?")).toBe(true);
    expect(url).toContain("model_id=scribe_v2_realtime");
    expect(url).toContain("language_code=en");
    expect(url).toContain("tag_audio_events=false");

    const sock = new FakeSocket();
    const interims: string[] = [];
    const finals: string[] = [];
    const session = new ElevenLabsLiveSttSession(
      {
        provider: "elevenlabs",
        model: "scribe_v2_realtime",
        apiKey: "test-key", // secret-scan-ok: unit-test dummy
        sampleRate: 16_000,
        callbacks: {
          onInterim: (t) => interims.push(t),
          onFinal: (t) => finals.push(t),
          onError: () => {},
          onClose: () => {},
        },
      },
      () => sock as unknown as WebSocket,
    );
    const p = session.connect();
    sock.emit("open");
    await p;
    // No keyterms frame sent when context.keyterms is absent (avoids ~20% surcharge).
    expect(sock.sent).toEqual([]);
    sock.emit("message", Buffer.from(JSON.stringify({ message_type: "partial_transcript", text: "good morn" })));
    sock.emit("message", Buffer.from(JSON.stringify({ message_type: "committed_transcript", text: "good morning" })));
    // Back-to-back committed_transcript_with_timestamps with same text must not double-emit.
    sock.emit(
      "message",
      Buffer.from(JSON.stringify({ message_type: "committed_transcript_with_timestamps", text: "good morning" })),
    );
    // F4 (PE1): two real committed_transcript repeats ("Yes." [0.8 s VAD] "Yes.") MUST both be emitted.
    sock.emit("message", Buffer.from(JSON.stringify({ message_type: "committed_transcript", text: "Yes." })));
    sock.emit("message", Buffer.from(JSON.stringify({ message_type: "committed_transcript", text: "Yes." })));
    expect(interims).toEqual(["good morn"]);
    expect(finals).toEqual(["good morning", "Yes.", "Yes."]);
    session.close();
  });
});

describe("dictation session lifecycle & spend safety", () => {
  it("falls back to chunked file transcriber when no live provider is usable and deletes temp audio", async () => {
    const events: DictationEventPayload[] = [];
    const started = await startDictationSession(
      {
        connId: "conn-chunked",
        cfg: {},
        emit: (evt) => events.push(evt),
      },
      {
        resolveLanguage: () => "en",
        routing: {
          connectedProviders: () => [],
          resolveListeningCandidates: () => [],
          resolveTranscriptionChain: () => [{ provider: "player-one-voice", model: "whisper-large-v3-turbo" }],
        },
      },
    );

    expect(started.mode).toBe("chunked");
    expect(started.provider).toBe("player-one-voice");
    expect(started.providerName).toBe("Player One Voice");

    await pushDictationAudio(
      {
        connId: "conn-chunked",
        dictationId: started.dictationId,
        audio: Buffer.from("fake-webm-bytes"),
        mimeType: "audio/webm",
      },
      {
        transcribeFile: async () => ({
          text: "Chunked fallback works.",
          provider: "player-one-voice",
          model: "whisper-large-v3-turbo",
        }),
      },
    );

    await stopDictationSession({ connId: "conn-chunked", dictationId: started.dictationId });
    expect(events).toEqual([
      { dictationId: started.dictationId, kind: "final", text: "Chunked fallback works." },
      { dictationId: started.dictationId, kind: "closed", reason: "stopped" },
    ]);
    expect(activeDictationSessionCount()).toBe(0);
  });

  it("enforces connId ownership, closes upstream on WS disconnect, and caps duration", async () => {
    const events: DictationEventPayload[] = [];
    const closeSpy = vi.fn();
    const commitSpy = vi.fn();
    const captured = { callbacks: null as LiveSttConnectParams["callbacks"] | null };

    const makeFakeLive = (p: LiveSttConnectParams): LiveSttSession => {
      captured.callbacks = p.callbacks;
      return {
        connect: async () => {},
        sendPcm16: () => {},
        commit: commitSpy,
        close: closeSpy,
      };
    };

    const started = await startDictationSession(
      {
        connId: "conn-owner",
        cfg: {},
        emit: (evt) => events.push(evt),
      },
      {
        resolveLanguage: () => "en",
        createLiveSession: makeFakeLive,
        maxDurationMs: 60,
        stopFlushTimeoutMs: 20,
        routing: {
          connectedProviders: () => ["xai"],
          resolveListeningCandidates: () => [{ provider: "xai", model: "grok-voice-transcribe-2.0", allowed: true }],
          resolveCallConnections: async () => ({
            stt: { provider: "xai", apiKey: "k", profileId: "xai:default" }, // secret-scan-ok: unit-test dummy
          }),
          resolveTranscriptionChain: () => [],
        },
      },
    );

    // Another connection cannot push audio to or cancel someone else's dictation take.
    await expect(
      pushDictationAudio({ connId: "conn-other", dictationId: started.dictationId, audio: Buffer.alloc(16) }),
    ).rejects.toThrow();
    cancelDictationSession({ connId: "conn-other", dictationId: started.dictationId });
    expect(closeSpy).not.toHaveBeenCalled();

    captured.callbacks?.onInterim("half spoken");

    // Wait for the 60 ms hard max-duration cap + 20 ms flush window to fire.
    await new Promise((r) => setTimeout(r, 120));
    expect(commitSpy).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(events).toContainEqual({ dictationId: started.dictationId, kind: "closed", reason: "max_duration" });
    expect(activeDictationSessionCount()).toBe(0);

    // Verify browser WS disconnect closes active upstream immediately.
    closeSpy.mockClear();
    await startDictationSession(
      { connId: "conn-drop", cfg: {}, emit: () => {} },
      {
        resolveLanguage: () => "en",
        createLiveSession: makeFakeLive,
        routing: {
          connectedProviders: () => ["xai"],
          resolveListeningCandidates: () => [{ provider: "xai", model: "grok-voice-transcribe-2.0", allowed: true }],
          resolveCallConnections: async () => ({
            stt: { provider: "xai", apiKey: "k", profileId: "xai:default" }, // secret-scan-ok: unit-test dummy
          }),
          resolveTranscriptionChain: () => [],
        },
      },
    );
    expect(activeDictationSessionCount()).toBe(1);
    closeDictationSessionsForConn("conn-drop");
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(activeDictationSessionCount()).toBe(0);
  });

  it("closes upstream immediately if WS disconnects while start connect is in flight (P2-1)", async () => {
    let resolveConnect!: () => void;
    const closeSpy = vi.fn();

    const startPromise = startDictationSession(
      { connId: "conn-close-during-connect", cfg: {}, emit: () => {} },
      {
        resolveLanguage: () => "en",
        createLiveSession: () => ({
          connect: () =>
            new Promise<void>((resolve) => {
              resolveConnect = resolve;
            }),
          sendPcm16: () => {},
          commit: () => {},
          close: closeSpy,
        }),
        routing: {
          connectedProviders: () => ["xai"],
          resolveListeningCandidates: () => [{ provider: "xai", model: "grok-voice-transcribe-2.0", allowed: true }],
          resolveCallConnections: async () => ({
            stt: { provider: "xai", apiKey: "k", profileId: "xai:default" }, // secret-scan-ok: unit-test dummy
          }),
          resolveTranscriptionChain: () => [],
        },
      },
    );

    // Allow route plan to finish and enter connect().
    await new Promise((r) => setTimeout(r, 10));
    // Browser socket closes while upstream connect is still pending.
    closeDictationSessionsForConn("conn-close-during-connect");
    resolveConnect();

    await expect(startPromise).rejects.toThrow(/cancelled/i);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(activeDictationSessionCount()).toBe(0);
  });

  it("cancels and closes the first upstream when two starts race on the same connId (P2-2)", async () => {
    let resolveFirst!: () => void;
    let resolveSecond!: () => void;
    const closeFirst = vi.fn();
    const closeSecond = vi.fn();
    let callIndex = 0;

    const deps = {
      resolveLanguage: () => "en",
      createLiveSession: (): LiveSttSession => {
        const idx = ++callIndex;
        return {
          connect: () =>
            new Promise<void>((resolve) => {
              if (idx === 1) {
                resolveFirst = resolve;
              } else {
                resolveSecond = resolve;
              }
            }),
          sendPcm16: () => {},
          commit: () => {},
          close: idx === 1 ? closeFirst : closeSecond,
        };
      },
      routing: {
        connectedProviders: () => ["xai"],
        resolveListeningCandidates: () => [{ provider: "xai", model: "grok-voice-transcribe-2.0", allowed: true }],
        resolveCallConnections: async () => ({
          stt: { provider: "xai", apiKey: "k", profileId: "xai:default" }, // secret-scan-ok: unit-test dummy
        }),
        resolveTranscriptionChain: () => [],
      },
    };

    try {
      const firstPromise = startDictationSession({ connId: "conn-race", cfg: {}, emit: () => {} }, deps);
      await new Promise((r) => setTimeout(r, 10));
      const secondPromise = startDictationSession({ connId: "conn-race", cfg: {}, emit: () => {} }, deps);
      await new Promise((r) => setTimeout(r, 10));

      // Second connects first, then stale first finishes connecting later.
      resolveSecond();
      const secondResult = await secondPromise;
      expect(secondResult.provider).toBe("xai");
      expect(activeDictationSessionCount()).toBe(1);

      resolveFirst();
      await expect(firstPromise).rejects.toThrow(/cancelled/i);
      expect(closeFirst).toHaveBeenCalledTimes(1);
      expect(closeSecond).not.toHaveBeenCalled();

      // Disconnecting connId closes the second session cleanly, leaving zero orphans.
      closeDictationSessionsForConn("conn-race");
      expect(closeSecond).toHaveBeenCalledTimes(1);
      expect(activeDictationSessionCount()).toBe(0);
    } finally {
      closeDictationSessionsForConn("conn-race");
    }
  });

  it("drops client-supplied context on voice.dictation.start in this round (P3-1)", async () => {
    let seenContext: LiveSttConnectParams["context"] | "unset" = "unset";
    const handlers = createVoiceDictationHandlers({
      resolveLanguage: () => "en",
      createLiveSession: (p) => {
        seenContext = p.context;
        return {
          connect: async () => {},
          sendPcm16: () => {},
          commit: () => {},
          close: () => {},
        };
      },
      routing: {
        connectedProviders: () => ["elevenlabs"],
        resolveListeningCandidates: () => [{ provider: "elevenlabs", model: "scribe_v2_realtime", allowed: true }],
        resolveCallConnections: async () => ({
          stt: { provider: "elevenlabs", apiKey: "k", profileId: "elevenlabs:default" }, // secret-scan-ok: unit-test dummy
        }),
        authStore: { profiles: {} },
        resolveTranscriptionChain: () => [],
      },
    });

    const respond = vi.fn();
    await handlers["voice.dictation.start"]({
      params: {
        sampleRate: 16_000,
        context: { prompt: "secret prompt", keyterms: ["paid-term"] },
      },
      respond,
      client: { connId: "conn-no-ctx" },
      context: { broadcastToConnIds: vi.fn() },
    } as unknown as GatewayRequestHandlerOptions);

    expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ provider: "elevenlabs" }));
    expect(seenContext).toBeUndefined();
    closeDictationSessionsForConn("conn-no-ctx");
    expect(activeDictationSessionCount()).toBe(0);
  });

  it("reports reason=stopped on normal Stop when xAI closes after audio.done, and upstream_closed only on unexpected drop (F5)", async () => {
    const makeDeps = (sock: FakeSocket): DictationManagerDeps => ({
      resolveLanguage: () => "en",
      stopFlushTimeoutMs: 50,
      createLiveSession: (p) => new XaiLiveSttSession(p, () => sock as unknown as WebSocket),
      routing: {
        connectedProviders: () => ["xai"],
        resolveListeningCandidates: () => [{ provider: "xai", model: "grok-voice-transcribe-2.0", allowed: true }],
        resolveCallConnections: async () => ({
          stt: { provider: "xai", apiKey: "k", profileId: "xai:default" }, // secret-scan-ok: unit-test dummy
        }),
        resolveTranscriptionChain: () => [],
      },
    });

    // Case 1: Normal Stop -> commit sends audio.done, xAI closes socket -> flushes held segment + reason="stopped"
    const sock1 = new FakeSocket();
    const events1: DictationEventPayload[] = [];
    const p1 = startDictationSession(
      { connId: "conn-f5-stop", cfg: {}, emit: (e) => events1.push(e) },
      makeDeps(sock1),
    );
    await new Promise((r) => setTimeout(r, 5));
    sock1.emit("open");
    const started1 = await p1;
    sock1.emit(
      "message",
      Buffer.from(JSON.stringify({ transcript: "Held before stop.", is_final: true, speech_final: false })),
    );
    const stopPromise = stopDictationSession(
      { connId: "conn-f5-stop", dictationId: started1.dictationId },
      { stopFlushTimeoutMs: 200 },
    );
    // Simulate xAI closing its socket right after receiving audio.done
    sock1.emit("close");
    await stopPromise;
    expect(events1.filter((e) => e.kind === "final").map((e) => (e.kind === "final" ? e.text : ""))).toEqual([
      "Held before stop.",
    ]);
    expect(events1.find((e) => e.kind === "closed")).toEqual({
      dictationId: started1.dictationId,
      kind: "closed",
      reason: "stopped",
    });

    // Case 2: Unexpected provider drop BEFORE Stop -> flushes held segment + reason="upstream_closed"
    const sock2 = new FakeSocket();
    const events2: DictationEventPayload[] = [];
    const p2 = startDictationSession(
      { connId: "conn-f5-drop", cfg: {}, emit: (e) => events2.push(e) },
      makeDeps(sock2),
    );
    await new Promise((r) => setTimeout(r, 5));
    sock2.emit("open");
    const started2 = await p2;
    sock2.emit(
      "message",
      Buffer.from(JSON.stringify({ transcript: "Held before drop.", is_final: true, speech_final: false })),
    );
    sock2.emit("close");
    expect(events2.filter((e) => e.kind === "final").map((e) => (e.kind === "final" ? e.text : ""))).toEqual([
      "Held before drop.",
    ]);
    expect(events2.find((e) => e.kind === "closed")).toEqual({
      dictationId: started2.dictationId,
      kind: "closed",
      reason: "upstream_closed",
    });
    expect(activeDictationSessionCount()).toBe(0);
  });

  it("flushes held xAI/OpenAI segments on max_duration cap, stop timeout, and fatal error, but not on cancel (F6)", async () => {
    const makeXaiDeps = (sock: FakeSocket, overrides: Partial<DictationManagerDeps> = {}): DictationManagerDeps => ({
      resolveLanguage: () => "en",
      stopFlushTimeoutMs: 25,
      createLiveSession: (p) => new XaiLiveSttSession(p, () => sock as unknown as WebSocket),
      routing: {
        connectedProviders: () => ["xai"],
        resolveListeningCandidates: () => [{ provider: "xai", model: "grok-voice-transcribe-2.0", allowed: true }],
        resolveCallConnections: async () => ({
          stt: { provider: "xai", apiKey: "k", profileId: "xai:default" }, // secret-scan-ok: unit-test dummy
        }),
        resolveTranscriptionChain: () => [],
      },
      ...overrides,
    });

    // 1) 5-min cap with held xAI segments and no utterance_final -> emits final BEFORE closed(max_duration)
    const sockCap = new FakeSocket();
    const eventsCap: DictationEventPayload[] = [];
    const pCap = startDictationSession(
      { connId: "conn-f6-cap", cfg: {}, emit: (e) => eventsCap.push(e) },
      makeXaiDeps(sockCap, { maxDurationMs: 40, stopFlushTimeoutMs: 20 }),
    );
    await new Promise((r) => setTimeout(r, 5));
    sockCap.emit("open");
    await pCap;
    sockCap.emit(
      "message",
      Buffer.from(JSON.stringify({ transcript: "First half of five min.", is_final: true, speech_final: false })),
    );
    sockCap.emit(
      "message",
      Buffer.from(JSON.stringify({ transcript: "Second half held.", is_final: true, speech_final: false })),
    );
    await new Promise((r) => setTimeout(r, 120));
    const capKinds = eventsCap.map((e) => e.kind);
    expect(capKinds.indexOf("final")).toBeGreaterThan(-1);
    expect(capKinds.indexOf("final")).toBeLessThan(capKinds.indexOf("closed"));
    expect(eventsCap.filter((e) => e.kind === "final").map((e) => (e.kind === "final" ? e.text : ""))).toEqual([
      "First half of five min. Second half held.",
    ]);
    expect(eventsCap.find((e) => e.kind === "closed")).toMatchObject({ reason: "max_duration" });

    // 2) Stop timeout (upstream never responds to audio.done) -> flushes held segments BEFORE closed(stopped)
    const sockTimeout = new FakeSocket();
    const eventsTimeout: DictationEventPayload[] = [];
    const pTimeout = startDictationSession(
      { connId: "conn-f6-timeout", cfg: {}, emit: (e) => eventsTimeout.push(e) },
      makeXaiDeps(sockTimeout, { stopFlushTimeoutMs: 20 }),
    );
    await new Promise((r) => setTimeout(r, 5));
    sockTimeout.emit("open");
    const startedTimeout = await pTimeout;
    sockTimeout.emit(
      "message",
      Buffer.from(JSON.stringify({ transcript: "Held on stop timeout.", is_final: true, speech_final: false })),
    );
    await stopDictationSession(
      { connId: "conn-f6-timeout", dictationId: startedTimeout.dictationId },
      { stopFlushTimeoutMs: 20 },
    );
    expect(eventsTimeout.filter((e) => e.kind === "final").map((e) => (e.kind === "final" ? e.text : ""))).toEqual([
      "Held on stop timeout.",
    ]);
    expect(eventsTimeout.find((e) => e.kind === "closed")).toMatchObject({ reason: "stopped" });

    // 3) Fatal error -> flushes held segments BEFORE closed(upstream_closed)
    const sockErr = new FakeSocket();
    const eventsErr: DictationEventPayload[] = [];
    const pErr = startDictationSession(
      { connId: "conn-f6-err", cfg: {}, emit: (e) => eventsErr.push(e) },
      makeXaiDeps(sockErr),
    );
    await new Promise((r) => setTimeout(r, 5));
    sockErr.emit("open");
    await pErr;
    sockErr.emit(
      "message",
      Buffer.from(JSON.stringify({ transcript: "Held before fatal.", is_final: true, speech_final: false })),
    );
    sockErr.emit("error", new Error("network reset"));
    expect(eventsErr.filter((e) => e.kind === "final").map((e) => (e.kind === "final" ? e.text : ""))).toEqual([
      "Held before fatal.",
    ]);
    expect(eventsErr.find((e) => e.kind === "closed")).toMatchObject({ reason: "upstream_closed" });

    // 4) Cancel -> emits NO final
    const sockCancel = new FakeSocket();
    const eventsCancel: DictationEventPayload[] = [];
    const pCancel = startDictationSession(
      { connId: "conn-f6-cancel", cfg: {}, emit: (e) => eventsCancel.push(e) },
      makeXaiDeps(sockCancel),
    );
    await new Promise((r) => setTimeout(r, 5));
    sockCancel.emit("open");
    const startedCancel = await pCancel;
    sockCancel.emit(
      "message",
      Buffer.from(JSON.stringify({ transcript: "Should be discarded.", is_final: true, speech_final: false })),
    );
    cancelDictationSession({ connId: "conn-f6-cancel", dictationId: startedCancel.dictationId });
    expect(eventsCancel.filter((e) => e.kind === "final")).toEqual([]);
    expect(eventsCancel.find((e) => e.kind === "closed")).toMatchObject({ reason: "cancelled" });

    // 5) OpenAI flushPending flushes pendingInterim on stop timeout
    const sockOai = new FakeSocket();
    const eventsOai: DictationEventPayload[] = [];
    const pOai = startDictationSession(
      { connId: "conn-f6-oai", cfg: {}, emit: (e) => eventsOai.push(e) },
      {
        resolveLanguage: () => "en",
        stopFlushTimeoutMs: 20,
        createLiveSession: (p) => new OpenAiLiveSttSession(p, () => sockOai as unknown as WebSocket),
        routing: {
          connectedProviders: () => ["openai"],
          resolveListeningCandidates: () => [{ provider: "openai", model: "gpt-transcribe", allowed: true }],
          resolveCallConnections: async () => ({
            stt: { provider: "openai", apiKey: "k", profileId: "openai:default" }, // secret-scan-ok: unit-test dummy
          }),
          resolveTranscriptionChain: () => [],
        },
      },
    );
    await new Promise((r) => setTimeout(r, 5));
    sockOai.emit("open");
    const startedOai = await pOai;
    sockOai.emit(
      "message",
      Buffer.from(
        JSON.stringify({ type: "conversation.item.input_audio_transcription.delta", delta: "OpenAI held draft" }),
      ),
    );
    await stopDictationSession(
      { connId: "conn-f6-oai", dictationId: startedOai.dictationId },
      { stopFlushTimeoutMs: 20 },
    );
    expect(eventsOai.filter((e) => e.kind === "final").map((e) => (e.kind === "final" ? e.text : ""))).toEqual([
      "OpenAI held draft",
    ]);
    expect(activeDictationSessionCount()).toBe(0);
  });
});

describe("Use in Arc & outsider turn wiring (T-1206)", () => {
  const SETTING_AT = "2026-12-07T08:00:00.000Z";

  function makeStore(overrides: Partial<AccountUseStore> = {}): AccountUseStore {
    return {
      profiles: {
        "xai:default": { type: "api_key", provider: "xai", key: "test-xai-key" }, // secret-scan-ok: unit-test dummy
        "openai:default": { type: "api_key", provider: "openai", key: "test-openai-key" }, // secret-scan-ok: unit-test dummy
      },
      ...overrides,
    };
  }

  it("refuses an account switched off in Arc with not_used_in_arc and canon wording, serves on, and treats unset as before", async () => {
    const storeOff = makeStore({
      arcUse: {
        "xai:default": { allowed: false, by: "operator", at: SETTING_AT },
        "openai:default": { allowed: true, by: "operator", at: SETTING_AT },
      },
    });

    // Direct checkDictationAccountUse: off -> not_used_in_arc; on -> undefined; unset -> undefined.
    const xaiRefusal = checkDictationAccountUse({ provider: "xai", profileId: "xai:default" }, { store: storeOff });
    expect(xaiRefusal).toMatchObject({
      provider: "xai",
      profileId: "xai:default",
      reason: "not_used_in_arc",
    });
    expect(xaiRefusal?.message).toContain("is not used in Arc. Turn it on in its account window.");
    expect(
      checkDictationAccountUse({ provider: "openai", profileId: "openai:default" }, { store: storeOff }),
    ).toBeUndefined();
    expect(checkDictationAccountUse({ provider: "player-one-voice" }, { store: storeOff })).toBeUndefined();

    // Unset store (no arcUse entry): behaves as before (both served).
    const unsetStore = makeStore();
    expect(
      checkDictationAccountUse({ provider: "xai", profileId: "xai:default" }, { store: unsetStore }),
    ).toBeUndefined();
    expect(checkDictationAccountUse({ provider: "xai" }, { store: unsetStore })).toBeUndefined();

    // Route plan: skips off-in-Arc live & chunked providers without calling resolveCallConnections for the off provider.
    const resolveCallConnections = vi.fn(async ({ sttProvider }: { sttProvider?: string }) => ({
      stt: {
        provider: sttProvider!,
        apiKey: "test-key", // secret-scan-ok: unit-test dummy
        profileId: `${sttProvider}:default`,
      },
    }));
    const plan = await resolveDictationRoutePlan(
      { cfg: {} },
      {
        authStore: storeOff,
        connectedProviders: () => ["xai", "openai"],
        resolveListeningCandidates: () => [
          { provider: "xai", model: "grok-voice-transcribe-2.0", allowed: true },
          { provider: "openai", model: "gpt-transcribe", allowed: true },
        ],
        resolveCallConnections,
        resolveTranscriptionChain: () => [
          { provider: "xai", model: "grok-voice-transcribe-2.0" },
          { provider: "player-one-voice", model: "whisper-large-v3-turbo" },
        ],
      },
    );

    expect(resolveCallConnections).toHaveBeenCalledTimes(1);
    expect(resolveCallConnections).toHaveBeenCalledWith(expect.objectContaining({ sttProvider: "openai" }));
    expect(plan.liveCandidates.map((c) => c.provider)).toEqual(["openai"]);
    expect(plan.chunkedChain).toEqual([{ provider: "player-one-voice", model: "whisper-large-v3-turbo" }]);
    expect(plan.accountRefusals).toHaveLength(2);
    expect(plan.accountRefusals.every((r) => r.reason === "not_used_in_arc")).toBe(true);
  });

  it("returns UNAVAILABLE with reason=not_used_in_arc and plain composer wording when every transcriber is off in Arc", async () => {
    const storeAllOff = makeStore({
      arcUse: {
        "xai:default": { allowed: false, by: "operator", at: SETTING_AT },
      },
    });
    const resolveCallConnections = vi.fn();
    const handlers = createVoiceDictationHandlers({
      resolveLanguage: () => "en",
      routing: {
        authStore: storeAllOff,
        connectedProviders: () => ["xai"],
        resolveListeningCandidates: () => [{ provider: "xai", model: "grok-voice-transcribe-2.0", allowed: true }],
        resolveCallConnections,
        resolveTranscriptionChain: () => [],
      },
    });

    const respond = vi.fn();
    await handlers["voice.dictation.start"]({
      params: { sampleRate: 16_000 },
      respond,
      client: { connId: "conn-arc-off", connect: { scopes: ["operator.admin"] } },
      context: { broadcastToConnIds: vi.fn() },
    } as unknown as GatewayRequestHandlerOptions);

    expect(resolveCallConnections).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({
        code: "UNAVAILABLE",
        message: expect.stringContaining("is not used in Arc. Turn it on in its account window."),
        details: expect.objectContaining({
          reason: "not_used_in_arc",
          provider: "xai",
          profileId: "xai:default",
        }),
      }),
    );
    expect(activeDictationSessionCount()).toBe(0);
  });

  it("applies the others check on an outsider's turn while serving the operator's own turn", async () => {
    const storeNoOthers = makeStore({
      arcUse: {
        "xai:default": { allowed: true, by: "operator", at: SETTING_AT },
      },
      othersUse: {
        "xai:default": { allowed: false, by: "operator", at: SETTING_AT },
      },
    });

    // Turn-context resolution matches the chat path:
    // - operator.admin on own chat -> outside: false
    // - non-admin / API key / shared group chat -> outside: true
    expect(
      resolveDictationTurnUseContext({
        client: { connId: "c1", connect: { scopes: ["operator.admin"] } } as GatewayRequestHandlerOptions["client"],
      }),
    ).toEqual({ unattended: false, outside: false });
    expect(
      resolveDictationTurnUseContext({
        client: { connId: "c2", connect: { scopes: ["operator.write"] } } as GatewayRequestHandlerOptions["client"],
      }),
    ).toEqual({ unattended: false, outside: true });
    expect(
      resolveDictationTurnUseContext({
        client: {
          connId: "c3",
          connect: { scopes: ["operator.admin"] },
          internal: { apiKeyCaller: { keyId: "ak_1" } },
        } as unknown as GatewayRequestHandlerOptions["client"],
      }),
    ).toMatchObject({ unattended: false, outside: true });
    expect(
      resolveDictationTurnUseContext({
        client: { connId: "c4", connect: { scopes: ["operator.admin"] } } as GatewayRequestHandlerOptions["client"],
        sessionKey: "agent:main:telegram:group:12345",
      }),
    ).toMatchObject({ unattended: false, outside: true });

    const createLiveSession = vi.fn(() => ({
      connect: async () => {},
      sendPcm16: () => {},
      commit: () => {},
      close: () => {},
    }));
    const handlers = createVoiceDictationHandlers({
      resolveLanguage: () => "en",
      createLiveSession,
      routing: {
        authStore: storeNoOthers,
        connectedProviders: () => ["xai"],
        resolveListeningCandidates: () => [{ provider: "xai", model: "grok-voice-transcribe-2.0", allowed: true }],
        resolveCallConnections: async () => ({
          stt: { provider: "xai", apiKey: "test-key", profileId: "xai:default" }, // secret-scan-ok: unit-test dummy
        }),
        resolveTranscriptionChain: () => [],
      },
    });

    // 1) Outsider turn (group sessionKey) -> refused with not_for_others; live session never opened.
    const respondOutside = vi.fn();
    await handlers["voice.dictation.start"]({
      params: { sampleRate: 16_000, sessionKey: "agent:main:telegram:group:12345" },
      respond: respondOutside,
      client: { connId: "conn-outside", connect: { scopes: ["operator.admin"] } },
      context: { broadcastToConnIds: vi.fn() },
    } as unknown as GatewayRequestHandlerOptions);
    expect(createLiveSession).not.toHaveBeenCalled();
    expect(respondOutside).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({
        code: "UNAVAILABLE",
        // An outsider's turn is told the reason only (T-1207 Done Gate).
        message: "This isn't used for other people's chats.",
        details: expect.objectContaining({
          reason: "not_for_others",
          provider: "xai",
          profileId: "xai:default",
        }),
      }),
    );

    // 2) Operator's own turn -> served on the same account.
    const respondOwner = vi.fn();
    await handlers["voice.dictation.start"]({
      params: { sampleRate: 16_000 },
      respond: respondOwner,
      client: { connId: "conn-owner", connect: { scopes: ["operator.admin"] } },
      context: { broadcastToConnIds: vi.fn() },
    } as unknown as GatewayRequestHandlerOptions);
    expect(createLiveSession).toHaveBeenCalledTimes(1);
    expect(respondOwner).toHaveBeenCalledWith(true, expect.objectContaining({ provider: "xai", mode: "live" }));
    closeDictationSessionsForConn("conn-owner");
    expect(activeDictationSessionCount()).toBe(0);
  });

  it("prefers an allowed sibling account on an outsider's turn and throws DictationAccountUseError when all accounts are refused", async () => {
    const multiStore: AccountUseStore = {
      profiles: {
        "xai:personal": { type: "api_key", provider: "xai", key: "test-key-1" }, // secret-scan-ok: unit-test dummy
        "xai:shared": { type: "api_key", provider: "xai", key: "test-key-2" }, // secret-scan-ok: unit-test dummy
      },
      othersUse: {
        "xai:personal": { allowed: false, by: "operator", at: SETTING_AT },
        "xai:shared": { allowed: true, by: "operator", at: SETTING_AT },
      },
    };
    const resolveCallConnections = vi.fn(async ({ sttCredentialId }: { sttCredentialId?: string }) => ({
      stt: {
        provider: "xai",
        apiKey: "test-key-2", // secret-scan-ok: unit-test dummy
        profileId: sttCredentialId ?? "xai:personal",
      },
    }));

    const plan = await resolveDictationRoutePlan(
      { cfg: {}, turnContext: { unattended: false, outside: true } },
      {
        authStore: multiStore,
        connectedProviders: () => ["xai"],
        resolveListeningCandidates: () => [{ provider: "xai", model: "grok-voice-transcribe-2.0", allowed: true }],
        resolveCallConnections,
        resolveTranscriptionChain: () => [],
      },
    );
    expect(resolveCallConnections).toHaveBeenCalledWith(expect.objectContaining({ sttCredentialId: "xai:shared" }));
    expect(plan.liveCandidates).toHaveLength(1);
    expect(plan.liveCandidates[0].connection.profileId).toBe("xai:shared");

    // Chunked fallback with the same mixed store on an outsider's turn fails closed (skips xai)
    // because provider-access.ts does not receive turnContext and could otherwise pick xai:personal.
    const chunkedOutsidePlan = await resolveDictationRoutePlan(
      { cfg: {}, turnContext: { unattended: false, outside: true } },
      {
        authStore: multiStore,
        connectedProviders: () => [],
        resolveListeningCandidates: () => [],
        resolveTranscriptionChain: () => [
          { provider: "xai", model: "grok-voice-transcribe-2.0" },
          { provider: "player-one-voice", model: "whisper-large-v3-turbo" },
        ],
      },
    );
    expect(chunkedOutsidePlan.chunkedChain).toEqual([
      { provider: "player-one-voice", model: "whisper-large-v3-turbo" },
    ]);
    expect(chunkedOutsidePlan.accountRefusals).toEqual([
      expect.objectContaining({
        provider: "xai",
        profileId: "xai:personal",
        reason: "not_for_others",
      }),
    ]);

    // Same mixed store on the operator's own turn still serves xai in chunked fallback.
    const chunkedOwnerPlan = await resolveDictationRoutePlan(
      { cfg: {}, turnContext: { unattended: false, outside: false } },
      {
        authStore: multiStore,
        connectedProviders: () => [],
        resolveListeningCandidates: () => [],
        resolveTranscriptionChain: () => [{ provider: "xai", model: "grok-voice-transcribe-2.0" }],
      },
    );
    expect(chunkedOwnerPlan.chunkedChain).toEqual([{ provider: "xai", model: "grok-voice-transcribe-2.0" }]);
    expect(chunkedOwnerPlan.accountRefusals).toEqual([]);

    // And when startDictationSession has only refused accounts, it throws DictationAccountUseError with reason=not_for_others.
    await expect(
      startDictationSession(
        {
          connId: "conn-err-type",
          cfg: {},
          turnContext: { unattended: false, outside: true },
          emit: () => {},
        },
        {
          resolveLanguage: () => "en",
          routing: {
            authStore: makeStore({
              othersUse: { "xai:default": { allowed: false, by: "operator", at: SETTING_AT } },
            }),
            connectedProviders: () => ["xai"],
            resolveListeningCandidates: () => [{ provider: "xai", model: "grok-voice-transcribe-2.0", allowed: true }],
            resolveCallConnections: vi.fn(),
            resolveTranscriptionChain: () => [],
          },
        },
      ),
    ).rejects.toBeInstanceOf(DictationAccountUseError);
    expect(activeDictationSessionCount()).toBe(0);
  });
});

// T-1207 Done Gate: dictation refused for the turn words its refusal for that turn. An outsider is told the reason
// only, with no account name or "turn it on"; the operator's own check keeps the account's name.
describe("dictation refusal words for the turn", () => {
  const SETTING_AT = "2026-12-07T08:00:00.000Z";
  const store: AccountUseStore = {
    profiles: {
      "xai:personal": { type: "api_key", provider: "xai", key: "test-key-1" }, // secret-scan-ok: unit-test dummy
    },
    othersUse: { "xai:personal": { allowed: false, by: "operator", at: SETTING_AT } },
    unattendedUse: { "xai:personal": { allowed: false, by: "operator", at: SETTING_AT } },
  };
  const NAMES = /xai|personal|turn it on|account window|key/i;

  it.each([
    ["a pinned account", { provider: "xai", profileId: "xai:personal" }],
    ["the provider's accounts", { provider: "xai" }],
  ])("tells an outside turn the reason only, for %s", (_label, target) => {
    const refusal = checkDictationAccountUse(target, { store, turnContext: { outside: true, unattended: false } });
    expect(refusal).toMatchObject({ reason: "not_for_others" });
    expect(refusal?.message).toBe("This isn't used for other people's chats.");
    expect(refusal?.message).not.toMatch(NAMES);
  });

  it("tells an unattended run of the operator's the account to turn on", () => {
    const refusal = checkDictationAccountUse(
      { provider: "xai", profileId: "xai:personal" },
      { store, turnContext: { outside: false, unattended: true } },
    );
    expect(refusal).toMatchObject({ reason: "not_for_unattended" });
    expect(refusal?.message).toMatch(/turn it on/i);
  });
});

describe("account failure fall-through (T-1207)", () => {
  type FakeLive = LiveSttSession & { params: LiveSttConnectParams; sent: Buffer[]; closed: boolean };

  function fakeLive(p: LiveSttConnectParams): FakeLive {
    const live: FakeLive = {
      params: p,
      sent: [],
      closed: false,
      connect: async () => {},
      sendPcm16: (pcm) => {
        live.sent.push(pcm);
      },
      commit: () => {},
      close: () => {
        live.closed = true;
      },
    };
    return live;
  }

  function routingFor(rows: Array<{ provider: string; model: string }>): DictationManagerDeps["routing"] {
    return {
      connectedProviders: () => rows.map((row) => row.provider),
      resolveListeningCandidates: () => rows.map((row) => ({ ...row, allowed: false })),
      resolveCallConnections: async (params) => ({
        stt: {
          provider: params.sttProvider ?? "",
          apiKey: `k-${params.sttProvider}`, // secret-scan-ok: unit-test dummy
          profileId: `${params.sttProvider}:default`,
        },
      }),
      resolveTranscriptionChain: () => [],
    };
  }

  function creditFailedFrame(): Buffer {
    return Buffer.from(
      JSON.stringify({
        type: "conversation.item.input_audio_transcription.failed",
        item_id: "item_1",
        error: { code: "credit_balance_exhausted", message: "Your credit balance is too low (key sk-...abcd)." },
      }),
    );
  }

  it("records the account that is out of credit, and not the one the take moved to", async () => {
    await withStateDirEnv("dictation-account-failure-", async () => {
      const key = (provider: string) => ({ type: "api_key" as const, provider, key: `test-${provider}` }); // secret-scan-ok: inert fixture
      saveAuthProfileStore({
        version: 1,
        profiles: { "openai:default": key("openai"), "elevenlabs:default": key("elevenlabs") },
      });
      const opened: FakeLive[] = [];
      const started = await startDictationSession(
        { connId: "conn-account-recorded", cfg: {}, emit: () => {} },
        {
          resolveLanguage: () => "en",
          createLiveSession: (p) => {
            const live = fakeLive(p);
            opened.push(live);
            return live;
          },
          routing: routingFor([
            { provider: "openai", model: "gpt-transcribe" },
            { provider: "elevenlabs", model: "scribe_v2_realtime" },
          ]),
        },
      );
      expect(started.provider).toBe("openai");
      opened[0].params.callbacks.onError({ code: "credit_balance_exhausted", message: "broke", fatal: false });

      await vi.waitFor(() =>
        expect(ensureAuthProfileStore().usageStats?.["openai:default"]?.disabledReason).toBe("billing"),
      );
      // What the next start's account choice reads.
      expect(isProfileInCooldown(ensureAuthProfileStore(), "openai:default")).toBe(true);
      expect(isProfileInCooldown(ensureAuthProfileStore(), "elevenlabs:default")).toBe(false);
      closeDictationSessionsForConn("conn-account-recorded");
    });
  });

  it("moves an OpenAI take that is out of credit to the next live candidate and replays its audio", async () => {
    const sockOai = new FakeSocket();
    const others: FakeLive[] = [];
    const events: DictationEventPayload[] = [];
    const pending = startDictationSession(
      { connId: "conn-t1207-move", cfg: {}, emit: (e) => events.push(e) },
      {
        resolveLanguage: () => "en",
        createLiveSession: (p) => {
          if (p.provider === "openai") {
            return new OpenAiLiveSttSession(p, () => sockOai as unknown as WebSocket);
          }
          const live = fakeLive(p);
          others.push(live);
          return live;
        },
        routing: routingFor([
          { provider: "openai", model: "gpt-transcribe" },
          { provider: "elevenlabs", model: "scribe_v2_realtime" },
        ]),
      },
    );
    await new Promise((r) => setTimeout(r, 5));
    sockOai.emit("open");
    const started = await pending;
    expect(started.provider).toBe("openai");

    const first = Buffer.alloc(3200, 1);
    const second = Buffer.alloc(3200, 2);
    await pushDictationAudio({ connId: "conn-t1207-move", dictationId: started.dictationId, audio: first });
    await pushDictationAudio({ connId: "conn-t1207-move", dictationId: started.dictationId, audio: second });

    sockOai.emit("message", creditFailedFrame());
    await vi.waitFor(() => expect(events.some((e) => e.kind === "provider_changed")).toBe(true));

    expect(sockOai.closed).toBe(true);
    expect(others).toHaveLength(1);
    const eleven = others[0];
    expect(eleven.params.provider).toBe("elevenlabs");
    expect(eleven.params.apiKey).toBe("k-elevenlabs");
    expect(eleven.sent).toEqual([first, second]);
    const changed = events.find((e) => e.kind === "provider_changed");
    expect(changed).toMatchObject({
      dictationId: started.dictationId,
      provider: "elevenlabs",
      providerName: "ElevenLabs",
      model: "scribe_v2_realtime",
    });
    expect(changed?.kind === "provider_changed" ? changed.message : "").toContain("OpenAI is out of credit");
    // The provider's own message (which can echo a masked key) never reaches the browser.
    expect(JSON.stringify(events)).not.toContain("sk-");
    expect(events.some((e) => e.kind === "error")).toBe(false);

    // A late frame from the dropped OpenAI socket is ignored; the new transcriber's finals flow.
    sockOai.emit(
      "message",
      Buffer.from(JSON.stringify({ type: "conversation.item.input_audio_transcription.delta", delta: "stale" })),
    );
    eleven.params.callbacks.onFinal("heard by eleven");
    expect(events.filter((e) => e.kind === "interim")).toEqual([]);
    expect(events.filter((e) => e.kind === "final")).toEqual([
      { dictationId: started.dictationId, kind: "final", text: "heard by eleven" },
    ]);

    const third = Buffer.alloc(3200, 3);
    await pushDictationAudio({ connId: "conn-t1207-move", dictationId: started.dictationId, audio: third });
    expect(eleven.sent).toEqual([first, second, third]);

    await stopDictationSession(
      { connId: "conn-t1207-move", dictationId: started.dictationId },
      { stopFlushTimeoutMs: 5 },
    );
    expect(activeDictationSessionCount()).toBe(0);
  });

  it("never moves to a candidate the account-use gate refused for the take", async () => {
    const opened: FakeLive[] = [];
    const events: DictationEventPayload[] = [];
    const started = await startDictationSession(
      { connId: "conn-t1207-refused", cfg: {}, emit: (e) => events.push(e) },
      {
        resolveLanguage: () => "en",
        createLiveSession: (p) => {
          const live = fakeLive(p);
          opened.push(live);
          return live;
        },
        routing: {
          ...routingFor([
            { provider: "openai", model: "gpt-transcribe" },
            { provider: "xai", model: "grok-voice-transcribe-2.0" },
            { provider: "elevenlabs", model: "scribe_v2_realtime" },
          ]),
          accountUseRefusal: (target) => (target.provider === "xai" ? "xAI is switched off in Arc." : undefined),
        },
      },
    );
    expect(started.provider).toBe("openai");
    opened[0].params.callbacks.onError({ code: "credit_balance_exhausted", message: "broke", fatal: false });
    await vi.waitFor(() => expect(events.some((e) => e.kind === "provider_changed")).toBe(true));

    expect(opened.map((live) => live.params.provider)).toEqual(["openai", "elevenlabs"]);
    expect(events.find((e) => e.kind === "provider_changed")).toMatchObject({ provider: "elevenlabs" });
    cancelDictationSession({ connId: "conn-t1207-refused", dictationId: started.dictationId });
    expect(activeDictationSessionCount()).toBe(0);
  });

  it("ends the take with a plain fatal error when no other live provider is left", async () => {
    const sockOai = new FakeSocket();
    const events: DictationEventPayload[] = [];
    const pending = startDictationSession(
      { connId: "conn-t1207-none", cfg: {}, emit: (e) => events.push(e) },
      {
        resolveLanguage: () => "en",
        createLiveSession: (p) => new OpenAiLiveSttSession(p, () => sockOai as unknown as WebSocket),
        routing: routingFor([{ provider: "openai", model: "gpt-transcribe" }]),
      },
    );
    await new Promise((r) => setTimeout(r, 5));
    sockOai.emit("open");
    const started = await pending;

    sockOai.emit("message", creditFailedFrame());
    await vi.waitFor(() => expect(activeDictationSessionCount()).toBe(0));

    const errors = events.filter((e) => e.kind === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ dictationId: started.dictationId, code: "no_live_provider", fatal: true });
    expect(errors[0].kind === "error" ? errors[0].message : "").toBe(
      "OpenAI is out of credit or quota, and no other live voice provider is available for dictation.",
    );
    expect(events.find((e) => e.kind === "closed")).toMatchObject({ reason: "upstream_closed" });
    expect(sockOai.closed).toBe(true);
  });

  it("skips a next candidate that cannot connect and keeps replay to its byte bound", async () => {
    const opened: FakeLive[] = [];
    const events: DictationEventPayload[] = [];
    const started = await startDictationSession(
      { connId: "conn-t1207-bound", cfg: {}, sampleRate: 8_000, emit: (e) => events.push(e) },
      {
        resolveLanguage: () => "en",
        createLiveSession: (p) => {
          const live = fakeLive(p);
          if (p.provider === "xai" && opened.length > 0) {
            live.connect = async () => {
              throw new Error("401");
            };
          }
          opened.push(live);
          return live;
        },
        routing: routingFor([
          { provider: "elevenlabs", model: "scribe_v2_realtime" },
          { provider: "xai", model: "grok-voice-transcribe-2.0" },
          { provider: "openai", model: "gpt-transcribe" },
        ]),
      },
    );
    // 8 kHz PCM16 for 30 s is 480,000 bytes: five 128 KiB frames keep only the last three.
    const frames = [1, 2, 3, 4, 5].map((n) => Buffer.alloc(128 * 1024, n));
    for (const audio of frames) {
      await pushDictationAudio({ connId: "conn-t1207-bound", dictationId: started.dictationId, audio });
    }
    opened[0].params.callbacks.onError({ code: "quota_exceeded", message: "quota", fatal: true });
    await vi.waitFor(() => expect(events.some((e) => e.kind === "provider_changed")).toBe(true));

    expect(opened.map((live) => live.params.provider)).toEqual(["elevenlabs", "xai", "openai"]);
    expect(opened[1].closed).toBe(true);
    expect(opened[2].sent).toEqual(frames.slice(2));
    expect(events.find((e) => e.kind === "provider_changed")).toMatchObject({ provider: "openai" });
    // A non-account error from the new transcriber still goes to the browser as before.
    opened[2].params.callbacks.onError({ code: "openai_stt_error", message: "glitch", fatal: false });
    expect(events.filter((e) => e.kind === "error")).toEqual([
      { dictationId: started.dictationId, kind: "error", code: "openai_stt_error", message: "glitch", fatal: false },
    ]);
    cancelDictationSession({ connId: "conn-t1207-bound", dictationId: started.dictationId });
    expect(activeDictationSessionCount()).toBe(0);
  });
});

describe("Chunked dictation silence skip & trim (T-1212)", () => {
  afterEach(() => {
    closeDictationSessionsForConn("conn-t1212-silence");
  });

  function makeTonePcm16(durationMs: number, amplitude: number): Buffer {
    const samples = Math.round((durationMs / 1_000) * AUDIO_SILENCE_SAMPLE_RATE);
    const buf = Buffer.alloc(samples * 2);
    for (let i = 0; i < samples; i += 1) {
      const s = Math.sin((2 * Math.PI * 440 * i) / AUDIO_SILENCE_SAMPLE_RATE) * amplitude;
      buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, s)) * 32_767), i * 2);
    }
    return buf;
  }

  it("skips a pure-silence final chunk and trims trailing silence on a silence-ended chunk", async () => {
    const events: DictationEventPayload[] = [];
    const seenMimes: Array<string | undefined> = [];
    const seenByteLengths: number[] = [];
    const transcribeFile = vi.fn(async (params: { filePath: string; mime?: string }) => {
      const stat = await (await import("node:fs/promises")).stat(params.filePath);
      seenMimes.push(params.mime);
      seenByteLengths.push(stat.size);
      return { text: "Real spoken line.", provider: "player-one-voice", model: "whisper-large-v3-turbo" };
    });

    const started = await startDictationSession(
      { connId: "conn-t1212-silence", cfg: {}, emit: (e) => events.push(e) },
      {
        resolveLanguage: () => "en",
        routing: {
          connectedProviders: () => [],
          resolveListeningCandidates: () => [],
          resolveTranscriptionChain: () => [{ provider: "player-one-voice", model: "whisper-large-v3-turbo" }],
        },
      },
    );
    expect(started.mode).toBe("chunked");

    const decodePcm16 = async (filePath: string) => tryDecodePcm16WavBuffer(fs.readFileSync(filePath))!.pcm16;

    // Chunk 1: 1 s speech followed by 2 s trailing silence -> trimmed to ~1.25 s WAV before transcribing.
    const speechWithTail = encodePcm16Wav(
      Buffer.concat([makeTonePcm16(1_000, 0.16), Buffer.alloc(AUDIO_SILENCE_SAMPLE_RATE * 2 * 2)]),
    );
    await pushDictationAudio(
      { connId: "conn-t1212-silence", dictationId: started.dictationId, audio: speechWithTail, mimeType: "audio/wav" },
      { transcribeFile: transcribeFile as never, decodePcm16 },
    );

    // Chunk 2 (silent final chunk on Stop / Auto-send): 2 s pure silence -> skipped completely, never calls STT.
    const pureSilence = encodePcm16Wav(Buffer.alloc(AUDIO_SILENCE_SAMPLE_RATE * 2 * 2));
    await pushDictationAudio(
      { connId: "conn-t1212-silence", dictationId: started.dictationId, audio: pureSilence, mimeType: "audio/wav" },
      { transcribeFile: transcribeFile as never, decodePcm16 },
    );

    await stopDictationSession({ connId: "conn-t1212-silence", dictationId: started.dictationId });

    expect(transcribeFile).toHaveBeenCalledTimes(1);
    expect(seenMimes).toEqual(["audio/wav"]);
    expect(seenByteLengths[0]).toBeLessThan(speechWithTail.byteLength / 2);
    expect(events.filter((e) => e.kind === "interim").map((e) => (e.kind === "interim" ? e.text : ""))).toEqual([
      "Real spoken line.",
    ]);
    expect(activeDictationSessionCount()).toBe(0);
  });
});

describe("Dictation turnContext forwarding & non-owner refusal (T-1212)", () => {
  afterEach(() => {
    for (const connId of ["conn-t1212-owner", "conn-t1212-non-owner", "conn-t1212-group", "conn-t1212-chunk-scope"]) {
      closeDictationSessionsForConn(connId);
    }
  });
  const SETTING_AT = "2026-12-07T08:00:00.000Z";

  it("forwards the authenticated operator turnContext to connectedVoiceProviders, resolveVoiceCallConnections, and transcriptionChain, never synthesizing a default", async () => {
    const store: AccountUseStore = {
      profiles: {
        "elevenlabs:default": { type: "api_key", provider: "elevenlabs", key: "test-el-key" }, // secret-scan-ok: unit-test dummy
      },
      othersUse: {
        "elevenlabs:default": { allowed: false, by: "operator", at: SETTING_AT },
      },
    };

    // Simulate real connectedVoiceProviders / resolveVoiceCallConnections / transcriptionChain
    // failing closed whenever turnContext is absent or outside=true (as providerAccessStatus does).
    const isOperatorTurn = (tc: unknown) =>
      typeof tc === "object" && tc !== null && "outside" in tc && (tc as { outside?: boolean }).outside === false;

    const seenConnectedTurn: Array<unknown> = [];
    const seenResolveTurn: Array<unknown> = [];
    const seenChainScope: Array<unknown> = [];

    const makeDeps = (): DictationRoutingDeps => ({
      authStore: store,
      connectedProviders: (p) => {
        seenConnectedTurn.push(p?.turnContext);
        return isOperatorTurn(p?.turnContext) ? ["elevenlabs"] : [];
      },
      resolveListeningCandidates: (connected) =>
        connected.includes("elevenlabs")
          ? [{ provider: "elevenlabs", model: "scribe_v2_realtime", allowed: true }]
          : [],
      resolveCallConnections: async (p) => {
        seenResolveTurn.push(p.turnContext);
        if (!isOperatorTurn(p.turnContext)) {
          throw new Error("refused: not_for_others");
        }
        return {
          stt: { provider: p.sttProvider!, apiKey: "test-el-key", profileId: "elevenlabs:default" }, // secret-scan-ok: unit-test dummy
        };
      },
      resolveTranscriptionChain: () => {
        seenChainScope.push(currentTurnUseScope());
        return isOperatorTurn(currentTurnUseScope())
          ? [{ provider: "elevenlabs", model: "scribe_v2" }]
          : [{ provider: "player-one-voice", model: "whisper-large-v3-turbo" }];
      },
    });

    // 1) Authenticated owner connection on an inside local session -> live ElevenLabs selected.
    const createLiveSession = vi.fn((p: LiveSttConnectParams) => {
      const sock = new FakeSocket();
      const live = new ElevenLabsLiveSttSession(p, () => sock as unknown as WebSocket);
      setTimeout(() => sock.emit("open"), 0);
      return live;
    });
    const handlers = createVoiceDictationHandlers({
      resolveLanguage: () => "en",
      createLiveSession,
      routing: makeDeps(),
    });

    const respondOwner = vi.fn();
    await handlers["voice.dictation.start"]({
      params: { sampleRate: 16_000, sessionKey: "agent:local-lead:subagent:a2a-test" },
      respond: respondOwner,
      client: { connId: "conn-t1212-owner", connect: { scopes: ["operator.admin"] } },
      context: { broadcastToConnIds: vi.fn() },
    } as unknown as GatewayRequestHandlerOptions);
    expect(respondOwner).toHaveBeenCalledWith(
      true,
      expect.objectContaining({ mode: "live", provider: "elevenlabs", model: "scribe_v2_realtime" }),
    );
    expect(seenConnectedTurn.at(-1)).toMatchObject({ outside: false, unattended: false });
    expect(seenResolveTurn.at(-1)).toMatchObject({ outside: false, unattended: false });
    expect(seenChainScope.at(-1)).toMatchObject({ outside: false, unattended: false });
    closeDictationSessionsForConn("conn-t1212-owner");

    // 2) Non-owner connection (missing operator.admin scope) -> judged outside; ElevenLabs refused, never promoted to live.
    const respondNonOwner = vi.fn();
    await handlers["voice.dictation.start"]({
      params: { sampleRate: 16_000, sessionKey: "agent:main:main" },
      respond: respondNonOwner,
      client: { connId: "conn-t1212-non-owner", connect: { scopes: ["operator.write"] } },
      context: { broadcastToConnIds: vi.fn() },
    } as unknown as GatewayRequestHandlerOptions);
    expect(seenConnectedTurn.at(-1)).toMatchObject({ outside: true, unattended: false });
    expect(seenChainScope.at(-1)).toMatchObject({ outside: true, unattended: false });
    expect(respondNonOwner).toHaveBeenCalledWith(
      true,
      expect.objectContaining({ mode: "chunked", provider: "player-one-voice" }),
    );
    closeDictationSessionsForConn("conn-t1212-non-owner");

    // 3) Owner connection on an outside/group session -> judged outside; ElevenLabs refused.
    const respondGroup = vi.fn();
    await handlers["voice.dictation.start"]({
      params: { sampleRate: 16_000, sessionKey: "agent:main:telegram:group:999" },
      respond: respondGroup,
      client: { connId: "conn-t1212-group", connect: { scopes: ["operator.admin"] } },
      context: { broadcastToConnIds: vi.fn() },
    } as unknown as GatewayRequestHandlerOptions);
    expect(seenConnectedTurn.at(-1)).toMatchObject({ outside: true, unattended: false });
    expect(respondGroup).toHaveBeenCalledWith(
      true,
      expect.objectContaining({ mode: "chunked", provider: "player-one-voice" }),
    );
    closeDictationSessionsForConn("conn-t1212-group");

    // 4) Direct resolveDictationRoutePlan with NO turnContext -> never synthesizes a default operator turn (stays undefined / fail-closed).
    const planNoTurn = await resolveDictationRoutePlan({ cfg: {} }, makeDeps());
    expect(seenConnectedTurn.at(-1)).toBeUndefined();
    expect(seenChainScope.at(-1)).toBeUndefined();
    expect(planNoTurn.liveCandidates).toEqual([]);
    expect(planNoTurn.chunkedChain).toEqual([{ provider: "player-one-voice", model: "whisper-large-v3-turbo" }]);
    expect(activeDictationSessionCount()).toBe(0);
  });

  it("carries the session turnContext into chunked pushDictationAudio via runInTurnUseScope", async () => {
    const scopesSeen: Array<unknown> = [];
    const transcribeFile = vi.fn(async () => {
      scopesSeen.push(currentTurnUseScope() ?? null);
      return { text: "Chunked line.", provider: "player-one-voice", model: "whisper-large-v3-turbo" };
    });

    const started = await startDictationSession(
      {
        connId: "conn-t1212-chunk-scope",
        cfg: {},
        turnContext: { outside: false, unattended: false },
        emit: () => {},
      },
      {
        resolveLanguage: () => "en",
        routing: {
          connectedProviders: () => [],
          resolveListeningCandidates: () => [],
          resolveTranscriptionChain: () => [{ provider: "player-one-voice", model: "whisper-large-v3-turbo" }],
        },
      },
    );
    await pushDictationAudio(
      {
        connId: "conn-t1212-chunk-scope",
        dictationId: started.dictationId,
        audio: Buffer.from("fake-chunk"),
        mimeType: "audio/webm",
      },
      {
        transcribeFile: transcribeFile as never,
        prepareAudio: async () => ({ kind: "original" }),
      },
    );
    await stopDictationSession({ connId: "conn-t1212-chunk-scope", dictationId: started.dictationId });
    expect(scopesSeen).toEqual([{ outside: false, unattended: false }]);
    expect(activeDictationSessionCount()).toBe(0);
  });
});

function loadRealRequestWavPcm16(): Buffer {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const wavPath = path.resolve(here, "../../../../scripts/voice-smoke/request.wav");
  const buf = fs.readFileSync(wavPath);
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const id = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    offset += 8;
    if (id === "data") {
      return Buffer.from(buf.subarray(offset, Math.min(offset + size, buf.length)));
    }
    offset += size + (size % 2);
  }
  throw new Error("Could not find data chunk in scripts/voice-smoke/request.wav");
}

describe("ElevenLabsLiveSttSession readiness, pacing & bounded pre-ready queue (T-1212)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("buffers pre-session_started PCM from request.wav, coalesces and paces flush, and commits only after draining", async () => {
    vi.useFakeTimers();
    const realPcm = loadRealRequestWavPcm16();
    // 24 × 64 ms frames = 1.536 s of real recorded speech starting at 0 ms.
    const frameBytes = 2048;
    const frames: Buffer[] = [];
    for (let i = 0; i < 24; i += 1) {
      frames.push(realPcm.subarray(i * frameBytes, (i + 1) * frameBytes));
    }
    const expectedAll = Buffer.concat(frames);

    const sock = new FakeSocket();
    const sentRecords: Array<{
      atMs: number;
      payload: { message_type: string; audio_base_64?: string; commit?: boolean };
    }> = [];
    sock.send = (data: string | Buffer) => {
      sentRecords.push({
        atMs: Date.now(),
        payload: JSON.parse(typeof data === "string" ? data : data.toString("utf8")),
      });
    };

    const session = new ElevenLabsLiveSttSession(
      {
        provider: "elevenlabs",
        model: "scribe_v2_realtime",
        apiKey: "test-key", // secret-scan-ok: unit-test dummy
        sampleRate: 16_000,
        callbacks: {
          onInterim: () => {},
          onFinal: () => {},
          onError: () => {},
          onClose: () => {},
        },
      },
      () => sock as unknown as WebSocket,
    );

    const connectP = session.connect();
    sock.emit("open");
    await connectP;

    // Push all 24 frames + commit BEFORE session_started arrives -> nothing sent prematurely!
    for (const f of frames) {
      session.sendPcm16(f);
    }
    session.commit();
    expect(sentRecords).toHaveLength(0);

    // session_started arrives -> first coalesced chunk (<= 250 ms) sends immediately, rest paced by ELEVENLABS_MIN_SEND_INTERVAL_MS.
    sock.emit("message", Buffer.from(JSON.stringify({ message_type: "session_started", session_id: "el-1" })));
    expect(sentRecords).toHaveLength(1);
    expect(sentRecords[0].payload.commit).toBe(false);

    // Advance through the paced drain.
    await vi.advanceTimersByTimeAsync(1_000);

    const audioFrames = sentRecords.filter((r) => r.payload.commit === false);
    const commitFrames = sentRecords.filter((r) => r.payload.commit === true);
    expect(commitFrames).toHaveLength(1);
    // Commit MUST arrive strictly after all audio chunks have been sent.
    expect(sentRecords[sentRecords.length - 1].payload.commit).toBe(true);
    // Coalesced into ~250 ms frames (24 * 64 ms = 1536 ms -> >= 6 paced frames, never 24 burst frames in 0 ms).
    const maxChunkBytes = Math.round((16_000 * 2 * ELEVENLABS_MAX_COALESCED_MS) / 1000);
    expect(audioFrames.length).toBeGreaterThanOrEqual(6);
    expect(audioFrames.length).toBeLessThan(24);
    for (let i = 0; i < audioFrames.length; i += 1) {
      const decoded = Buffer.from(audioFrames[i].payload.audio_base_64 ?? "", "base64");
      expect(decoded.length).toBeLessThanOrEqual(maxChunkBytes);
      if (i > 0) {
        expect(audioFrames[i].atMs - audioFrames[i - 1].atMs).toBeGreaterThanOrEqual(ELEVENLABS_MIN_SEND_INTERVAL_MS);
      }
    }
    // Concatenated PCM matches request.wav byte-for-byte in exact chronological order.
    const reconstructed = Buffer.concat(audioFrames.map((r) => Buffer.from(r.payload.audio_base_64 ?? "", "base64")));
    expect(reconstructed.equals(expectedAll)).toBe(true);
    session.close();
  });

  it("caps pre-ready buffered audio (drops oldest, keeps newest), supports fallback readiness, and clears on close", async () => {
    vi.useFakeTimers();
    const realPcm = loadRealRequestWavPcm16();
    const maxBytes = Math.round((16_000 * 2 * ELEVENLABS_MAX_PENDING_MS) / 1000);
    const chunkBytes = 16_000 * 2; // 1 s chunks

    // 1) Over-cap pre-ready push -> drops oldest chunks, keeps newest 10 s, flushes after fallback readiness timer.
    const sock = new FakeSocket();
    const sentAudio: Buffer[] = [];
    sock.send = (data: string | Buffer) => {
      const parsed = JSON.parse(typeof data === "string" ? data : data.toString("utf8")) as {
        audio_base_64?: string;
        commit?: boolean;
      };
      if (parsed.audio_base_64) {
        sentAudio.push(Buffer.from(parsed.audio_base_64, "base64"));
      }
    };
    const session = new ElevenLabsLiveSttSession(
      {
        provider: "elevenlabs",
        model: "scribe_v2_realtime",
        apiKey: "test-key", // secret-scan-ok: unit-test dummy
        sampleRate: 16_000,
        callbacks: { onInterim: () => {}, onFinal: () => {}, onError: () => {}, onClose: () => {} },
      },
      () => sock as unknown as WebSocket,
    );
    const p = session.connect();
    sock.emit("open");
    await p;

    // Push 13 × 1 s tagged real-PCM chunks (> 10 s cap).
    for (let sec = 0; sec < 13; sec += 1) {
      const slice = Buffer.alloc(chunkBytes);
      realPcm.copy(slice, 0, 0, Math.min(chunkBytes, realPcm.length));
      slice.writeUInt16LE(sec, 0);
      session.sendPcm16(slice);
    }
    expect(sentAudio).toHaveLength(0);

    // Fallback readiness timer fires after ELEVENLABS_READY_FALLBACK_MS even without session_started.
    await vi.advanceTimersByTimeAsync(ELEVENLABS_READY_FALLBACK_MS + 3_000);
    const combined = Buffer.concat(sentAudio);
    expect(combined.length).toBe(maxBytes);
    // Oldest 3 seconds (0, 1, 2) dropped; newest 10 seconds (3..12) kept in order.
    expect(combined.readUInt16LE(0)).toBe(3);
    expect(combined.readUInt16LE(combined.length - chunkBytes)).toBe(12);
    session.close();

    // 2) Close before readiness -> clears queue and timers, sends NOTHING.
    const sock2 = new FakeSocket();
    const session2 = new ElevenLabsLiveSttSession(
      {
        provider: "elevenlabs",
        model: "scribe_v2_realtime",
        apiKey: "test-key", // secret-scan-ok: unit-test dummy
        sampleRate: 16_000,
        callbacks: { onInterim: () => {}, onFinal: () => {}, onError: () => {}, onClose: () => {} },
      },
      () => sock2 as unknown as WebSocket,
    );
    const p2 = session2.connect();
    sock2.emit("open");
    await p2;
    session2.sendPcm16(realPcm.subarray(0, 4096));
    session2.close();
    await vi.advanceTimersByTimeAsync(ELEVENLABS_READY_FALLBACK_MS + 500);
    expect(sock2.sent).toEqual([]);
  });
});
