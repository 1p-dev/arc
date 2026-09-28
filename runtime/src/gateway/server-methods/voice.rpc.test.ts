/**
 * The `voice.*` handler contract, moved here with the handlers.
 *
 * This was `platform-tests/unit/voice-rpc.test.ts`, driving the plugin's registrar. The
 * handlers are core now, so the doubles name the modules `server-methods/voice.ts`
 * actually imports rather than the seam it used to reach them through -- a
 * double aimed at `easy/plugin-sdk/easy-voice` would resolve nothing the code
 * under test binds, which is how four cases in the setup-tool suite came to
 * fail as `no_credential` earlier in this chunk.
 *
 * The two cases about the invisible prime RUNNER stayed in the tests lane: the
 * runner needs `api.runtime.subagent` and is still registered by the plugin.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel, installFixtureCatalogue, realCatalogue } from "../../../test/helpers/models.js";
import { speaksOnLiveCalls } from "../../canon/voice-speech-models.js";
import { bundledCatalogue } from "../../catalog/catalogue-holder.js";

const {
  armVoiceSessionPreparationLease,
  getAgentVoiceConfig,
  getVoiceBotPublicUrl,
  getVoiceBotUrl,
  getVoiceSession,
  hasVoiceBotUrl,
  listVoiceCredentials,
  recordVoiceCallEnded,
  primeVoiceCall,
  resolveRealtimeVoiceSession,
  resolveVoiceCredentials,
  startVoiceSession,
  validateVoiceCredential,
} = vi.hoisted(() => ({
  resolveRealtimeVoiceSession: vi.fn(),
  armVoiceSessionPreparationLease: vi.fn(),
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

vi.mock("../system-entry.js", () => ({ appendSystemEntry: vi.fn() }));
vi.mock("../../voice/realtime-mode.js", () => ({ resolveRealtimeVoiceSession }));
vi.mock("../../voice/sessions.js", () => ({
  armVoiceSessionPreparationLease,
  // The real projection, so the test pins what the browser actually gets.
  browserVoiceSession: (record: Record<string, unknown>) => {
    const { realtimeInstructions: _hidden, ...rest } = record;
    return rest;
  },
  endVoiceSession: vi.fn(),
  getVoiceSession,
  primeVoiceCall,
  recordVoiceCallEnded,
  startVoiceSession,
}));
vi.mock("../../voice/credentials.js", () => ({
  listProviderVoices: vi.fn(),
  listVoiceCredentials,
  removeVoiceCredential: vi.fn(),
  resolveVoiceCredentials,
  validateVoiceCredential,
}));
vi.mock("../../voice/config.js", () => ({
  getAgentVoiceConfig,
  setAgentVoiceConfig: vi.fn(),
  getVoiceBotUrl,
  getVoiceBotPublicUrl,
  hasVoiceBotUrl,
}));
vi.mock("../../voice/setup-tool.js", () => ({ linkVoiceCredentialRef: vi.fn() }));
vi.mock("../../voice/conversation-modes.js", () => ({
  getSpeakBackMode: vi.fn(),
  setSpeakBackMode: vi.fn(),
  SPEAK_BACK_MODE: "speak-back",
}));
vi.mock("../../voice/tunnel-runtime.js", () => ({
  getVoiceTunnelClient: () => ({
    getGatewayId: () => "gateway-test",
    supportsCapability: (capability: string) => capability === "preparation-ack-v1",
    isConnected: () => true,
    status: () => ({ configured: true, connected: true }),
    ping: async () => 3,
  }),
}));

const { voiceHandlers } = await import("./voice.js");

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

type Responded = { ok: boolean; payload?: any; error?: any } | undefined;

async function invoke(method: string, params: Record<string, unknown>): Promise<Responded> {
  let response: Responded;
  await voiceHandlers[method]({
    params,
    respond(ok: boolean, payload?: unknown, error?: unknown) {
      response = { ok, payload, error };
    },
  } as never);
  return response;
}

function makeApi() {
  return {
    async callStart(overrides: Record<string, unknown> = {}) {
      return invoke("voice.session.start", {
        agentId: session.agentId,
        callId: session.callId,
        sessionKey: session.sessionKey,
        sttProvider: session.sttProvider,
        ttsProvider: session.ttsProvider,
        ...overrides,
      });
    },
    async callPrime(overrides: Record<string, unknown> = {}) {
      return invoke("voice.session.prime", {
        sessionKey: session.sessionKey,
        callId: session.callId,
        instanceId: session.instanceId,
        ...overrides,
      });
    },
  };
}

describe("voice.* as core handlers", () => {
  beforeEach(() => {
    getAgentVoiceConfig.mockReset().mockReturnValue(undefined);
    getVoiceBotPublicUrl.mockReset().mockReturnValue("https://voice.example");
    getVoiceBotUrl.mockReset().mockReturnValue("ws://voice.test/tunnel");
    getVoiceSession.mockReset();
    hasVoiceBotUrl.mockReset().mockReturnValue(true);
    listVoiceCredentials.mockReset().mockReturnValue([]);
    recordVoiceCallEnded.mockReset();
    primeVoiceCall.mockReset().mockResolvedValue({ runId: "voice-prime-run" });
    armVoiceSessionPreparationLease.mockReset();
    resolveVoiceCredentials.mockReset().mockReturnValue({});
    startVoiceSession.mockReset().mockReturnValue(session);
    validateVoiceCredential.mockReset().mockResolvedValue(undefined);
    resolveRealtimeVoiceSession.mockReset().mockResolvedValue(undefined);
  });

  it("runs a fast-voice agent's call on OpenAI Realtime, decided here and not by the browser (#821)", async () => {
    getVoiceSession.mockReturnValueOnce(undefined);
    getAgentVoiceConfig.mockReturnValue({
      realtimeMode: true,
      ttsProvider: "elevenlabs",
      ttsVoiceId: "eleven-voice",
      ttsModel: realCatalogue.kindDefault("speech", "elevenlabs", "speech").id,
      sttProvider: "elevenlabs",
      sttModel: realCatalogue.kindDefault("transcription", "elevenlabs", "realtime-transcription").id,
    });
    listVoiceCredentials.mockReturnValue([{ credentialId: "voice:openai:default", provider: "openai" }]);
    const realtimeModel = realCatalogue.kindDefault("realtime", "openai", "realtime-voice").id;
    resolveRealtimeVoiceSession.mockResolvedValue({
      model: realtimeModel,
      voice: "marin",
      instructions: "You are Ada. The operator prefers short answers.",
    });
    startVoiceSession.mockImplementation((input: Record<string, unknown>) => ({ ...session, ...input }));

    // The in-chat orb sends no providers or models: the agent's config decides.
    const response = await makeApi().callStart({
      sttProvider: "",
      ttsProvider: "",
      sttCredentialId: "voice:elevenlabs:default",
      ttsCredentialId: "voice:elevenlabs:default",
    });

    expect(resolveRealtimeVoiceSession).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: "main", sessionKey: session.sessionKey }),
    );
    // Both directions are OpenAI and use the OpenAI key, whatever the request named.
    expect(resolveVoiceCredentials).toHaveBeenCalledWith(
      expect.objectContaining({
        sttProvider: "openai",
        ttsProvider: "openai",
        sttCredentialId: undefined,
        ttsCredentialId: undefined,
      }),
    );
    expect(startVoiceSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sttProvider: "openai",
        ttsProvider: "openai",
        // OpenAI's catalogue defaults, not the agent's ElevenLabs models.
        sttModel: realCatalogue.kindDefault("transcription", "openai", "realtime-transcription").id,
        ttsModel: realCatalogue.kindDefault("speech", "openai", "speech").id,
        ttsVoiceId: "marin",
        realtimeMode: true,
        realtimeModel,
        realtimeVoice: "marin",
        realtimeInstructions: "You are Ada. The operator prefers short answers.",
      }),
    );
    expect(response?.payload?.session).toMatchObject({ realtimeMode: true, realtimeModel });
    // The instructions carry the operator's notes: the tunnel gets them, the browser does not.
    expect(JSON.stringify(response)).not.toContain("prefers short answers");
  });

  it("runs every other call the ordinary way, all-OpenAI or not", async () => {
    getVoiceSession.mockReturnValueOnce(undefined);
    getAgentVoiceConfig.mockReturnValue({ ttsProvider: "openai", sttProvider: "openai", ttsVoiceId: "cedar" });

    await makeApi().callStart({ sttProvider: "", ttsProvider: "" });

    const input = startVoiceSession.mock.calls[0][0] as Record<string, unknown>;
    expect(input).toMatchObject({ sttProvider: "openai", ttsProvider: "openai", ttsVoiceId: "cedar" });
    expect(input).not.toHaveProperty("realtimeMode");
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
    expect(startVoiceSession).toHaveBeenCalledWith(
      expect.objectContaining({
        instanceIdRequired: true,
      }),
    );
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

    await expect(
      api.callStart({
        voiceModelProvider: fixtureModel("api-mini").provider,
        voiceModel: fixtureModel("api-mini").id,
        llmProvider: fixtureModel("api-flagship").provider,
        llmModel: fixtureModel("api-flagship").id,
      }),
    ).resolves.toMatchObject({ ok: true });

    const input = startVoiceSession.mock.calls[0]?.[0];
    expect(input).not.toHaveProperty("llmProvider");
    expect(input).not.toHaveProperty("llmModel");
  });

  it("starts a call on the catalogue's models, each sent as the catalogue's current id", async () => {
    getVoiceSession.mockReturnValue(undefined);
    const api = makeApi();

    // One provider for both directions: its live transcription and reply models,
    // and its realtime model where it has one (ElevenLabs has none).
    await expect(api.callStart()).resolves.toMatchObject({ ok: true });
    expect(startVoiceSession).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sttModel: realCatalogue.kindDefault("transcription", "elevenlabs", "realtime-transcription").id,
        ttsModel: realCatalogue.kindDefault("speech", "elevenlabs", "speech").id,
        realtimeModel: undefined,
      }),
    );

    await expect(api.callStart({ sttProvider: "openai", ttsProvider: "openai" })).resolves.toMatchObject({ ok: true });
    expect(startVoiceSession).toHaveBeenLastCalledWith(
      expect.objectContaining({
        realtimeModel: realCatalogue.kindDefault("realtime", "openai", "realtime-voice").id,
      }),
    );

    // A stored model the catalogue superseded speaks on its successor, where
    // the live-call socket serves the successor.
    const speech = bundledCatalogue().providers.find((entry) => entry.id === "elevenlabs")?.kinds?.speech;
    const [dropped, successor] =
      Object.entries(speech?.superseded ?? {}).find(([, next]) =>
        realCatalogue
          .kindRows("speech", "elevenlabs")
          .some((row) => row.id === next && speaksOnLiveCalls("elevenlabs", row.row)),
      ) ?? [];
    expect(dropped).toBeDefined();
    getAgentVoiceConfig.mockReturnValue({ ttsProvider: "elevenlabs", ttsModel: dropped });
    await expect(api.callStart()).resolves.toMatchObject({ ok: true });
    expect(startVoiceSession).toHaveBeenLastCalledWith(expect.objectContaining({ ttsModel: successor }));
  });

  it("speaks only with a model the live-call socket serves: one off it, stored, superseded or asked for, takes the default", async () => {
    getVoiceSession.mockReturnValue(undefined);
    const api = makeApi();
    const replyDefault = realCatalogue.kindDefault("speech", "elevenlabs", "speech").id;
    const rows = realCatalogue.kindRows("speech", "elevenlabs");
    const offSocket = rows.filter((row) => !speaksOnLiveCalls("elevenlabs", row.row));
    expect(offSocket.length).toBeGreaterThan(0);

    // Stored on the agent.
    for (const row of offSocket) {
      getAgentVoiceConfig.mockReturnValue({ ttsProvider: "elevenlabs", ttsModel: row.id });
      await expect(api.callStart()).resolves.toMatchObject({ ok: true });
      expect(startVoiceSession).toHaveBeenLastCalledWith(expect.objectContaining({ ttsModel: replyDefault }));
    }

    // A superseded id whose successor is off the socket: the call used to send the successor.
    const speech = bundledCatalogue().providers.find((entry) => entry.id === "elevenlabs")?.kinds?.speech;
    const [dropped] =
      Object.entries(speech?.superseded ?? {}).find(([, next]) => offSocket.some((row) => row.id === next)) ?? [];
    expect(dropped).toBeDefined();
    getAgentVoiceConfig.mockReturnValue({ ttsProvider: "elevenlabs", ttsModel: dropped });
    await expect(api.callStart()).resolves.toMatchObject({ ok: true });
    expect(startVoiceSession).toHaveBeenLastCalledWith(expect.objectContaining({ ttsModel: replyDefault }));

    // Asked for by the request.
    getAgentVoiceConfig.mockReturnValue(undefined);
    await expect(api.callStart({ ttsModel: offSocket[0]?.id })).resolves.toMatchObject({ ok: true });
    expect(startVoiceSession).toHaveBeenLastCalledWith(expect.objectContaining({ ttsModel: replyDefault }));

    // A row the socket serves that is not the default is kept, as before.
    const otherLive = rows.find((row) => speaksOnLiveCalls("elevenlabs", row.row) && row.id !== replyDefault);
    expect(otherLive).toBeDefined();
    await expect(api.callStart({ ttsModel: otherLive?.id })).resolves.toMatchObject({ ok: true });
    expect(startVoiceSession).toHaveBeenLastCalledWith(expect.objectContaining({ ttsModel: otherLive?.id }));

    // OpenAI's live replies go over HTTP, so every OpenAI row is sent as asked.
    for (const row of realCatalogue.kindRows("speech", "openai")) {
      await expect(
        api.callStart({ sttProvider: "openai", ttsProvider: "openai", ttsModel: row.id }),
      ).resolves.toMatchObject({ ok: true });
      expect(startVoiceSession).toHaveBeenLastCalledWith(expect.objectContaining({ ttsModel: row.id }));
    }
  });

  it("offers a realtime model without choosing Realtime mode (#821: Realtime is an opt-in per agent)", async () => {
    getVoiceSession.mockReturnValue(undefined);
    const response = await makeApi().callStart({ sttProvider: "openai", ttsProvider: "openai" });
    expect(response).toMatchObject({ ok: true });
    // The session says a realtime model is available; nothing on it, or in the
    // reply, switches the call to Realtime, so an all-OpenAI call stays on the
    // chained path unless something else opts it in.
    const input = startVoiceSession.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(input.realtimeModel).toBe(realCatalogue.kindDefault("realtime", "openai", "realtime-voice").id);
    for (const key of ["realtimeMode", "realtime_mode"]) {
      expect(input).not.toHaveProperty(key);
      expect(response?.payload).not.toHaveProperty(key);
      expect(response?.payload?.session ?? {}).not.toHaveProperty(key);
    }
  });

  it("listens only with a model that streams: a file-only, superseded-to-file-only or unknown id takes the default", async () => {
    getVoiceSession.mockReturnValue(undefined);
    const api = makeApi();
    const liveDefault = (provider: string) =>
      realCatalogue.kindDefault("transcription", provider, "realtime-transcription").id;

    // An ElevenLabs file-only model, stored on the agent.
    const fileOnly = realCatalogue.kindRows("transcription", "elevenlabs").find((row) => !row.row.realtime);
    expect(fileOnly).toBeDefined();
    getAgentVoiceConfig.mockReturnValue({ sttProvider: "elevenlabs", sttModel: fileOnly?.id });
    await expect(api.callStart()).resolves.toMatchObject({ ok: true });
    expect(startVoiceSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ sttModel: liveDefault("elevenlabs") }),
    );

    // A superseded ElevenLabs id whose successor is file-only.
    const transcription = bundledCatalogue().providers.find((entry) => entry.id === "elevenlabs")?.kinds?.transcription;
    const [dropped] =
      Object.entries(transcription?.superseded ?? {}).find(([, successor]) => successor === fileOnly?.id) ?? [];
    expect(dropped).toBeDefined();
    getAgentVoiceConfig.mockReturnValue({ sttProvider: "elevenlabs", sttModel: dropped });
    await expect(api.callStart()).resolves.toMatchObject({ ok: true });
    expect(startVoiceSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ sttModel: liveDefault("elevenlabs") }),
    );

    // An id the OpenAI rows do not know, from the request.
    getAgentVoiceConfig.mockReturnValue(undefined);
    await expect(
      api.callStart({ sttProvider: "openai", ttsProvider: "openai", sttModel: "not-a-transcription-model" }),
    ).resolves.toMatchObject({ ok: true });
    expect(startVoiceSession).toHaveBeenLastCalledWith(expect.objectContaining({ sttModel: liveDefault("openai") }));

    // A streaming OpenAI model that is not the default is kept.
    const otherLive = realCatalogue
      .kindRows("transcription", "openai")
      .find((row) => row.row.realtime && row.id !== liveDefault("openai"));
    expect(otherLive).toBeDefined();
    await expect(
      api.callStart({ sttProvider: "openai", ttsProvider: "openai", sttModel: otherLive?.id }),
    ).resolves.toMatchObject({ ok: true });
    expect(startVoiceSession).toHaveBeenLastCalledWith(expect.objectContaining({ sttModel: otherLive?.id }));
  });

  it("refuses to start when the catalogue names no model for the call", async () => {
    getVoiceSession.mockReturnValue(undefined);
    // The fixture catalogue has no ElevenLabs rows at all.
    const restore = installFixtureCatalogue();
    try {
      await expect(makeApi().callStart()).resolves.toMatchObject({
        ok: false,
        error: {
          code: "voice_session_start_error",
          message: expect.stringContaining("The model catalogue has no elevenlabs live transcription model"),
        },
      });
    } finally {
      restore();
    }
    expect(startVoiceSession).not.toHaveBeenCalled();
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
