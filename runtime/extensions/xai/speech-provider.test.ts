/**
 * xAI's Grok speech for spoken replies (mai live check, 2026-11-16: an agent whose own voice is xAI's could not speak
 * a reply, "xai has no speech provider registered"). `POST /v1/tts` with the text, the voice and a language, on the
 * connection's key and nothing else; a failure says only its status.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildXaiSpeechProvider, XAI_DEFAULT_VOICE } from "./speech-provider.js";

const config = (xai?: { voiceId: string; language?: string }) =>
  ({ timeoutMs: 5_000, ...(xai ? { xai } : {}) }) as never;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("xAI speech", () => {
  it("speaks the agent's voice through POST /v1/tts on the connection's key, under its own root", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(3) }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await buildXaiSpeechProvider().synthesize({
      text: "Hello there.",
      cfg: {},
      config: config({ voiceId: "eve" }),
      target: "voice-note",
      connection: { apiKey: "xai-test-key", baseUrl: "https://api.x.ai/v1/" }, // secret-scan-ok: inert fixture
    });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.x.ai/v1/tts");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer xai-test-key");
    expect(JSON.parse(init.body as string)).toEqual({ text: "Hello there.", voice_id: "eve", language: "auto" });
    // mp3, so a reply goes as an audio file rather than a voice bubble.
    expect(result).toMatchObject({ outputFormat: "mp3", fileExtension: ".mp3", voiceCompatible: false });
    expect(result.audioBuffer.length).toBe(3);
  });

  it("speaks the default voice when none is laid over, and lists the catalogue's voices", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(1) }));
    vi.stubGlobal("fetch", fetchMock);
    const provider = buildXaiSpeechProvider();
    await provider.synthesize({
      text: "Hi.",
      cfg: {},
      config: config(),
      target: "audio-file",
      connection: { apiKey: "xai-test-key" }, // secret-scan-ok: inert fixture
    });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.x.ai/v1/tts");
    expect(JSON.parse(init.body as string).voice_id).toBe(XAI_DEFAULT_VOICE);
    expect(provider.voices).toContain(XAI_DEFAULT_VOICE);
  });

  it("says only the status when xAI refuses, and asks for the connection when there is none", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 401, arrayBuffer: async () => new ArrayBuffer(0) })),
    );
    const provider = buildXaiSpeechProvider();
    const request = { text: "Hi.", cfg: {}, config: config(), target: "audio-file" as const };
    await expect(
      provider.synthesize({ ...request, connection: { apiKey: "xai-test-key" } }), // secret-scan-ok: inert fixture
    ).rejects.toThrow("xAI TTS API error (401)");
    await expect(provider.synthesize(request)).rejects.toThrow("xAI is not connected");
  });
});
