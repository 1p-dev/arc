/**
 * Who started a call is read from the connection that started it, never from the request (`voice/call-starter-origin.ts`,
 * T-inside-rule item 23). The review of #270 (A-1125-15) asked for the door's own proof: a `startedByOrigin` a client
 * puts in `voice.session.start`'s params is not what the call records.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HOUSE_SPEECH_VOICES } from "../../canon/voice-speech-models.js";
import { __resetVoicePlanChecksForTests } from "../../voice/voice-plan-check.js";

const {
  getAgentVoiceConfig,
  connectedVoiceProviders,
  resolveVoiceCallConnections,
  resolveVoiceConnection,
  startVoiceSession,
} = vi.hoisted(() => ({
  getAgentVoiceConfig: vi.fn(),
  connectedVoiceProviders: vi.fn(),
  resolveVoiceCallConnections: vi.fn(),
  resolveVoiceConnection: vi.fn(),
  startVoiceSession: vi.fn(),
}));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => ({}),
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
  resolveVoiceConnection,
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

const ALICE = HOUSE_SPEECH_VOICES.elevenlabs;

/** `voice.session.start` from this connection, with these params; what the call was started with. */
async function startFrom(client: unknown, params: Record<string, unknown>) {
  let result: { ok: boolean; error?: unknown } = { ok: false };
  await voiceHandlers["voice.session.start"]({
    params: { agentId: "main", sessionKey: "agent:main:voice:origin", ...params },
    client,
    respond(ok: boolean, _payload?: unknown, error?: unknown) {
      result = { ok, error };
    },
  } as never);
  return { result, started: startVoiceSession.mock.calls.at(-1)?.[0] as Record<string, unknown> | undefined };
}

beforeEach(() => {
  __resetVoicePlanChecksForTests();
  // A house voice: no plan check reaches ElevenLabs.
  getAgentVoiceConfig.mockReset().mockReturnValue({ ttsProvider: "elevenlabs", ttsVoiceId: ALICE });
  connectedVoiceProviders.mockReset().mockReturnValue(["elevenlabs"]);
  const connection = { provider: "elevenlabs", profileId: "elevenlabs:default", apiKey: "el-key" }; // secret-scan-ok
  resolveVoiceCallConnections.mockReset().mockResolvedValue({ stt: connection, tts: connection });
  resolveVoiceConnection.mockReset().mockResolvedValue(connection);
  startVoiceSession.mockReset().mockImplementation((input: Record<string, unknown>) => ({
    ...input,
    sessionKey: "agent:main:voice:origin",
    callId: "call-1",
  }));
});

describe("who started a call, at voice.session.start", () => {
  it("ignores a startedByOrigin in the params: a write-only device's call is api", async () => {
    const { started } = await startFrom({ connect: { scopes: ["operator.write"] } }, { startedByOrigin: "operator" });

    // Refused outright, or started from the connection's own answer: never as the operator.
    expect(started?.startedByOrigin ?? "not started").not.toBe("operator");
    if (started) {
      expect(started.startedByOrigin).toBe("api");
    }
  });

  it("ignores a startedByOrigin in the params the other way too: the operator's device stays the operator", async () => {
    const { started } = await startFrom({ connect: { scopes: ["operator.admin"] } }, { startedByOrigin: "api" });

    if (started) {
      expect(started.startedByOrigin).toBe("operator");
    }
  });
});
