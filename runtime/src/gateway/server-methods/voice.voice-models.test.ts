/**
 * voice.session.start reads the installation's voice models
 * (agents.defaults.voiceModels) between the agent's own pin and the model
 * catalogue's default, for the live transcription, speech and realtime models,
 * and a superseded id, the agent's or the installation's, lands on its
 * successor with no config edit. On the fixture catalogue's voice provider.
 *
 * The speaking model chosen on Voice Models reaches the voice-bot's start
 * request, which the voice-bot sends to the provider as the call's model, when
 * a socket the voice-bot speaks serves it, with that socket named; one none
 * does (ElevenLabs' Eleven v4, served only on the Text to Dialogue socket, to a
 * voice-bot that did not announce it) speaks with the provider's default.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installFixtureCatalogue } from "../../../test/helpers/models.js";
import { VOICE_TUNNEL_CAPABILITY_TEXT_TO_DIALOGUE } from "../../canon/voice-speech-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { installFixtureVoiceProviderAs } from "../../voice/voice-models.test-support.js";

const {
  getAgentVoiceConfig,
  connectedVoiceProviders,
  getVoiceSession,
  resolveVoiceCallConnections,
  startVoiceSession,
  state,
  capabilities,
} = vi.hoisted(() => ({
  getAgentVoiceConfig: vi.fn(),
  connectedVoiceProviders: vi.fn(),
  getVoiceSession: vi.fn(),
  resolveVoiceCallConnections: vi.fn(),
  startVoiceSession: vi.fn(),
  state: { cfg: {} as Record<string, unknown> },
  // What the connected voice-bot announced on the tunnel.
  capabilities: new Set<string>(),
}));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => state.cfg,
}));
vi.mock("../system-entry.js", () => ({ appendSystemEntry: vi.fn() }));
vi.mock("../../voice/realtime-mode.js", () => ({ resolveRealtimeVoiceSession: vi.fn(async () => undefined) }));
vi.mock("../../voice/sessions.js", () => ({
  buildVoiceSessionKey: (agentId: string, callId: string) => `agent:${agentId}:voice:${callId}`,
  armVoiceSessionPreparationLease: vi.fn(),
  browserVoiceSession: (record: Record<string, unknown>) => record,
  endVoiceSession: vi.fn(),
  getVoiceSession,
  primeVoiceCall: vi.fn(async () => ({ runId: "prime" })),
  recordVoiceCallEnded: vi.fn(),
  startVoiceSession,
}));
vi.mock("../../voice/connection.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../voice/connection.js")>()),
  connectedVoiceProviders,
  resolveVoiceCallConnections,
  resolveVoiceConnection: vi.fn(),
  voiceConnectionStatuses: vi.fn(() => []),
}));
vi.mock("../../voice/provider-voices.js", () => ({ listProviderVoices: vi.fn() }));
vi.mock("../../voice/config.js", () => ({
  getAgentVoiceConfig,
  setAgentVoiceConfig: vi.fn(),
  getVoiceBotUrl: () => "ws://voice.test/tunnel",
  getVoiceBotPublicUrl: () => "https://voice.example",
  hasVoiceBotUrl: () => true,
}));
vi.mock("../../voice/conversation-modes.js", () => ({
  getSpeakBackMode: vi.fn(),
  setSpeakBackMode: vi.fn(),
  SPEAK_BACK_MODE: "speak-back",
}));
vi.mock("../../voice/tunnel-runtime.js", () => ({
  getVoiceTunnelClient: () => ({
    getGatewayId: () => "gateway-test",
    signStart: () => "signed-start",
    supportsCapability: (capability: string) => capabilities.has(capability),
    isConnected: () => true,
    status: () => ({ configured: true, connected: true }),
    ping: async () => 3,
  }),
}));

const { voiceHandlers } = await import("./voice.js");

// The fixture's voice provider, speaking and listening on the same call.
const VOICE = "player-one-fixture-am";

async function startCall(provider: string = VOICE): Promise<Record<string, unknown>> {
  let ok = false;
  let error: unknown;
  await voiceHandlers["voice.session.start"]({
    params: { agentId: "main", sessionKey: "agent:main:aa:voice-models", sttProvider: provider, ttsProvider: provider },
    respond(success: boolean, _payload?: unknown, failure?: unknown) {
      ok = success;
      error = failure;
    },
  } as never);
  expect(error).toBeUndefined();
  expect(ok).toBe(true);
  return startVoiceSession.mock.results.at(-1)?.value as Record<string, unknown>;
}

function withVoiceModels(voiceModels: NonNullable<NonNullable<PlayerOneConfig["agents"]>["defaults"]>["voiceModels"]) {
  state.cfg = { agents: { defaults: { voiceModels } } };
}

let restore: (() => void) | undefined;
beforeEach(() => {
  restore = installFixtureCatalogue();
  state.cfg = {};
  capabilities.clear();
  getAgentVoiceConfig.mockReset().mockReturnValue(undefined);
  getVoiceSession.mockReset().mockReturnValue(undefined);
  connectedVoiceProviders.mockReset().mockReturnValue([]);
  resolveVoiceCallConnections.mockReset().mockResolvedValue({});
  startVoiceSession.mockReset().mockImplementation((input: Record<string, unknown>) => ({
    ...input,
    sessionKey: "agent:main:aa:voice-models",
    callId: "call-1",
    transport: "pipecat",
  }));
});
afterEach(() => {
  restore?.();
});

describe("voice.session.start and the installation's voice models", () => {
  it("uses the catalogue's defaults when neither the agent nor the installation names a model", async () => {
    expect(await startCall()).toMatchObject({
      sttModel: "am-transcribe-live",
      ttsModel: "am-speech-fast",
      realtimeModel: "am-realtime",
    });
  });

  it("uses the installation's models when the agent has none", async () => {
    withVoiceModels({
      speech: { [VOICE]: "am-speech-alt" },
      realtimeTranscription: { [VOICE]: "am-transcribe-stream" },
      realtimeVoice: { [VOICE]: "am-realtime-next" },
    });
    expect(await startCall()).toMatchObject({
      sttModel: "am-transcribe-stream",
      ttsModel: "am-speech-alt",
      realtimeModel: "am-realtime-next",
    });
  });

  it("runs the installation's superseded picks on their successors", async () => {
    withVoiceModels({
      speech: { [VOICE]: "am-speech-old" },
      realtimeTranscription: { [VOICE]: "am-transcribe-stream-old" },
      realtimeVoice: { [VOICE]: "am-realtime-old" },
    });
    expect(await startCall()).toMatchObject({
      sttModel: "am-transcribe-stream",
      ttsModel: "am-speech-alt",
      realtimeModel: "am-realtime-next",
    });
  });

  it("runs the agent's own superseded pins on their successors, ahead of the installation's models", async () => {
    withVoiceModels({
      speech: { [VOICE]: "am-speech-fast" },
      realtimeTranscription: { [VOICE]: "am-transcribe-live" },
    });
    getAgentVoiceConfig.mockReturnValue({
      sttProvider: VOICE,
      ttsProvider: VOICE,
      sttModel: "am-transcribe-stream-old",
      ttsModel: "am-speech-old",
    });
    expect(await startCall()).toMatchObject({ sttModel: "am-transcribe-stream", ttsModel: "am-speech-alt" });
  });

  it("falls to the catalogue's default when the installation's pick is not offered, or does not stream", async () => {
    withVoiceModels({
      speech: { [VOICE]: "am-speech-gone" },
      realtimeTranscription: { [VOICE]: "am-transcribe-file" },
      realtimeVoice: { [VOICE]: "am-realtime-gone" },
    });
    expect(await startCall()).toMatchObject({
      sttModel: "am-transcribe-live",
      ttsModel: "am-speech-fast",
      realtimeModel: "am-realtime",
    });
  });
});

describe("the speaking model chosen on Voice Models reaches the call's provider request", () => {
  // ElevenLabs' live calls stream over its Text to Speech socket, so the fixture's socket rows are served as
  // ElevenLabs' (player-one-fixture-l21): l21-speech-dialogue stands for Eleven v4, served only on Text to Dialogue.
  const LIVE = "elevenlabs";
  const fetchMock = vi.fn();
  let restoreVoice: (() => void) | undefined;
  beforeEach(() => {
    restoreVoice = installFixtureVoiceProviderAs(LIVE, "player-one-fixture-l21");
    // A fresh response each time: a body is read once.
    fetchMock.mockReset().mockImplementation(
      async () =>
        new Response(JSON.stringify({ sessionId: "vb-1", wsUrl: "/ws/vb-1" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    restoreVoice?.();
  });

  /**
   * Starts a call, then the voice-bot's side of it, and answers with the start request the voice-bot was sent.
   * `between` runs between the two, as when the voice-bot changes after the call was prepared.
   */
  async function voiceBotStart(between?: () => void): Promise<Record<string, unknown>> {
    const started = await startCall(LIVE);
    between?.();
    getVoiceSession.mockReturnValue(started);
    let ok = false;
    await voiceHandlers["voice.bot.start"]({
      params: { sessionKey: started.sessionKey },
      respond(success: boolean) {
        ok = success;
      },
    } as never);
    expect(ok).toBe(true);
    const [, init] = fetchMock.mock.calls.at(-1) as [string, RequestInit];
    return (JSON.parse(init.body as string) as { body: Record<string, unknown> }).body;
  }

  it("sends the voice model on Speech as the call's speech model when the call's socket can stream it", async () => {
    withVoiceModels({ speech: { [LIVE]: "l21-speech-unstated" } });
    expect(await voiceBotStart()).toMatchObject({ ttsProvider: LIVE, ttsModel: "l21-speech-unstated" });
  });

  it("sends the provider's default for a voice model the call's socket cannot stream, as the Voice pages say", async () => {
    withVoiceModels({ speech: { [LIVE]: "l21-speech-dialogue" } });
    expect(await voiceBotStart()).toMatchObject({ ttsProvider: LIVE, ttsModel: "l21-speech-socket" });
  });

  it("sends the voice model on Speech in place of an agent's own model the call's socket cannot stream", async () => {
    // mai's main agent (2026-11-14): its own voice pins Eleven v4, so its calls take the installation's pick.
    getAgentVoiceConfig.mockReturnValue({ ttsProvider: LIVE, ttsModel: "l21-speech-dialogue" });
    withVoiceModels({ speech: { [LIVE]: "l21-speech-unstated" } });
    expect(await voiceBotStart()).toMatchObject({ ttsModel: "l21-speech-unstated" });
  });

  it("sends a Text to Dialogue model, and names the socket, to a voice-bot that announced it speaks it", async () => {
    capabilities.add(VOICE_TUNNEL_CAPABILITY_TEXT_TO_DIALOGUE);
    withVoiceModels({ speech: { [LIVE]: "l21-speech-dialogue" } });
    expect(await voiceBotStart()).toMatchObject({
      ttsProvider: LIVE,
      ttsModel: "l21-speech-dialogue",
      ttsSocket: "text-to-dialogue",
    });
    // An agent's own pin of it too.
    getAgentVoiceConfig.mockReturnValue({ ttsProvider: LIVE, ttsModel: "l21-speech-dialogue-fast" });
    expect(await voiceBotStart()).toMatchObject({
      ttsModel: "l21-speech-dialogue-fast",
      ttsSocket: "text-to-dialogue",
    });
  });

  it("sends the default to a voice-bot that stopped speaking Text to Dialogue after the call was prepared", async () => {
    // A roll back to an older voice-bot between voice.session.start and voice.bot.start.
    capabilities.add(VOICE_TUNNEL_CAPABILITY_TEXT_TO_DIALOGUE);
    withVoiceModels({ speech: { [LIVE]: "l21-speech-dialogue" } });
    expect(await voiceBotStart(() => capabilities.clear())).toMatchObject({
      ttsModel: "l21-speech-socket",
      ttsSocket: "text-to-speech",
    });
  });

  it("swaps a Text to Dialogue model for the default on a voice-bot without the capability, such as an older one", async () => {
    capabilities.add("preparation-ack-v1");
    withVoiceModels({ speech: { [LIVE]: "l21-speech-dialogue" } });
    expect(await voiceBotStart()).toMatchObject({
      ttsProvider: LIVE,
      ttsModel: "l21-speech-socket",
      ttsSocket: "text-to-speech",
    });
  });
});
