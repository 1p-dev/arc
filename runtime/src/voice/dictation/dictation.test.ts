import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type WebSocket from "ws";
import { createVoiceDictationHandlers } from "../../gateway/server-methods/voice-dictation.js";
import type { GatewayRequestHandlerOptions } from "../../gateway/server-methods/types.js";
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
        accountUseRefusal: ({ provider }) =>
          provider === "openai" ? "OpenAI is switched off in Arc." : undefined,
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
    sock.emit("message", Buffer.from(JSON.stringify({ transcript: "testing one two", is_final: true, speech_final: true })));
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
    sock.emit("message", Buffer.from(JSON.stringify({ type: "conversation.item.input_audio_transcription.completed", item_id: "item-1", transcript: "Hello." })));
    // Duplicate completed for same item_id must not emit a second final.
    sock.emit("message", Buffer.from(JSON.stringify({ type: "conversation.item.input_audio_transcription.completed", item_id: "item-1", transcript: "Hello." })));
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
    sock.emit("message", Buffer.from(JSON.stringify({ message_type: "committed_transcript_with_timestamps", text: "good morning" })));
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
        routing: {
          connectedProviders: () => ["xai"],
          resolveListeningCandidates: () => [
            { provider: "xai", model: "grok-voice-transcribe-2.0", allowed: true },
          ],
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
          resolveListeningCandidates: () => [
            { provider: "xai", model: "grok-voice-transcribe-2.0", allowed: true },
          ],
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
          resolveListeningCandidates: () => [
            { provider: "xai", model: "grok-voice-transcribe-2.0", allowed: true },
          ],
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
        resolveListeningCandidates: () => [
          { provider: "xai", model: "grok-voice-transcribe-2.0", allowed: true },
        ],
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
        resolveListeningCandidates: () => [
          { provider: "elevenlabs", model: "scribe_v2_realtime", allowed: true },
        ],
        resolveCallConnections: async () => ({
          stt: { provider: "elevenlabs", apiKey: "k", profileId: "elevenlabs:default" }, // secret-scan-ok: unit-test dummy
        }),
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
});
