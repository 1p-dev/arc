import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  getAgentVoiceConfig,
  getVoiceBotPublicUrl,
  getVoiceBotUrl,
  getVoiceSession,
  hasVoiceBotUrl,
  recordVoiceCallEnded,
  recordVoiceCallStarted,
  resolveVoiceCredentials,
  startVoiceSession,
} = vi.hoisted(() => ({
  getAgentVoiceConfig: vi.fn(),
  getVoiceBotPublicUrl: vi.fn(),
  getVoiceBotUrl: vi.fn(),
  getVoiceSession: vi.fn(),
  hasVoiceBotUrl: vi.fn(),
  recordVoiceCallEnded: vi.fn(),
  recordVoiceCallStarted: vi.fn(),
  resolveVoiceCredentials: vi.fn(),
  startVoiceSession: vi.fn(),
}));

vi.mock("openclaw/plugin-sdk/system-entry", () => ({ appendSystemEntry: vi.fn() }));
vi.mock("../../plugin/src/openclaw-paths.js", () => ({
  getConfigPath: () => "missing-openclaw.json",
}));
vi.mock("../../plugin/src/voice-tunnel.js", () => ({
  VoiceTunnelClient: class VoiceTunnelClient {},
}));
vi.mock("../../plugin/src/voice-config.js", () => ({
  getAgentVoiceConfig,
  setAgentVoiceConfig: vi.fn(),
  getVoiceBotUrl,
  getVoiceBotPublicUrl,
  hasVoiceBotUrl,
}));
vi.mock("../../plugin/src/voice-sessions.js", () => ({
  endVoiceSession: vi.fn(),
  getVoiceSession,
  recordVoiceCallEnded,
  recordVoiceCallStarted,
  startVoiceSession,
}));
vi.mock("../../plugin/src/voice-credentials.js", () => ({
  listProviderVoices: vi.fn(),
  listVoiceCredentials: vi.fn(),
  removeVoiceCredential: vi.fn(),
  resolveVoiceCredentials,
  upsertVoiceCredential: vi.fn(),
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
    async callStart() {
      let response: { ok: boolean; payload?: any; error?: any } | undefined;
      await handlers.get("voice.session.start")?.({
        params: {
          agentId: session.agentId,
          callId: session.callId,
          sessionKey: session.sessionKey,
          sttProvider: session.sttProvider,
          ttsProvider: session.ttsProvider,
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
    delete (globalThis as Record<string, unknown>).__voiceTunnelClient;
    getAgentVoiceConfig.mockReset().mockReturnValue(undefined);
    getVoiceBotPublicUrl.mockReset().mockReturnValue("https://voice.example");
    getVoiceBotUrl.mockReset().mockReturnValue(undefined);
    getVoiceSession.mockReset();
    hasVoiceBotUrl.mockReset().mockReturnValue(true);
    recordVoiceCallEnded.mockReset();
    recordVoiceCallStarted.mockReset();
    resolveVoiceCredentials.mockReset().mockReturnValue({});
    startVoiceSession.mockReset().mockReturnValue(session);
  });

  afterEach(() => {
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
  });
});
