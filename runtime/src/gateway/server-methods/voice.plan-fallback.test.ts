/**
 * A live call whose ElevenLabs voice the account's plan refuses.
 *
 * On tenant-1a2b3c4e (v0.3.285, a free ElevenLabs plan) agent main's voice was a
 * Voice Library voice. ElevenLabs' streaming socket answered every reply with
 * no audio and no error, so the call was silent and nothing told the caller
 * or the operator. The call now starts on the house voice (a premade voice
 * every plan renders), the log says why, and `voice.config.get` with
 * `checkPlan` gives the Voice pages the operator's message. ElevenLabs is
 * reached through a stubbed `fetch` answering as it answered that account.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
  buildVoiceSessionKey: (agentId: string, callId: string) => `agent:${agentId}:voice:${callId}`,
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

const NINA = "wjZJDZGwI2sD6seofPVe";
const ALICE = HOUSE_SPEECH_VOICES.elevenlabs;

function stubElevenLabs(tier: string, categories: Record<string, string>) {
  const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
    if (url.endsWith("/v1/user/subscription")) {
      return new Response(JSON.stringify({ tier, character_count: 294, character_limit: 10000 }));
    }
    const voiceId = decodeURIComponent(url.slice(url.lastIndexOf("/") + 1));
    return new Response(JSON.stringify({ voice_id: voiceId, name: "Nina", category: categories[voiceId] }));
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

async function call(method: string, params: Record<string, unknown>) {
  let result: { ok: boolean; payload?: unknown; error?: unknown } = { ok: false };
  await voiceHandlers[method]({
    params,
    respond(ok: boolean, payload?: unknown, error?: unknown) {
      result = { ok, payload, error };
    },
  } as never);
  return result;
}

async function startCall() {
  const result = await call("voice.session.start", { agentId: "main", sessionKey: "agent:main:voice:plan" });
  expect(result.error).toBeUndefined();
  return startVoiceSession.mock.calls.at(-1)?.[0] as Record<string, unknown>;
}

beforeEach(() => {
  __resetVoicePlanChecksForTests();
  getAgentVoiceConfig
    .mockReset()
    .mockReturnValue({ ttsProvider: "elevenlabs", ttsVoiceId: NINA, ttsVoiceName: "Nina" });
  connectedVoiceProviders.mockReset().mockReturnValue(["elevenlabs"]);
  const connection = { provider: "elevenlabs", profileId: "elevenlabs:default", apiKey: "el-key" }; // secret-scan-ok
  resolveVoiceCallConnections.mockReset().mockResolvedValue({ stt: connection, tts: connection });
  resolveVoiceConnection.mockReset().mockResolvedValue(connection);
  startVoiceSession.mockReset().mockImplementation((input: Record<string, unknown>) => ({
    ...input,
    sessionKey: "agent:main:voice:plan",
    callId: "call-1",
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a call whose ElevenLabs voice the plan refuses", () => {
  it("speaks with the house voice instead of starting silent", async () => {
    stubElevenLabs("free", { [NINA]: "professional" });

    expect(await startCall()).toMatchObject({ ttsProvider: "elevenlabs", ttsVoiceId: ALICE });
  });

  it("keeps the agent's voice when the plan includes it", async () => {
    stubElevenLabs("creator", { [NINA]: "professional" });
    expect(await startCall()).toMatchObject({ ttsVoiceId: NINA });

    __resetVoicePlanChecksForTests();
    stubElevenLabs("free", { [NINA]: "premade" });
    expect(await startCall()).toMatchObject({ ttsVoiceId: NINA });
  });

  it("keeps the agent's voice when the plan cannot be read", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down");
      }),
    );

    expect(await startCall()).toMatchObject({ ttsVoiceId: NINA });
  });

  it("does not start a call that could not speak at all, and says why", async () => {
    getAgentVoiceConfig.mockReturnValue({ ttsProvider: "elevenlabs", ttsVoiceId: ALICE });
    stubElevenLabs("free", { [ALICE]: "professional" });

    const result = await call("voice.session.start", { agentId: "main", sessionKey: "agent:main:voice:plan" });

    expect(result.ok).toBe(false);
    expect(result.error).toMatchObject({ code: "voice_session_start_refused" });
    expect(String((result.error as { message?: string }).message)).toContain(
      "Your ElevenLabs plan can't use the voice",
    );
    expect(startVoiceSession).not.toHaveBeenCalled();
  });
});

describe("voice.config.get with checkPlan", () => {
  it("tells the Voice pages the plan refuses the agent's voice, with the remedy", async () => {
    stubElevenLabs("free", { [NINA]: "professional" });

    const result = await call("voice.config.get", { agentId: "main", checkPlan: true });

    expect(result.payload).toMatchObject({
      config: { ttsVoiceId: NINA },
      voicePlan: { refused: true, voiceId: NINA, message: expect.stringContaining("premade voices") },
    });
  });

  it("answers refused: false for a voice the plan includes", async () => {
    stubElevenLabs("free", { [NINA]: "premade" });

    const result = await call("voice.config.get", { agentId: "main", checkPlan: true });

    expect(result.payload).toMatchObject({ voicePlan: { refused: false } });
  });

  it("reads nothing from ElevenLabs unless asked", async () => {
    const fetchMock = stubElevenLabs("free", { [NINA]: "professional" });

    const result = await call("voice.config.get", { agentId: "main" });

    expect(result.payload).not.toHaveProperty("voicePlan");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
