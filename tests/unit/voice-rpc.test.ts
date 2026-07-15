import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  armVoiceSessionPreparationLease,
  getAgentVoiceConfig,
  getVoiceBotPublicUrl,
  getVoiceBotUrl,
  getVoiceSession,
  hasVoiceBotUrl,
  listVoiceCredentials,
  recordVoiceCallEnded,
  recordVoiceCallStarted,
  resolveVoiceCredentials,
  startVoiceSession,
  validateVoiceCredential,
} = vi.hoisted(() => ({
  armVoiceSessionPreparationLease: vi.fn(),
  getAgentVoiceConfig: vi.fn(),
  getVoiceBotPublicUrl: vi.fn(),
  getVoiceBotUrl: vi.fn(),
  getVoiceSession: vi.fn(),
  hasVoiceBotUrl: vi.fn(),
  listVoiceCredentials: vi.fn(),
  recordVoiceCallEnded: vi.fn(),
  recordVoiceCallStarted: vi.fn(),
  resolveVoiceCredentials: vi.fn(),
  startVoiceSession: vi.fn(),
  validateVoiceCredential: vi.fn(),
}));

vi.mock("openclaw/plugin-sdk/system-entry", () => ({ appendSystemEntry: vi.fn() }));
vi.mock("../../plugin/src/openclaw-paths.js", () => ({
  getConfigPath: () => "missing-openclaw.json",
}));
vi.mock("../../plugin/src/voice-tunnel.js", () => ({
  VOICE_TUNNEL_CAPABILITY_PREPARATION_ACK: "preparation-ack-v1",
  VoiceTunnelClient: class VoiceTunnelClient {
    connect() {}
    getGatewayId() { return "gateway-test"; }
    supportsCapability(capability: string) { return capability === "preparation-ack-v1"; }
  },
}));
vi.mock("../../plugin/src/voice-config.js", () => ({
  getAgentVoiceConfig,
  setAgentVoiceConfig: vi.fn(),
  getVoiceBotUrl,
  getVoiceBotPublicUrl,
  hasVoiceBotUrl,
}));
vi.mock("../../plugin/src/voice-sessions.js", () => ({
  armVoiceSessionPreparationLease,
  endVoiceSession: vi.fn(),
  getVoiceSession,
  recordVoiceCallEnded,
  recordVoiceCallStarted,
  startVoiceSession,
}));
vi.mock("../../plugin/src/voice-credentials.js", () => ({
  listProviderVoices: vi.fn(),
  listVoiceCredentials,
  removeVoiceCredential: vi.fn(),
  resolveVoiceCredentials,
  upsertVoiceCredential: vi.fn(),
  validateVoiceCredential,
}));

import { installVoiceTunnelAndRpcs } from "../../plugin/src/rpc/voice.js";

const session = {
  agentId: "main",
  callId: "call-1",
  instanceId: "instance-1",
  sessionKey: "agent:main:aa:voice-test",
  transport: "pipecat",
  startedAt: "2026-07-15T00:00:00.000Z",
  updatedAt: "2026-07-15T00:00:00.000Z",
  sttProvider: "elevenlabs",
  ttsProvider: "elevenlabs",
};

function makeApi() {
  const handlers = new Map<string, (request: any) => Promise<void>>();
  const runAgent = vi.fn().mockResolvedValue({ runId: "unexpected" });
  const api = {
    logger: {
      debug: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
    },
    registerGatewayMethod(name: string, handler: (request: any) => Promise<void>) {
      handlers.set(name, handler);
    },
    runtime: { subagent: { run: runAgent } },
  };
  installVoiceTunnelAndRpcs(api as any, "/state");

  return {
    runAgent,
    async callStart(overrides: Record<string, unknown> = {}) {
      let response: { ok: boolean; payload?: any; error?: any } | undefined;
      await handlers.get("voice.session.start")?.({
        params: {
          agentId: session.agentId,
          callId: session.callId,
          sessionKey: session.sessionKey,
          sttProvider: session.sttProvider,
          ttsProvider: session.ttsProvider,
          ...overrides,
        },
        respond(ok: boolean, payload?: any, error?: any) {
          response = { ok, payload, error };
        },
      });
      return response;
    },
  };
}

