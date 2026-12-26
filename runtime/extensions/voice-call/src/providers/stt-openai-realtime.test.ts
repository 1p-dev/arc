import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { realCatalogue } from "../../../../test/helpers/models.js";
import type { RealtimeSTTConfig } from "./stt-openai-realtime.js";
import {
  buildTranscriptionSessionUpdate,
  OPENAI_REALTIME_TRANSCRIPTION_URL,
  OpenAIRealtimeSTTProvider,
} from "./stt-openai-realtime.js";

// A stand-in for the `ws` client: records the URL, the headers and every
// message the session sends, so the request shape can be pinned without a
// network call.
const { sockets } = vi.hoisted(() => ({ sockets: [] as FakeSocket[] }));

type FakeSocket = EventEmitter & {
  url: string;
  options: { headers?: Record<string, string> };
  readyState: number;
  sent: string[];
};

vi.mock("ws", async () => {
  const { EventEmitter: Emitter } = await import("node:events");
  class FakeWebSocket extends Emitter {
    static OPEN = 1;
    readyState = 0;
    sent: string[] = [];
    constructor(
      readonly url: string,
      readonly options: { headers?: Record<string, string> },
    ) {
      super();
      sockets.push(this as unknown as FakeSocket);
    }
    send(data: string) {
      this.sent.push(data);
    }
    close() {
      this.readyState = 3;
    }
  }
  return { default: FakeWebSocket };
});

type ProviderInternals = {
  vadThreshold: number;
  silenceDurationMs: number;
};

function readProviderInternals(config: RealtimeSTTConfig): ProviderInternals {
  const provider = new OpenAIRealtimeSTTProvider(config) as unknown as Record<string, unknown>;
  return {
    vadThreshold: provider["vadThreshold"] as number,
    silenceDurationMs: provider["silenceDurationMs"] as number,
  };
}

describe("OpenAIRealtimeSTTProvider constructor defaults", () => {
  it("uses vadThreshold: 0 when explicitly configured (max sensitivity)", () => {
    const provider = readProviderInternals({
      apiKey: async () => "sk-test", // pragma: allowlist secret
      vadThreshold: 0,
    });
    expect(provider.vadThreshold).toBe(0);
  });

  it("uses silenceDurationMs: 0 when explicitly configured", () => {
    const provider = readProviderInternals({
      apiKey: async () => "sk-test", // pragma: allowlist secret
      silenceDurationMs: 0,
    });
    expect(provider.silenceDurationMs).toBe(0);
  });

  it("falls back to defaults when values are undefined", () => {
    const provider = readProviderInternals({
      apiKey: async () => "sk-test", // pragma: allowlist secret
    });
    expect(provider.vadThreshold).toBe(0.5);
    expect(provider.silenceDurationMs).toBe(800);
  });
});

