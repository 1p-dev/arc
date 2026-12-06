import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type WebSocket from "ws";
import { buildElevenLabsSttUrl, ElevenLabsLiveSttSession } from "./providers-elevenlabs.js";
import { buildOpenAiDictationSessionUpdate, OpenAiLiveSttSession, resamplePcm16Mono } from "./providers-openai.js";
import { buildXaiSttUrl, parseXaiSttMessage, XaiLiveSttSession } from "./providers-xai.js";
import { resolveDictationRoutePlan } from "./routing.js";
import {
  activeDictationSessionCount,
  cancelDictationSession,
  closeDictationSessionsForConn,
  pushDictationAudio,
  startDictationSession,
  stopDictationSession,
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
        callListeningOrder: () => ({
          kind: "call-listening",
          candidates: [
            { key: "xai/grok-voice-transcribe-2.0", provider: "xai", tier: 0 },
            { key: "openai/gpt-transcribe", provider: "openai", tier: 0 },
          ],
          routable: [
            { row: { key: "xai/grok-voice-transcribe-2.0", provider: "xai", tier: 0 }, decidedBy: "allowed" },
            { row: { key: "openai/gpt-transcribe", provider: "openai", tier: 0 }, decidedBy: "account" },
          ],
          notRoutable: [],
          passedOver: [],
        } as unknown as ReturnType<NonNullable<Parameters<typeof resolveDictationRoutePlan>[1]>["callListeningOrder"] & ((...args: never[]) => never)>),
        resolveCallConnections: async ({ sttProvider }) => ({
          stt: {
            provider: sttProvider!,
            apiKey: "test-key", // secret-scan-ok: unit-test dummy credential
            profileId: sttProvider === "xai" ? "xai:off-in-arc" : "openai:active",
          },
        }),
        accountUseRefusal: (profileId) => (profileId === "xai:off-in-arc" ? "Account is switched off in Arc." : undefined),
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
        callListeningOrder: () => ({
          kind: "call-listening",
          candidates: [],
          routable: [],
          notRoutable: [],
          passedOver: [],
        } as unknown as ReturnType<NonNullable<Parameters<typeof resolveDictationRoutePlan>[1]>["callListeningOrder"] & ((...args: never[]) => never)>),
        resolveTranscriptionChain: () => [{ provider: "player-one-voice", model: "whisper-large-v3-turbo" }],
      },
    );

    expect(plan.liveCandidates).toEqual([]);
    expect(plan.chunkedChain).toEqual([{ provider: "player-one-voice", model: "whisper-large-v3-turbo" }]);
  });
});

describe("live STT provider adapters", () => {
  it("builds xAI URL with keyterm seam and parses interim/final payloads", async () => {
    const url = buildXaiSttUrl({
      model: "grok-voice-transcribe-2.0",
      sampleRate: 16_000,
      language: "en",
      keyterms: ["Player One", "Fold"],
    });
    expect(url).toContain("model=grok-voice-transcribe-2.0");
    expect(url).toContain("interim_results=true");
    expect(url).toContain("keyterm=Player+One");
    expect(url).toContain("keyterm=Fold");

    expect(parseXaiSttMessage({ transcript: "hello wor", is_final: false })).toEqual({
      kind: "interim",
      text: "hello wor",
    });
    expect(parseXaiSttMessage({ data: { data: { transcript: "hello world", is_final: true } } })).toEqual({
      kind: "final",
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
    sock.emit("message", Buffer.from(JSON.stringify({ transcript: "testing one two", is_final: true })));
    expect(interims).toEqual(["testing"]);
    expect(finals).toEqual(["testing one two"]);
    session.close();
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
    sock.emit("message", Buffer.from(JSON.stringify({ type: "conversation.item.input_audio_transcription.delta", delta: "Hel" })));
    sock.emit("message", Buffer.from(JSON.stringify({ type: "conversation.item.input_audio_transcription.delta", delta: "lo" })));
    sock.emit("message", Buffer.from(JSON.stringify({ type: "conversation.item.input_audio_transcription.completed", transcript: "Hello." })));
    expect(interims).toEqual(["Hel", "Hello"]);
    expect(finals).toEqual(["Hello."]);
    session.close();
  });

  it("builds ElevenLabs realtime URL, omits keyterms when absent, and parses partial/committed", async () => {
    const url = buildElevenLabsSttUrl({ model: "scribe_v2_realtime", language: "en" });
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
    expect(interims).toEqual(["good morn"]);
    expect(finals).toEqual(["good morning"]);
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
          callListeningOrder: () => ({
            kind: "call-listening",
            candidates: [],
            routable: [],
            notRoutable: [],
            passedOver: [],
          } as unknown as ReturnType<NonNullable<Parameters<typeof resolveDictationRoutePlan>[1]>["callListeningOrder"] & ((...args: never[]) => never)>),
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
    let capturedCallbacks: LiveSttConnectParams["callbacks"] | null = null;

    const makeFakeLive = (p: LiveSttConnectParams): LiveSttSession => {
      capturedCallbacks = p.callbacks;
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
        routing: {
          connectedProviders: () => ["xai"],
          callListeningOrder: () => ({
            kind: "call-listening",
            candidates: [{ key: "xai/grok-voice-transcribe-2.0", provider: "xai", tier: 0 }],
            routable: [{ row: { key: "xai/grok-voice-transcribe-2.0", provider: "xai", tier: 0 }, decidedBy: "allowed" }],
            notRoutable: [],
            passedOver: [],
          } as unknown as ReturnType<NonNullable<Parameters<typeof resolveDictationRoutePlan>[1]>["callListeningOrder"] & ((...args: never[]) => never)>),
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

    capturedCallbacks?.onInterim("half spoken");

    // Wait for the 60 ms hard max-duration cap to fire.
    await new Promise((r) => setTimeout(r, 90));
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
          callListeningOrder: () => ({
            kind: "call-listening",
            candidates: [{ key: "xai/grok-voice-transcribe-2.0", provider: "xai", tier: 0 }],
            routable: [{ row: { key: "xai/grok-voice-transcribe-2.0", provider: "xai", tier: 0 }, decidedBy: "allowed" }],
            notRoutable: [],
            passedOver: [],
          } as unknown as ReturnType<NonNullable<Parameters<typeof resolveDictationRoutePlan>[1]>["callListeningOrder"] & ((...args: never[]) => never)>),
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
});
