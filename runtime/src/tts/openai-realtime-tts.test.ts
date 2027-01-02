import http, { type IncomingMessage } from "node:http";
import net from "node:net";
import { EnvHttpProxyAgent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket as WsSocket } from "ws";
import { buildOpenAISpeechProvider } from "../../extensions/openai/speech-provider.js";
import { rawDataToString } from "../infra/ws.js";
import {
  clampOpenAIRealtimeSpeed,
  encodePcm24kMono,
  isOpenAIRealtimeReasoningModel,
  isWavBuffer,
  OPENAI_REALTIME_SAMPLE_RATE,
  OPENAI_REALTIME_TTS_INSTRUCTIONS,
  OPENAI_REALTIME_TTS_MODEL,
  openaiRealtimeTTS,
  resolveOpenAIRealtimeTtsModel,
  resolveOpenAIRealtimeVoice,
  setOpenAIRealtimeTtsTransportForTest,
  wrapPcm24kMonoWav,
} from "./openai-realtime-tts.js";
import { isValidOpenAIModel, isValidOpenAIVoice, openaiTTS, resolveOpenAITtsInstructions } from "./tts-core.js";

type CapturedConnection = {
  url: string;
  headers: IncomingMessage["headers"];
  messages: Array<Record<string, unknown>>;
};

async function withMockRealtimeServer(
  onMessage: (ws: WsSocket, msg: Record<string, unknown>, conn: CapturedConnection) => void,
  run: (wsBaseUrl: string, connections: CapturedConnection[]) => Promise<void>,
): Promise<void> {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const connections: CapturedConnection[] = [];
  await new Promise<void>((resolve) => wss.once("listening", resolve));
  const address = wss.address();
  if (!address || typeof address === "string") {
    wss.close();
    throw new Error("Expected TCP address for mock WebSocketServer");
  }
  wss.on("connection", (ws, req) => {
    const conn: CapturedConnection = {
      url: req.url ?? "",
      headers: req.headers,
      messages: [],
    };
    connections.push(conn);
    ws.on("message", (raw) => {
      const parsed = JSON.parse(rawDataToString(raw)) as Record<string, unknown>;
      conn.messages.push(parsed);
      onMessage(ws, parsed, conn);
    });
  });

  try {
    await run(`ws://127.0.0.1:${address.port}/v1/realtime`, connections);
  } finally {
    for (const client of wss.clients) {
      client.terminate();
    }
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }
}