describe("the GA Realtime transcription session (#818)", () => {
  // OpenAI removed the Realtime beta (`OpenAI-Beta: realtime=v1`) on
  // 12 May 2026; a beta handshake no longer transcribes anything.
  afterEach(() => {
    sockets.length = 0;
  });

  async function openSession(config: Partial<RealtimeSTTConfig> = {}) {
    const session = new OpenAIRealtimeSTTProvider({
      apiKey: async () => "sk-test", // pragma: allowlist secret
      ...config,
    }).createSession("CA-1");
    const connecting = session.connect();
    // The key is read from the connection before the socket opens.
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    const socket = sockets[0];
    socket.readyState = 1;
    socket.emit("open");
    await connecting;
    return { session, socket };
  }

  it("connects to the transcription intent with the bearer key and no beta header", async () => {
    const { session, socket } = await openSession();
    expect(OPENAI_REALTIME_TRANSCRIPTION_URL).toBe("wss://api.openai.com/v1/realtime?intent=transcription");
    expect(socket.url).toBe(OPENAI_REALTIME_TRANSCRIPTION_URL);
    expect(socket.options.headers).toEqual({ Authorization: "Bearer sk-test" });
    session.close();
  });

  it("configures the session with the GA session.update: transcription type, mu-law input, server VAD", async () => {
    // A live OpenAI transcription row that is not the default, so the session
    // is seen to take the configured model rather than the catalogue's default.
    const live = realCatalogue.kindRows("transcription", "openai").filter((row) => row.row.realtime);
    const configured = live.find((row) => !row.row.defaultFor?.length) ?? live[0];
    const { session, socket } = await openSession({
      model: configured.id,
      vadThreshold: 0.6,
      silenceDurationMs: 700,
    });
    expect(socket.sent).toHaveLength(1);
    expect(JSON.parse(socket.sent[0])).toEqual({
      type: "session.update",
      session: {
        type: "transcription",
        audio: {
          input: {
            format: { type: "audio/pcmu" },
            transcription: { model: configured.id },
            turn_detection: { type: "server_vad", threshold: 0.6, prefix_padding_ms: 300, silence_duration_ms: 700 },
          },
        },
      },
    });
    // None of the beta names survive anywhere in the payload.
    expect(socket.sent[0]).not.toMatch(/transcription_session|input_audio_format|g711_ulaw|input_audio_transcription/);
    session.close();
  });

  it("streams mu-law audio as input_audio_buffer.append", async () => {
    const { session, socket } = await openSession();
    session.sendAudio(Buffer.from([0x7f, 0xff, 0x00]));
    expect(JSON.parse(socket.sent[1])).toEqual({ type: "input_audio_buffer.append", audio: "f/8A" });
    session.close();
  });

  it("reads the GA session events and the transcript events", async () => {
    const { session, socket } = await openSession();
    const partials: string[] = [];
    const finals: string[] = [];
    session.onPartial((text) => partials.push(text));
    session.onTranscript((text) => finals.push(text));
    const send = (event: object) => socket.emit("message", Buffer.from(JSON.stringify(event)));

    send({ type: "session.created", session: { type: "transcription" } });
    send({ type: "session.updated", session: { type: "transcription" } });
    send({ type: "conversation.item.input_audio_transcription.delta", item_id: "item_1", delta: "Hello," });
    send({ type: "conversation.item.input_audio_transcription.delta", item_id: "item_1", delta: " there" });
    send({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "item_1",
      transcript: "Hello, there",
    });

    expect(partials).toEqual(["Hello,", "Hello, there"]);
    expect(finals).toEqual(["Hello, there"]);
    session.close();
  });

  it("logs a finished transcript by its size, never its words", async () => {
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const { session, socket } = await openSession();
      const finals: string[] = [];
      session.onTranscript((text) => finals.push(text));
      socket.emit(
        "message",
        Buffer.from(
          JSON.stringify({
            type: "conversation.item.input_audio_transcription.completed",
            item_id: "item_9",
            transcript: "SENTINEL-stt-content words",
          }),
        ),
      );

      expect(finals).toEqual(["SENTINEL-stt-content words"]);
      const logged = JSON.stringify(consoleLog.mock.calls);
      expect(logged).toContain("[RealtimeSTT] Transcript (chars=26)");
      expect(logged).not.toContain("SENTINEL-stt-content");
      session.close();
    } finally {
      consoleLog.mockRestore();
    }
  });

  it("builds the same payload the session sends", () => {
    expect(
      buildTranscriptionSessionUpdate({ model: "m", vadThreshold: 0.5, silenceDurationMs: 800 }).session.audio.input,
    ).toMatchObject({ format: { type: "audio/pcmu" }, transcription: { model: "m" } });
  });
});

describe("the key a Realtime transcription session runs on", () => {
  afterEach(() => {
    sockets.length = 0;
  });

  it("is read from the connection when the session connects, and opens no socket when it cannot serve", async () => {
    // OpenAI's connection cannot serve: the session fails with the plain sentence
    // and no socket is opened, so no key is ever sent to OpenAI's host.
    const session = new OpenAIRealtimeSTTProvider({
      apiKey: async () => {
        throw new Error("OpenAI is not connected. Connect OpenAI on the Accounts page (Admin → Accounts & Pools).");
      },
    }).createSession("CA-1");
    await expect(session.connect()).rejects.toThrow(/Accounts page/);
    expect(sockets).toHaveLength(0);
  });
});
