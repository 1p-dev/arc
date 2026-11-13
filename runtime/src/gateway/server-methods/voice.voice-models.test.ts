/**
 * voice.session.start reads the installation's voice models
 * (agents.defaults.voiceModels) between the agent's own pin and the model
 * catalogue's default, for the live transcription, speech and realtime models,
 * and a superseded id, the agent's or the installation's, lands on its
 * successor with no config edit. On the fixture catalogue's voice provider.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installFixtureCatalogue } from "../../../test/helpers/models.js";
import type { PlayerOneConfig } from "../../config/config.js";

const { getAgentVoiceConfig, connectedVoiceProviders, resolveVoiceCallConnections, startVoiceSession, state } =
  vi.hoisted(() => ({
    getAgentVoiceConfig: vi.fn(),
    connectedVoiceProviders: vi.fn(),
    resolveVoiceCallConnections: vi.fn(),
    startVoiceSession: vi.fn(),
    state: { cfg: {} as Record<string, unknown> },
  }));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => state.cfg,
}));
vi.mock("../system-entry.js", () => ({ appendSystemEntry: vi.fn() }));
vi.mock("../../voice/realtime-mode.js", () => ({ resolveRealtimeVoiceSession: vi.fn(async () => undefined) }));
vi.mock("../../voice/sessions.js", () => ({
  armVoiceSessionPreparationLease: vi.fn(),
  browserVoiceSession: (record: Record<string, unknown>) => record,
  endVoiceSession: vi.fn(),
  getVoiceSession: vi.fn(() => undefined),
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
    supportsCapability: () => false,
    isConnected: () => true,
    status: () => ({ configured: true, connected: true }),
    ping: async () => 3,
  }),
}));

const { voiceHandlers } = await import("./voice.js");

// The fixture's voice provider, speaking and listening on the same call.
const VOICE = "player-one-fixture-am";

async function startCall(): Promise<Record<string, unknown>> {
  let ok = false;
  let error: unknown;
  await voiceHandlers["voice.session.start"]({
    params: { agentId: "main", sessionKey: "agent:main:aa:voice-models", sttProvider: VOICE, ttsProvider: VOICE },
    respond(success: boolean, _payload?: unknown, failure?: unknown) {
      ok = success;
      error = failure;
    },
  } as never);
  expect(error).toBeUndefined();
  expect(ok).toBe(true);
  return startVoiceSession.mock.calls.at(-1)?.[0] as Record<string, unknown>;
}

function withVoiceModels(voiceModels: NonNullable<NonNullable<PlayerOneConfig["agents"]>["defaults"]>["voiceModels"]) {
  state.cfg = { agents: { defaults: { voiceModels } } };
}

let restore: (() => void) | undefined;
beforeEach(() => {
  restore = installFixtureCatalogue();
  state.cfg = {};
  getAgentVoiceConfig.mockReset().mockReturnValue(undefined);
  connectedVoiceProviders.mockReset().mockReturnValue([]);
  resolveVoiceCallConnections.mockReset().mockResolvedValue({});
  startVoiceSession.mockReset().mockImplementation((input: Record<string, unknown>) => ({
    ...input,
    sessionKey: "agent:main:aa:voice-models",
    callId: "call-1",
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