afterEach(() => {
  setOpenAIRealtimeTtsTransportForTest(undefined);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("OpenAI Realtime TTS helpers", () => {
  it("maps retired speech models to gpt-realtime-2.1-mini and preserves realtime model ids", () => {
    expect(resolveOpenAIRealtimeTtsModel(undefined)).toBe(OPENAI_REALTIME_TTS_MODEL);
    expect(resolveOpenAIRealtimeTtsModel("")).toBe(OPENAI_REALTIME_TTS_MODEL);
    expect(resolveOpenAIRealtimeTtsModel("gpt-4o-mini-tts")).toBe(OPENAI_REALTIME_TTS_MODEL);
    expect(resolveOpenAIRealtimeTtsModel("gpt-4o-mini-tts-2025-12-15")).toBe(OPENAI_REALTIME_TTS_MODEL);
    expect(resolveOpenAIRealtimeTtsModel("tts-1")).toBe(OPENAI_REALTIME_TTS_MODEL);
    expect(resolveOpenAIRealtimeTtsModel("tts-1-hd")).toBe(OPENAI_REALTIME_TTS_MODEL);
    expect(resolveOpenAIRealtimeTtsModel("gpt-realtime-2.1-mini")).toBe("gpt-realtime-2.1-mini");
    expect(resolveOpenAIRealtimeTtsModel("gpt-realtime-2.1")).toBe("gpt-realtime-2.1");
    expect(resolveOpenAIRealtimeTtsModel("gpt-realtime-1.5")).toBe("gpt-realtime-1.5");
  });

  it("maps the three retired voices to matching Realtime voices and keeps the other ten", () => {
    expect(resolveOpenAIRealtimeVoice("fable")).toBe("ballad");
    expect(resolveOpenAIRealtimeVoice("nova")).toBe("marin");
    expect(resolveOpenAIRealtimeVoice("onyx")).toBe("cedar");
    expect(resolveOpenAIRealtimeVoice("  Nova ")).toBe("marin");
    for (const voice of ["alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse", "marin", "cedar"]) {
      expect(resolveOpenAIRealtimeVoice(voice), voice).toBe(voice);
    }
  });

  it("identifies reasoning-capable Realtime models and clamps speed to [0.25, 1.5]", () => {
    expect(isOpenAIRealtimeReasoningModel("gpt-realtime-2.1-mini")).toBe(true);
    expect(isOpenAIRealtimeReasoningModel("gpt-realtime-2.1")).toBe(true);
    expect(isOpenAIRealtimeReasoningModel("gpt-realtime-2")).toBe(true);
    expect(isOpenAIRealtimeReasoningModel("gpt-realtime-1.5")).toBe(false);

    expect(clampOpenAIRealtimeSpeed(undefined)).toBeUndefined();
    expect(clampOpenAIRealtimeSpeed(Number.NaN)).toBeUndefined();
    expect(clampOpenAIRealtimeSpeed(0.1)).toBe(0.25);
    expect(clampOpenAIRealtimeSpeed(1.25)).toBe(1.25);
    expect(clampOpenAIRealtimeSpeed(3.0)).toBe(1.5);
  });
});

describe("openaiRealtimeTTS WebSocket protocol", () => {
  it("streams 24 kHz PCM over GA Realtime WS with bearer auth, mapped voice, clamped speed and minimal reasoning", async () => {
    const chunkA = Buffer.from([1, 2, 3, 4]);
    const chunkB = Buffer.from([5, 6, 7, 8]);
    const encodePcm = vi.fn();
    setOpenAIRealtimeTtsTransportForTest({ encodePcm });

    await withMockRealtimeServer(
      (ws, msg) => {
        if (msg.type === "response.create") {
          ws.send(JSON.stringify({ type: "response.output_audio.delta", delta: chunkA.toString("base64") }));
          ws.send(JSON.stringify({ type: "response.output_audio.delta", delta: chunkB.toString("base64") }));
          ws.send(JSON.stringify({ type: "response.done", response: { status: "completed" } }));
        }
      },
      async (wsBaseUrl, connections) => {
        const audio = await openaiRealtimeTTS({
          text: "Read order 48291 verbatim.",
          apiKey: "openai-key-under-test", // secret-scan-ok: inert test fixture
          model: "gpt-4o-mini-tts",
          voice: "nova",
          speed: 2.0,
          instructions: "Speak warmly.",
          responseFormat: "pcm",
          timeoutMs: 5_000,
          wsBaseUrl,
        });

        expect(audio).toEqual(Buffer.concat([chunkA, chunkB]));
        expect(encodePcm).not.toHaveBeenCalled();
        expect(connections).toHaveLength(1);
        const conn = connections[0];
        expect(conn.url).toBe("/v1/realtime?model=gpt-realtime-2.1-mini");
        expect(conn.headers.authorization).toBe("Bearer openai-key-under-test");
        expect(conn.headers["openai-beta"]).toBeUndefined();

        expect(conn.messages).toHaveLength(2);
        expect(conn.messages[0]).toEqual({
          type: "session.update",
          session: {
            type: "realtime",
            output_modalities: ["audio"],
            instructions: `${OPENAI_REALTIME_TTS_INSTRUCTIONS}\n\nDelivery instructions: Speak warmly.`,
            audio: {
              input: { turn_detection: null },
              output: {
                format: { type: "audio/pcm", rate: OPENAI_REALTIME_SAMPLE_RATE },
                speed: 1.5,
              },
            },
          },
        });
        expect(conn.messages[1]).toEqual({
          type: "response.create",
          response: {
            conversation: "none",
            output_modalities: ["audio"],
            instructions: `${OPENAI_REALTIME_TTS_INSTRUCTIONS}\n\nDelivery instructions: Speak warmly.`,
            audio: { output: { voice: "marin" } },
            input: [
              {
                type: "message",
                role: "user",
                content: [{ type: "input_text", text: "Read order 48291 verbatim." }],
              },
            ],
            reasoning: { effort: "minimal" },
          },
        });
      },
    );
  });

  it("omits reasoning for non-reasoning Realtime models and encodes mp3/opus via the PCM encoder", async () => {
    const rawPcm = Buffer.from([10, 20, 30, 40]);
    const encodePcm = vi.fn(async (pcm: Buffer, format: "mp3" | "opus") => Buffer.from(`${format}:${pcm.byteLength}`));
    setOpenAIRealtimeTtsTransportForTest({ encodePcm });

    await withMockRealtimeServer(
      (ws, msg) => {
        if (msg.type === "response.create") {
          ws.send(JSON.stringify({ type: "response.output_audio.delta", delta: rawPcm.toString("base64") }));
          ws.send(JSON.stringify({ type: "response.done", response: { status: "completed" } }));
        }
      },
      async (wsBaseUrl, connections) => {
        const mp3 = await openaiRealtimeTTS({
          text: "Hello",
          apiKey: "k", // secret-scan-ok: inert fixture
          model: "gpt-realtime-1.5",
          voice: "fable",
          responseFormat: "mp3",
          timeoutMs: 5_000,
          wsBaseUrl,
        });
        expect(mp3.toString("utf8")).toBe("mp3:4");
        expect(encodePcm).toHaveBeenCalledWith(rawPcm, "mp3", expect.any(Number));
        expect((connections[0].messages[1].response as Record<string, unknown>).reasoning).toBeUndefined();
        expect(
          ((connections[0].messages[1].response as Record<string, unknown>).audio as { output: { voice: string } })
            .output.voice,
        ).toBe("ballad");

        const opus = await openaiRealtimeTTS({
          text: "Hello voice note",
          apiKey: "k", // secret-scan-ok: inert fixture
          model: "tts-1",
          voice: "onyx",
          responseFormat: "opus",
          timeoutMs: 5_000,
          wsBaseUrl,
        });
        expect(opus.toString("utf8")).toBe("opus:4");
        expect(encodePcm).toHaveBeenCalledWith(rawPcm, "opus", expect.any(Number));
        expect(
          ((connections[1].messages[1].response as Record<string, unknown>).audio as { output: { voice: string } })
            .output.voice,
        ).toBe("cedar");
      },
    );
  });

  it("routes WebSocket connections through the configured undici proxy dispatcher", async () => {
    const rawPcm = Buffer.from([11, 22, 33, 44]);
    const connectTargets: string[] = [];
    const proxyServer = http.createServer();
    proxyServer.on("connect", (req, clientSocket, head) => {
      connectTargets.push(req.url ?? "");
      const [host, port] = (req.url ?? "").split(":");
      const upstream = net.connect(Number(port), host, () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) {
          upstream.write(head);
        }
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on("error", () => clientSocket.destroy());
      clientSocket.on("error", () => upstream.destroy());
    });
    await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
    const proxyAddr = proxyServer.address();
    if (!proxyAddr || typeof proxyAddr === "string") {
      proxyServer.close();
      throw new Error("Expected TCP address for mock proxy server");
    }
    const prevDispatcher = getGlobalDispatcher();
    const proxyDispatcher = new EnvHttpProxyAgent({
      httpProxy: `http://127.0.0.1:${proxyAddr.port}`,
      noProxy: "",
    });
    setGlobalDispatcher(proxyDispatcher);

    try {
      await withMockRealtimeServer(
        (ws, msg) => {
          if (msg.type === "response.create") {
            ws.send(JSON.stringify({ type: "response.output_audio.delta", delta: rawPcm.toString("base64") }));
            ws.send(JSON.stringify({ type: "response.done", response: { status: "completed" } }));
          }
        },
        async (wsBaseUrl, connections) => {
          const targetHostPort = new URL(wsBaseUrl).host;
          const audio = await openaiRealtimeTTS({
            text: "Through proxy",
            apiKey: "proxy-test-key", // secret-scan-ok: inert fixture
            voice: "alloy",
            responseFormat: "pcm",
            timeoutMs: 5_000,
            wsBaseUrl,
          });
          expect(audio).toEqual(rawPcm);
          expect(connectTargets).toEqual([targetHostPort]);
          expect(connections[0].headers.authorization).toBe("Bearer proxy-test-key");
        },
      );
    } finally {
      setGlobalDispatcher(prevDispatcher);
      await proxyDispatcher.close();
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
    }
  });

  it("rejects with code/status only (never raw provider message text) on errors, empty audio, close, and timeout", async () => {
    await withMockRealtimeServer(
      (ws, msg) => {
        if (msg.type === "response.create") {
          ws.send(
            JSON.stringify({
              type: "error",
              error: { code: "invalid_api_key", message: "Incorrect API key provided: sk-secret-prefix" }, // secret-scan-ok: inert fixture
            }),
          );
        }
      },
      async (wsBaseUrl) => {
        await expect(
          openaiRealtimeTTS({
            text: "hi",
            apiKey: "bad", // secret-scan-ok: inert fixture
            voice: "alloy",
            responseFormat: "pcm",
            timeoutMs: 5_000,
            wsBaseUrl,
          }),
        ).rejects.toThrow("OpenAI Realtime TTS error (invalid_api_key)");
      },
    );

    await withMockRealtimeServer(
      (ws, msg) => {
        if (msg.type === "response.create") {
          ws.send(
            JSON.stringify({
              type: "response.done",
              response: {
                status: "failed",
                status_details: { error: { code: "rate_limit_exceeded", message: "raw provider detail" } },
              },
            }),
          );
        }
      },
      async (wsBaseUrl) => {
        await expect(
          openaiRealtimeTTS({
            text: "hi",
            apiKey: "k", // secret-scan-ok: inert fixture
            voice: "alloy",
            responseFormat: "pcm",
            timeoutMs: 5_000,
            wsBaseUrl,
          }),
        ).rejects.toThrow("OpenAI Realtime TTS response failed (rate_limit_exceeded)");
      },
    );

    await withMockRealtimeServer(
      (ws, msg) => {
        if (msg.type === "response.create") {
          ws.send(JSON.stringify({ type: "response.done", response: { status: "completed" } }));
        }
      },
      async (wsBaseUrl) => {
        await expect(
          openaiRealtimeTTS({
            text: "hi",
            apiKey: "k", // secret-scan-ok: inert fixture
            voice: "alloy",
            responseFormat: "pcm",
            timeoutMs: 5_000,
            wsBaseUrl,
          }),
        ).rejects.toThrow("OpenAI Realtime TTS returned empty audio");
      },
    );

    await withMockRealtimeServer(
      (ws, msg) => {
        if (msg.type === "response.create") {
          ws.close(1011, "boom");
        }
      },
      async (wsBaseUrl) => {
        await expect(
          openaiRealtimeTTS({
            text: "hi",
            apiKey: "k", // secret-scan-ok: inert fixture
            voice: "alloy",
            responseFormat: "pcm",
            timeoutMs: 5_000,
            wsBaseUrl,
          }),
        ).rejects.toThrow("OpenAI Realtime TTS closed before completion (code 1011)");
      },
    );

    await withMockRealtimeServer(
      () => {
        // Hang without responding so timeout triggers.
      },
      async (wsBaseUrl) => {
        await expect(
          openaiRealtimeTTS({
            text: "hi",
            apiKey: "k", // secret-scan-ok: inert fixture
            voice: "alloy",
            responseFormat: "pcm",
            timeoutMs: 50,
            wsBaseUrl,
          }),
        ).rejects.toMatchObject({ name: "AbortError" });
      },
    );
  });
});

describe("openaiTTS routing between Realtime WS and custom /audio/speech", () => {
  it("routes official OpenAI endpoint to Realtime WS and never calls fetch", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const realtimeSpy = vi.fn(async () => Buffer.from("mp3-bytes"));
    setOpenAIRealtimeTtsTransportForTest({ synthesize: realtimeSpy });

    const audio = await openaiTTS({
      text: "Hello official OpenAI",
      apiKey: "openai-key", // secret-scan-ok: inert fixture
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini-tts",
      voice: "nova",
      speed: 1.1,
      instructions: "Warm",
      responseFormat: "mp3",
      timeoutMs: 5_000,
    });

    expect(audio.toString("utf8")).toBe("mp3-bytes");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(realtimeSpy).toHaveBeenCalledWith({
      text: "Hello official OpenAI",
      apiKey: "openai-key", // secret-scan-ok: inert fixture
      model: "gpt-4o-mini-tts",
      voice: "nova",
      speed: 1.1,
      instructions: "Warm",
      responseFormat: "mp3",
      timeoutMs: 5_000,
    });
  });

  it("keeps custom endpoints and injected fetchFn on HTTP /audio/speech", async () => {
    const realtimeSpy = vi.fn(async () => Buffer.from("wrong"));
    setOpenAIRealtimeTtsTransportForTest({ synthesize: realtimeSpy });

    const customFetch = vi.fn(async () => new Response(Buffer.from("custom-mp3"), { status: 200 }));
    vi.stubGlobal("fetch", customFetch);

    const customAudio = await openaiTTS({
      text: "Hello Kokoro",
      apiKey: "custom-key", // secret-scan-ok: inert fixture
      baseUrl: "http://my-server:9000/v1",
      model: "kokoro-v1",
      voice: "kokoro-voice",
      responseFormat: "mp3",
      timeoutMs: 5_000,
    });
    expect(customAudio.toString("utf8")).toBe("custom-mp3");
    expect(customFetch).toHaveBeenCalledWith("http://my-server:9000/v1/audio/speech", expect.anything());
    expect(realtimeSpy).not.toHaveBeenCalled();

    const proxiedFetch = vi.fn(
      async () => new Response(Buffer.from("proxied-mp3"), { status: 200 }),
    ) as unknown as typeof fetch;
    const proxiedAudio = await openaiTTS({
      text: "Hello proxy",
      apiKey: "proxy-key", // secret-scan-ok: inert fixture
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini-tts",
      voice: "alloy",
      responseFormat: "mp3",
      timeoutMs: 5_000,
      fetchFn: proxiedFetch,
    });
    expect(proxiedAudio.toString("utf8")).toBe("proxied-mp3");
    expect(proxiedFetch).toHaveBeenCalledWith("https://api.openai.com/v1/audio/speech", expect.anything());
    expect(realtimeSpy).not.toHaveBeenCalled();
  });

  it("accepts gpt-realtime-2.1-mini as a valid OpenAI speech model with instructions", () => {
    expect(isValidOpenAIModel(OPENAI_REALTIME_TTS_MODEL)).toBe(true);
    expect(resolveOpenAITtsInstructions(OPENAI_REALTIME_TTS_MODEL, "Speak clearly")).toBe("Speak clearly");
    expect(isValidOpenAIVoice("nova", undefined, OPENAI_REALTIME_TTS_MODEL)).toBe(true);
    expect(isValidOpenAIVoice("fable", undefined, OPENAI_REALTIME_TTS_MODEL)).toBe(true);
    expect(isValidOpenAIVoice("onyx", undefined, OPENAI_REALTIME_TTS_MODEL)).toBe(true);
  });
});

describe("WAV fallback on any encoder failure", () => {
  it("wraps 24 kHz mono PCM16 into a valid RIFF/WAVE header on ENOENT, non-zero exit, timeout, or empty output", async () => {
    const pcm = Buffer.from([1, 2, 3, 4, 5, 6]);
    const onMissing = await encodePcm24kMono(pcm, "mp3", 5_000, "definitely-missing-ffmpeg-binary");
    expect(isWavBuffer(onMissing)).toBe(true);
    expect(onMissing.byteLength).toBe(44 + pcm.byteLength);
    expect(onMissing.readUInt32LE(4)).toBe(36 + pcm.byteLength);
    expect(onMissing.readUInt32LE(24)).toBe(OPENAI_REALTIME_SAMPLE_RATE);
    expect(onMissing.readUInt16LE(22)).toBe(1);
    expect(onMissing.readUInt16LE(34)).toBe(16);
    expect(onMissing.readUInt32LE(40)).toBe(pcm.byteLength);
    expect(onMissing.subarray(44)).toEqual(pcm);
    expect(isWavBuffer(Buffer.from("not wav"))).toBe(false);

    // Non-zero exit (e.g. ffmpeg built without libmp3lame or libopus).
    const onNonZero = await encodePcm24kMono(pcm, "opus", 5_000, "false");
    expect(onNonZero).toEqual(onMissing);

    // Empty stdout (exit 0 with no encoded bytes).
    const onEmpty = await encodePcm24kMono(pcm, "mp3", 5_000, "true");
    expect(onEmpty).toEqual(onMissing);

    // Zero/expired remaining budget once PCM is already in hand.
    const onExpired = await encodePcm24kMono(pcm, "mp3", 0);
    expect(onExpired).toEqual(onMissing);
  });

  it("falls back to WAV when an injected encoder rejects or returns empty bytes", async () => {
    const rawPcm = Buffer.from([1, 2, 3, 4]);
    setOpenAIRealtimeTtsTransportForTest({
      encodePcm: vi.fn(async () => {
        throw new Error("codec missing");
      }),
    });
    await withMockRealtimeServer(
      (ws, msg) => {
        if (msg.type === "response.create") {
          ws.send(JSON.stringify({ type: "response.output_audio.delta", delta: rawPcm.toString("base64") }));
          ws.send(JSON.stringify({ type: "response.done", response: { status: "completed" } }));
        }
      },
      async (wsBaseUrl) => {
        const wav = await openaiRealtimeTTS({
          text: "Fallback",
          apiKey: "k", // secret-scan-ok: inert fixture
          voice: "alloy",
          responseFormat: "mp3",
          timeoutMs: 5_000,
          wsBaseUrl,
        });
        expect(wav).toEqual(wrapPcm24kMonoWav(rawPcm));
      },
    );
  });

  it("reports .wav and voiceCompatible: false from the OpenAI speech provider when WAV fallback is returned", async () => {
    const wavBytes = wrapPcm24kMonoWav(Buffer.alloc(16, 1));
    setOpenAIRealtimeTtsTransportForTest({ synthesize: vi.fn(async () => wavBytes) });
    const provider = buildOpenAISpeechProvider();
    const baseReq = {
      text: "Hello",
      cfg: {},
      config: {
        auto: "always",
        mode: "final",
        provider: "openai",
        providerSource: "config",
        modelOverrides: {
          enabled: false,
          allowText: false,
          allowProvider: false,
          allowVoice: false,
          allowModelId: false,
          allowVoiceSettings: false,
          allowNormalization: false,
          allowSeed: false,
        },
        elevenlabs: {
          voiceId: "Xb7hH8MSUJpSbSDYk0k2",
          modelId: "eleven_flash_v2_5",
          voiceSettings: { stability: 0.5, similarityBoost: 0.75, style: 0, useSpeakerBoost: true, speed: 1 },
        },
        openai: { model: "gpt-4o-mini-tts", voice: "alloy" },
        edge: {
          enabled: false,
          voice: "",
          lang: "",
          outputFormat: "",
          outputFormatConfigured: false,
          saveSubtitles: false,
        },
        maxTextLength: 4096,
        timeoutMs: 5_000,
      },
      connection: { apiKey: "openai-key" }, // secret-scan-ok: inert fixture
    } as const;

    const voiceNote = await provider.synthesize({ ...baseReq, target: "voice-note" });
    expect(voiceNote).toEqual({
      audioBuffer: wavBytes,
      outputFormat: "wav",
      fileExtension: ".wav",
      voiceCompatible: false,
    });

    const audioFile = await provider.synthesize({ ...baseReq, target: "audio-file" });
    expect(audioFile).toEqual({
      audioBuffer: wavBytes,
      outputFormat: "wav",
      fileExtension: ".wav",
      voiceCompatible: false,
    });
  });
});