describe("voice.session.start", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    process.env.OPENCLAW_GATEWAY_TOKEN = "voice-rpc-test-token"; // secret-scan-ok: test fixture
    delete (globalThis as Record<string, unknown>).__voiceTunnelClient;
    getAgentVoiceConfig.mockReset().mockReturnValue(undefined);
    getVoiceBotPublicUrl.mockReset().mockReturnValue("https://voice.example");
    getVoiceBotUrl.mockReset().mockReturnValue("ws://voice.test/tunnel");
    getVoiceSession.mockReset();
    hasVoiceBotUrl.mockReset().mockReturnValue(true);
    listVoiceCredentials.mockReset().mockReturnValue([]);
    recordVoiceCallEnded.mockReset();
    recordVoiceCallStarted.mockReset();
    armVoiceSessionPreparationLease.mockReset();
    resolveVoiceCredentials.mockReset().mockReturnValue({});
    startVoiceSession.mockReset().mockReturnValue(session);
    validateVoiceCredential.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    delete process.env.OPENCLAW_GATEWAY_TOKEN;
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("starts a fresh call without dispatching an agent warm-up turn", async () => {
    getVoiceSession.mockReturnValueOnce(undefined).mockReturnValue(session);
    const api = makeApi();

    await expect(api.callStart()).resolves.toMatchObject({
      ok: true,
      payload: { sessionKey: session.sessionKey, callId: session.callId },
    });

    expect(api.runAgent).not.toHaveBeenCalled();
    expect(recordVoiceCallStarted).toHaveBeenCalledTimes(1);
    expect(armVoiceSessionPreparationLease).toHaveBeenCalledWith(session);
    expect(startVoiceSession).toHaveBeenCalledWith(expect.objectContaining({
      instanceIdRequired: true,
    }));

    await vi.advanceTimersByTimeAsync(10_000);

    expect(api.runAgent).not.toHaveBeenCalled();
    expect(recordVoiceCallStarted).toHaveBeenCalledTimes(3);
  });

  it("does not duplicate the call marker when the live call reconnects", async () => {
    getVoiceSession.mockReturnValue(session);
    const api = makeApi();

    await expect(api.callStart()).resolves.toMatchObject({ ok: true });
    await vi.advanceTimersByTimeAsync(10_000);

    expect(api.runAgent).not.toHaveBeenCalled();
    expect(recordVoiceCallStarted).not.toHaveBeenCalled();
    expect(armVoiceSessionPreparationLease).not.toHaveBeenCalled();
  });

  it("ignores legacy per-call model overrides", async () => {
    getVoiceSession.mockReturnValueOnce(undefined).mockReturnValue(session);
    const api = makeApi();

    await expect(api.callStart({
      voiceModelProvider: "anthropic",
      voiceModel: "claude-haiku-4-5-20251001",
      llmProvider: "openai",
      llmModel: "gpt-5.5",
    })).resolves.toMatchObject({ ok: true });

    const input = startVoiceSession.mock.calls[0]?.[0];
    expect(input).not.toHaveProperty("llmProvider");
    expect(input).not.toHaveProperty("llmModel");
  });

  it("rejects a missing matching provider key before registering a call", async () => {
    getVoiceSession.mockReturnValue(undefined);
    resolveVoiceCredentials.mockImplementation(() => {
      throw new Error("No elevenlabs voice API key is connected for speech recognition.");
    });
    const api = makeApi();

    await expect(api.callStart()).resolves.toMatchObject({
      ok: false,
      error: {
        code: "voice_session_start_error",
        message: expect.stringContaining("No elevenlabs voice API key"),
      },
    });
    expect(startVoiceSession).not.toHaveBeenCalled();
    expect(recordVoiceCallStarted).not.toHaveBeenCalled();
  });
});
