import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  armVoiceSessionPreparationLease,
  configureVoicePrimeRuntime,
  getAgentVoiceConfig,
  getVoiceBotPublicUrl,
  getVoiceBotUrl,
  getVoiceSession,
  hasVoiceBotUrl,
  listVoiceCredentials,
  recordVoiceCallEnded,
  primeVoiceCall,
  resolveVoiceCredentials,
  startVoiceSession,
  validateVoiceCredential,
} = vi.hoisted(() => ({
  armVoiceSessionPreparationLease: vi.fn(),
  configureVoicePrimeRuntime: vi.fn(),
  getAgentVoiceConfig: vi.fn(),
  getVoiceBotPublicUrl: vi.fn(),
  getVoiceBotUrl: vi.fn(),
  getVoiceSession: vi.fn(),
  hasVoiceBotUrl: vi.fn(),
  listVoiceCredentials: vi.fn(),
  recordVoiceCallEnded: vi.fn(),
  primeVoiceCall: vi.fn(),
  resolveVoiceCredentials: vi.fn(),
  startVoiceSession: vi.fn(),
  validateVoiceCredential: vi.fn(),
}));

vi.mock("easy/plugin-sdk/system-entry", () => ({ appendSystemEntry: vi.fn() }));
vi.mock("easy/plugin-sdk/easy-paths", () => ({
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
// One double, not two: chunk 12 moved the call registry AND the credential
// store behind `easy/plugin-sdk/easy-voice`, so a second `vi.mock` on that
// specifier would silently replace the first.
vi.mock("easy/plugin-sdk/easy-voice", () => ({
  armVoiceSessionPreparationLease,
  configureVoicePrimeRuntime,
  endVoiceSession: vi.fn(),
  getVoiceSession,
  recordVoiceCallEnded,
  primeVoiceCall,
  startVoiceSession,
  listProviderVoices: vi.fn(),
  listVoiceCredentials,
  removeVoiceCredential: vi.fn(),
  resolveVoiceCredentials,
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
  const runAgent = vi.fn().mockResolvedValue({ runId: "voice-prime-run" });
  const waitForRun = vi.fn().mockResolvedValue({ status: "ok" });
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
    runtime: { subagent: { run: runAgent, waitForRun } },
  };
  installVoiceTunnelAndRpcs(api as any, "/state");

  return {
    runAgent,
    waitForRun,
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
    async callPrime(overrides: Record<string, unknown> = {}) {
      let response: { ok: boolean; payload?: any; error?: any } | undefined;
      await handlers.get("voice.session.prime")?.({
        params: {
          sessionKey: session.sessionKey,
          callId: session.callId,
          instanceId: session.instanceId,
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
    process.env.OPENCLAW_GATEWAY_TOKEN = "voice-rpc-test-token"; // secret-scan-ok: test fixture
    delete (globalThis as Record<string, unknown>).__voiceTunnelClient;
    getAgentVoiceConfig.mockReset().mockReturnValue(undefined);
    getVoiceBotPublicUrl.mockReset().mockReturnValue("https://voice.example");
    getVoiceBotUrl.mockReset().mockReturnValue("ws://voice.test/tunnel");
    getVoiceSession.mockReset();
    hasVoiceBotUrl.mockReset().mockReturnValue(true);
    listVoiceCredentials.mockReset().mockReturnValue([]);
    recordVoiceCallEnded.mockReset();
    configureVoicePrimeRuntime.mockReset();
    primeVoiceCall.mockReset().mockResolvedValue({ runId: "voice-prime-run" });
    armVoiceSessionPreparationLease.mockReset();
    resolveVoiceCredentials.mockReset().mockReturnValue({});
    startVoiceSession.mockReset().mockReturnValue(session);
    validateVoiceCredential.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    delete process.env.OPENCLAW_GATEWAY_TOKEN;
  });

  it("primes a fresh call from its typed start entry", async () => {
    getVoiceSession.mockReturnValueOnce(undefined);
    const api = makeApi();

    await expect(api.callStart()).resolves.toMatchObject({
      ok: true,
      payload: { sessionKey: session.sessionKey, callId: session.callId },
    });

    expect(primeVoiceCall).toHaveBeenCalledOnce();
    expect(primeVoiceCall).toHaveBeenCalledWith(session);
    expect(armVoiceSessionPreparationLease).toHaveBeenCalledWith(session);
    expect(startVoiceSession).toHaveBeenCalledWith(expect.objectContaining({
      instanceIdRequired: true,
    }));
  });

  it("never returns resolved provider keys to the browser RPC", async () => {
    getVoiceSession.mockReturnValueOnce(undefined);
    resolveVoiceCredentials.mockReturnValueOnce({
      sttCredentialId: "voice:openai:default",
      sttApiKey: "stt-provider-secret", // secret-scan-ok
      ttsCredentialId: "voice:openai:default",
      ttsApiKey: "tts-provider-secret", // secret-scan-ok
    });
    const api = makeApi();

    const response = await api.callStart();
    expect(response).toMatchObject({ ok: true });
    const serialized = JSON.stringify(response);
    expect(serialized).not.toContain("stt-provider-secret");
    expect(serialized).not.toContain("tts-provider-secret");
    expect(response?.payload).not.toHaveProperty("runtime");
  });

  it("waits for the hidden preparation run before the call can continue", async () => {
    const api = makeApi();
    const runPrime = configureVoicePrimeRuntime.mock.calls[0]?.[0];
    if (!runPrime) throw new Error("voice prime runtime was not configured");

    await expect(runPrime({ sessionKey: session.sessionKey })).resolves.toEqual({
      runId: "voice-prime-run",
    });

    expect(api.runAgent).toHaveBeenCalledWith({ sessionKey: session.sessionKey });
    expect(api.waitForRun).toHaveBeenCalledWith({
      runId: "voice-prime-run",
      timeoutMs: 90_000,
    });
  });

  it("surfaces a failed hidden preparation run before audio starts", async () => {
    const api = makeApi();
    api.waitForRun.mockResolvedValueOnce({
      status: "error",
      error: "Typed voice preparation is unavailable for this runtime.",
    });
    const runPrime = configureVoicePrimeRuntime.mock.calls[0]?.[0];
    if (!runPrime) throw new Error("voice prime runtime was not configured");

    await expect(runPrime({ sessionKey: session.sessionKey })).rejects.toThrow(
      "Typed voice preparation is unavailable for this runtime.",
    );
  });

  it("defers a new-chat prime until the UI has applied its session model", async () => {
    getVoiceSession.mockReturnValueOnce(undefined).mockReturnValueOnce(session);
    const api = makeApi();

    await expect(api.callStart({ deferPrime: true })).resolves.toMatchObject({ ok: true });
    expect(primeVoiceCall).not.toHaveBeenCalled();

    await expect(api.callPrime()).resolves.toMatchObject({
      ok: true,
      payload: { runId: "voice-prime-run" },
    });
    expect(primeVoiceCall).toHaveBeenCalledOnce();
    expect(primeVoiceCall).toHaveBeenCalledWith(session);
  });

  it("does not duplicate the call marker when the live call reconnects", async () => {
    getVoiceSession.mockReturnValue(session);
    const api = makeApi();

    await expect(api.callStart()).resolves.toMatchObject({ ok: true });

    expect(primeVoiceCall).not.toHaveBeenCalled();
    expect(armVoiceSessionPreparationLease).not.toHaveBeenCalled();
  });

  it("ignores legacy per-call model overrides", async () => {
    getVoiceSession.mockReturnValueOnce(undefined);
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
    expect(primeVoiceCall).not.toHaveBeenCalled();
  });
});
