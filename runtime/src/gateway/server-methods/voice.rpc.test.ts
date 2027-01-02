/**
 * The `voice.*` handler contract, moved here with the handlers.
 *
 * This was `platform-tests/unit/voice-rpc.test.ts`, driving the plugin's registrar. The
 * handlers are core now, so the doubles name the modules `server-methods/voice.ts`
 * actually imports rather than the seam it used to reach them through -- a
 * double aimed at `player-one/plugin-sdk/player-one-voice` would resolve nothing the code
 * under test binds, which is how four cases in the setup-tool suite came to
 * fail as `no_credential` earlier in this chunk.
 *
 * The two cases about the invisible prime RUNNER stayed in the tests lane: the
 * runner needs `api.runtime.subagent` and is still registered by the plugin.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel, installFixtureCatalogue, realCatalogue } from "../../../test/helpers/models.js";
import { speaksOnLiveCalls } from "../../canon/voice-speech-models.js";
import { bundledCatalogue } from "../../catalog/catalogue-holder.js";
import { DEFAULT_TURN_END_SILENCE_MS } from "../../voice/turn-end.js";

const {
  armVoiceSessionPreparationLease,
  endVoiceSession,
  getAgentVoiceConfig,
  getVoiceBotPublicUrl,
  getVoiceBotUrl,
  getVoiceSession,
  hasVoiceBotUrl,
  connectedVoiceProviders,
  recordVoiceCallEnded,
  recordVoiceCallStartFailed,
  primeVoiceCall,
  resolveRealtimeVoiceSession,
  resolveVoiceCallConnections,
  startVoiceSession,
} = vi.hoisted(() => ({
  resolveRealtimeVoiceSession: vi.fn(),
  armVoiceSessionPreparationLease: vi.fn(),
  endVoiceSession: vi.fn(),
  getAgentVoiceConfig: vi.fn(),
  getVoiceBotPublicUrl: vi.fn(),
  getVoiceBotUrl: vi.fn(),
  getVoiceSession: vi.fn(),
  hasVoiceBotUrl: vi.fn(),
  connectedVoiceProviders: vi.fn(),
  recordVoiceCallEnded: vi.fn(),
  recordVoiceCallStartFailed: vi.fn(),
  primeVoiceCall: vi.fn(),
  resolveVoiceCallConnections: vi.fn(),
  startVoiceSession: vi.fn(),
}));

vi.mock("../system-entry.js", () => ({ appendSystemEntry: vi.fn() }));
vi.mock("../../voice/realtime-mode.js", () => ({ resolveRealtimeVoiceSession }));
vi.mock("../../voice/sessions.js", () => ({
  buildVoiceSessionKey: (agentId: string, callId: string) => `agent:${agentId}:voice:${callId}`,
  armVoiceSessionPreparationLease,
  // The real projection, so the test pins what the browser actually gets.
  browserVoiceSession: (record: Record<string, unknown>) => {
    const {
      realtimeInstructions: _hidden,
      realtimeTools: _tools,
      realtimeContext: _context,
      startedOnNewRow: _startedOnNewRow,
      ...rest
    } = record;
    return rest;
  },
  endVoiceSession,
  getVoiceSession,
  primeVoiceCall,
  recordVoiceCallEnded,
  recordVoiceCallStartFailed,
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
  getVoiceBotUrl,
  getVoiceBotPublicUrl,
  hasVoiceBotUrl,
}));
vi.mock("../../voice/conversation-modes.js", () => ({
  getSpeakBackMode: vi.fn(),
  setSpeakBackMode: vi.fn(),
  SPEAK_BACK_MODE: "speak-back",
}));
vi.mock("../../voice/tunnel-runtime.js", () => ({
  getVoiceTunnelClient: () => ({
    getGatewayId: () => "gateway-test",
    signStart: (start: { agentId: string; sessionKey: string; expires: number }) =>
      `signed:${start.agentId}:${start.sessionKey}:${start.expires}`,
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

async function invoke(method: string, params: Record<string, unknown>, client?: unknown): Promise<Responded> {
  let response: Responded;
  await voiceHandlers[method]({
    params,
    ...(client ? { client } : {}),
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
    endVoiceSession.mockReset();
    recordVoiceCallStartFailed.mockReset().mockResolvedValue(undefined);
    hasVoiceBotUrl.mockReset().mockReturnValue(true);
    connectedVoiceProviders.mockReset().mockReturnValue([]);
    recordVoiceCallEnded.mockReset();
    primeVoiceCall.mockReset().mockResolvedValue({ runId: "voice-prime-run" });
    armVoiceSessionPreparationLease.mockReset();
    resolveVoiceCallConnections.mockReset().mockResolvedValue({});
    startVoiceSession.mockReset().mockReturnValue(session);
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
    connectedVoiceProviders.mockReturnValue(["openai"]);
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
    // Both directions are OpenAI and run on the OpenAI connection, whatever the request named.
    expect(resolveVoiceCallConnections).toHaveBeenCalledWith(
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

  it("gives the call the installation's pause before the caller's turn ends, whatever the browser sent", async () => {
    getVoiceSession.mockReturnValueOnce(undefined);

    await makeApi().callStart({ turnEndSilenceMs: 50 });

    // This installation sets none, so the call takes the default (turn-end.ts reads the setting).
    expect(startVoiceSession).toHaveBeenCalledWith(
      expect.objectContaining({ turnEndSilenceMs: DEFAULT_TURN_END_SILENCE_MS }),
    );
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
    resolveVoiceCallConnections.mockResolvedValueOnce({
      stt: { provider: "elevenlabs", profileId: "elevenlabs:default", apiKey: "stt-provider-secret" }, // secret-scan-ok
      tts: { provider: "elevenlabs", profileId: "elevenlabs:default", apiKey: "tts-provider-secret" }, // secret-scan-ok
    });
    const api = makeApi();

    const response = await api.callStart();
    expect(response).toMatchObject({ ok: true });
    const serialized = JSON.stringify(response);
    expect(serialized).not.toContain("stt-provider-secret");
    expect(serialized).not.toContain("tts-provider-secret");
    expect(response?.payload).not.toHaveProperty("runtime");
  });

  it("records the account each direction's connection chose as the call's credential ids, for the voice-bot", async () => {
    // The voice-bot reads sttCredentialId and ttsCredentialId and asks for the keys over
    // the tunnel; they are the connection's account ids now, never a voice key store's.
    getVoiceSession.mockReturnValueOnce(undefined);
    resolveVoiceCallConnections.mockResolvedValueOnce({
      stt: { provider: "elevenlabs", profileId: "elevenlabs:work", apiKey: "stt-key" }, // secret-scan-ok
      tts: { provider: "elevenlabs", profileId: "elevenlabs:work", apiKey: "tts-key" }, // secret-scan-ok
    });
    await makeApi().callStart();
    expect(startVoiceSession).toHaveBeenCalledWith(
      expect.objectContaining({ sttCredentialId: "elevenlabs:work", ttsCredentialId: "elevenlabs:work" }),
    );
  });

  it("answers voice.connections with each voice provider's connection and whether it takes live calls, never a key", async () => {
    const { voiceConnectionStatuses } = await import("../../voice/connection.js");
    const ownEndpoint = "ElevenLabs's connection names an endpoint of its own.";
    vi.mocked(voiceConnectionStatuses).mockReturnValueOnce([
      { provider: "elevenlabs", connected: true, liveCalls: false, liveCallsMessage: ownEndpoint },
      { provider: "openai", connected: false, reason: "needs-api-key", message: "OpenAI is connected by a sign-in." },
    ]);
    await expect(invoke("voice.connections", {})).resolves.toEqual({
      ok: true,
      payload: {
        providers: [
          { provider: "elevenlabs", connected: true, liveCalls: false, liveCallsMessage: ownEndpoint },
          {
            provider: "openai",
            connected: false,
            reason: "needs-api-key",
            message: "OpenAI is connected by a sign-in.",
          },
        ],
      },
      error: undefined,
    });
  });

  // #903: the runtime starts the call on the voice-bot (voice.bot.start), so
  // the token and the tunnel id stay on the server.
  it("no longer hands the browser the voice token or the tunnel id when it prepares a call", async () => {
    getVoiceSession.mockReturnValueOnce(undefined);
    const response = await makeApi().callStart();
    expect(response).toMatchObject({ ok: true, payload: { voiceBotUrl: "https://voice.example" } });
    for (const key of ["voiceToken", "voiceExpires", "gatewayId"]) {
      expect(response?.payload).not.toHaveProperty(key);
    }
  });

  it("defers a new-chat prime until the UI has applied its session model", async () => {
    getVoiceSession.mockReturnValue(undefined);
    const api = makeApi();

    await expect(api.callStart({ deferPrime: true })).resolves.toMatchObject({ ok: true });
    expect(primeVoiceCall).not.toHaveBeenCalled();
    getVoiceSession.mockReturnValue(session);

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

  it("keeps a reconnect on the account its call started on, unless the call moved provider", async () => {
    getVoiceSession.mockReturnValue({
      ...session,
      sttCredentialId: "elevenlabs:work",
      ttsCredentialId: "elevenlabs:work",
    });

    await expect(makeApi().callStart()).resolves.toMatchObject({ ok: true });
    expect(resolveVoiceCallConnections).toHaveBeenLastCalledWith(
      expect.objectContaining({ sttCredentialId: "elevenlabs:work", ttsCredentialId: "elevenlabs:work" }),
    );

    // An ElevenLabs account names nothing on OpenAI: the seam chooses there.
    await makeApi().callStart({ sttProvider: "openai", ttsProvider: "openai" });
    expect(resolveVoiceCallConnections).toHaveBeenLastCalledWith(
      expect.objectContaining({ sttProvider: "openai", sttCredentialId: undefined, ttsCredentialId: undefined }),
    );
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

    // A deprecated OpenAI id stored on the agent, or a dated snapshot of it,
    // listens with the streaming row the catalogue moved it to (#819).
    const openaiTranscription = bundledCatalogue().providers.find((entry) => entry.id === "openai")?.kinds
      ?.transcription;
    const streamingSuccessors = Object.entries(openaiTranscription?.superseded ?? {}).filter(
      ([, successor]) => openaiTranscription?.models.find((row) => row.id === successor)?.realtime,
    );
    expect(streamingSuccessors.length).toBeGreaterThan(0);
    for (const [deprecated, successor] of streamingSuccessors) {
      for (const stored of [deprecated, `${deprecated}-2025-03-20`]) {
        getAgentVoiceConfig.mockReturnValue({ sttProvider: "openai", ttsProvider: "openai", sttModel: stored });
        await expect(api.callStart({ sttProvider: "openai", ttsProvider: "openai" })).resolves.toMatchObject({
          ok: true,
        });
        expect(startVoiceSession, stored).toHaveBeenLastCalledWith(
          expect.objectContaining({ sttProvider: "openai", sttModel: successor }),
        );
      }
    }
  });

  it("refuses to start when the catalogue names no model for the call", async () => {
    getVoiceSession.mockReturnValue(undefined);
    // The fixture catalogue has no ElevenLabs rows at all.
    const restore = installFixtureCatalogue();
    try {
      await expect(makeApi().callStart()).resolves.toMatchObject({
        ok: false,
        error: {
          code: "voice_session_start_refused",
          message:
            "Arc has no ElevenLabs model that can listen on a live call. Ask the agent to choose another voice provider.",
        },
      });
    } finally {
      restore();
    }
    expect(startVoiceSession).not.toHaveBeenCalled();
  });

  it("rejects a provider whose connection cannot serve before registering a call, naming the Accounts page", async () => {
    getVoiceSession.mockReturnValue(undefined);
    const { VoiceConnectionError } = await import("../../voice/connection.js");
    resolveVoiceCallConnections.mockRejectedValue(new VoiceConnectionError("elevenlabs", "not-connected"));
    const api = makeApi();

    await expect(api.callStart()).resolves.toMatchObject({
      ok: false,
      error: {
        code: "voice_session_start_refused",
        message: expect.stringContaining("Connect ElevenLabs on the Accounts page"),
      },
    });
    expect(startVoiceSession).not.toHaveBeenCalled();
    expect(primeVoiceCall).not.toHaveBeenCalled();
  });

  it("gives an unexpected error of a start another code than a refusal", async () => {
    getVoiceSession.mockReturnValue(undefined);
    resolveVoiceCallConnections.mockRejectedValue(new Error("database is locked"));
    await expect(makeApi().callStart()).resolves.toMatchObject({
      ok: false,
      error: { code: "voice_session_start_error" },
    });
    expect(startVoiceSession).not.toHaveBeenCalled();
  });

  describe("a chat whose account pool holds no voice account", () => {
    // With nothing connected for the call's turn the lists still name their first row (OpenAI), whose key read refuses.
    const listCall = () => makeApi().callStart({ sttProvider: undefined, ttsProvider: undefined });
    const notInPool = (poolName?: string) =>
      ["elevenlabs", "openai"].map((provider) => ({
        provider,
        connected: false as const,
        reason: "not-in-pool" as const,
        message: poolName
          ? `${provider} (API key) isn't in this chat's account pool, ${poolName}.`
          : "This isn't in this chat's account pool.",
        ...(poolName ? { poolName } : {}),
      }));
    const POOL_G1 =
      "This chat's pool G1 has no voice account, so the call did not start. Switch the chat's pool, or add a voice account to G1.";

    it("names only the chat's pool when the call's provider is outside it, never the seam's account", async () => {
      getVoiceSession.mockReturnValue(undefined);
      const { VoiceConnectionError } = await import("../../voice/connection.js");
      resolveVoiceCallConnections.mockRejectedValue(
        new VoiceConnectionError(
          "openai",
          "not-in-pool",
          "OpenAI (API key) isn't in this chat's account pool, G1.",
          "openai:default",
          "G1",
        ),
      );
      const answer = await listCall();
      expect(answer).toMatchObject({ ok: false, error: { code: "voice_session_start_refused", message: POOL_G1 } });
      expect(JSON.stringify(answer)).not.toMatch(/\(API key\)|openai:default/);
      expect(startVoiceSession).not.toHaveBeenCalled();
    });

    it("says the pool when the list's first row has no account but the others sit outside the chat's pool", async () => {
      getVoiceSession.mockReturnValue(undefined);
      const { VoiceConnectionError, voiceConnectionStatuses } = await import("../../voice/connection.js");
      vi.mocked(voiceConnectionStatuses).mockReturnValueOnce(notInPool("G1"));
      resolveVoiceCallConnections.mockRejectedValue(new VoiceConnectionError("openai", "not-connected"));
      await expect(listCall()).resolves.toMatchObject({ ok: false, error: { message: POOL_G1 } });
    });

    it("gives an outsider the reason only: no pool name, no account", async () => {
      getVoiceSession.mockReturnValue(undefined);
      const { VoiceConnectionError } = await import("../../voice/connection.js");
      resolveVoiceCallConnections.mockRejectedValue(
        new VoiceConnectionError("openai", "not-in-pool", "This isn't in this chat's account pool."),
      );
      const answer = await listCall();
      expect(answer).toMatchObject({
        ok: false,
        error: { message: "This chat's account pool has no voice account, so the call did not start." },
      });
      expect(JSON.stringify(answer)).not.toMatch(/G1|\(API key\)|openai:/);
    });

    it("keeps the seam's sentence when the pool is not why", async () => {
      getVoiceSession.mockReturnValue(undefined);
      const { VoiceConnectionError } = await import("../../voice/connection.js");
      resolveVoiceCallConnections.mockRejectedValue(new VoiceConnectionError("openai", "not-connected"));
      await expect(listCall()).resolves.toMatchObject({
        ok: false,
        error: { message: expect.stringContaining("Connect OpenAI on the Accounts page") },
      });
    });

    it("gives the real resting reason when a provider in the pool is resting beside another outside the pool", async () => {
      getVoiceSession.mockReturnValue(undefined);
      const { VoiceConnectionError, voiceConnectionStatuses } = await import("../../voice/connection.js");
      const restingMsg =
        "OpenAI has no account that can serve right now. Check its accounts on the Accounts page (Admin → Accounts & Pools).";
      const mixedStatuses = [
        {
          provider: "elevenlabs",
          connected: false as const,
          reason: "not-in-pool" as const,
          message: "ElevenLabs (API key) isn't in this chat's account pool, G1.",
          poolName: "G1",
        },
        {
          provider: "openai",
          connected: false as const,
          reason: "unavailable" as const,
          message: restingMsg,
        },
      ];

      // Even if the list's first row was outside the pool, report the resting provider in the pool — never "has no voice account" or another pool's account.
      vi.mocked(voiceConnectionStatuses).mockReturnValueOnce(mixedStatuses);
      resolveVoiceCallConnections.mockRejectedValueOnce(
        new VoiceConnectionError(
          "elevenlabs",
          "not-in-pool",
          "ElevenLabs (API key) isn't in this chat's account pool, G1.",
          "elevenlabs:default",
          "G1",
        ),
      );
      const fromOutOfPoolRow = await listCall();
      expect(fromOutOfPoolRow).toMatchObject({ ok: false, error: { message: restingMsg } });
      expect(JSON.stringify(fromOutOfPoolRow)).not.toMatch(/has no voice account|\(API key\)|elevenlabs:default/);

      // When the list's first row is the resting provider itself, keep its real message directly.
      resolveVoiceCallConnections.mockRejectedValueOnce(new VoiceConnectionError("openai", "unavailable", restingMsg));
      const fromRestingRow = await listCall();
      expect(fromRestingRow).toMatchObject({ ok: false, error: { message: restingMsg } });
      expect(JSON.stringify(fromRestingRow)).not.toMatch(/has no voice account|\(API key\)/);

      // When the list's first row is not-connected while another provider in the pool is resting, give the resting reason.
      const elevenLabsResting =
        "ElevenLabs has no account that can serve right now. Check its accounts on the Accounts page (Admin → Accounts & Pools).";
      vi.mocked(voiceConnectionStatuses).mockReturnValueOnce([
        {
          provider: "openai",
          connected: false as const,
          reason: "not-connected" as const,
          message: "OpenAI is not connected.",
        },
        {
          provider: "elevenlabs",
          connected: false as const,
          reason: "unavailable" as const,
          message: elevenLabsResting,
        },
      ]);
      resolveVoiceCallConnections.mockRejectedValueOnce(new VoiceConnectionError("openai", "not-connected"));
      const fromNotConnectedRow = await listCall();
      expect(fromNotConnectedRow).toMatchObject({ ok: false, error: { message: elevenLabsResting } });
      expect(JSON.stringify(fromNotConnectedRow)).not.toMatch(/OpenAI is not connected|has no voice account/);
    });

    it("names the missing provider when the agent's own voice is outside the pool while another provider in the pool can serve", async () => {
      getVoiceSession.mockReturnValue(undefined);
      connectedVoiceProviders.mockReturnValue(["openai"]);
      getAgentVoiceConfig.mockReturnValue({ ttsProvider: "elevenlabs", ttsVoiceId: "voice-1" });
      const { VoiceConnectionError } = await import("../../voice/connection.js");

      // Owner turn: names ElevenLabs and pool G1, never an account or "pool G1 has no voice account".
      resolveVoiceCallConnections.mockRejectedValueOnce(
        new VoiceConnectionError(
          "elevenlabs",
          "not-in-pool",
          "ElevenLabs (API key) isn't in this chat's account pool, G1.",
          "elevenlabs:default",
          "G1",
        ),
      );
      const ownerAnswer = await listCall();
      expect(ownerAnswer).toMatchObject({
        ok: false,
        error: {
          message:
            "This agent's own voice is on ElevenLabs, and this chat's pool G1 has no account for it, so the call did not start. Switch the chat's pool, or change the agent's voice.",
        },
      });
      expect(JSON.stringify(ownerAnswer)).not.toMatch(/has no voice account|\(API key\)|elevenlabs:default/);

      // Outsider turn (no poolName): reason only, no pool or account name.
      resolveVoiceCallConnections.mockRejectedValueOnce(
        new VoiceConnectionError("elevenlabs", "not-in-pool", "This isn't in this chat's account pool."),
      );
      const outsiderAnswer = await listCall();
      expect(outsiderAnswer).toMatchObject({
        ok: false,
        error: {
          message: "This agent's own voice can't speak in this chat's account pool, so the call did not start.",
        },
      });
      expect(JSON.stringify(outsiderAnswer)).not.toMatch(/G1|\(API key\)|elevenlabs:/);
    });

    it("reports a use switched off in the pool without calling it a missing account", async () => {
      getVoiceSession.mockReturnValue(undefined);
      const { VoiceConnectionError } = await import("../../voice/connection.js");
      resolveVoiceCallConnections.mockRejectedValueOnce(
        new VoiceConnectionError(
          "openai",
          "not-in-pool",
          "OpenAI isn't used for this in this chat's account pool, G1.",
          "openai:default",
          "G1",
          true,
        ),
      );
      const owner = {
        connId: "conn-owner",
        connect: { scopes: ["operator.admin"], client: { id: "webchat-ui", mode: "webchat" } },
      };
      const answer = await invoke(
        "voice.session.start",
        { agentId: session.agentId, callId: session.callId, sessionKey: session.sessionKey },
        owner,
      );
      expect(answer).toMatchObject({
        ok: false,
        error: { message: "OpenAI isn't used for this in this chat's account pool, G1." },
      });
      expect(JSON.stringify(answer)).not.toMatch(/has no voice account|\(API key\)|openai:default/);

      // An outsider's call: the reason only.
      resolveVoiceCallConnections.mockRejectedValueOnce(
        new VoiceConnectionError(
          "openai",
          "not-in-pool",
          "This isn't in this chat's account pool.",
          undefined,
          undefined,
          true,
        ),
      );
      await expect(listCall()).resolves.toMatchObject({
        ok: false,
        error: { message: "This isn't in this chat's account pool." },
      });
    });
  });
});

// #903: the browser may not fetch the voice-bot's own host (the UI's
// connect-src allows only its own origin over https), so the runtime starts
// and ends the voice-bot's side of a call, at the tunnel's address.
describe("voice.bot.* reaches the voice-bot for the browser", () => {
  const fetchMock = vi.fn();

  function answer(status: number, body: unknown) {
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }

  beforeEach(() => {
    getVoiceBotUrl.mockReset().mockReturnValue("ws://voice.test:7860/tunnel");
    getVoiceBotPublicUrl.mockReset().mockReturnValue("https://voice.example/voice-bot");
    getVoiceSession.mockReset().mockReturnValue(session);
    endVoiceSession.mockReset();
    recordVoiceCallEnded.mockReset();
    recordVoiceCallStartFailed.mockReset().mockResolvedValue(undefined);
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("starts the prepared call on the voice-bot with the runtime's own token, and hands the browser only the socket path", async () => {
    fetchMock.mockResolvedValue(
      answer(200, {
        sessionId: "vb-session-1",
        sessionKey: session.sessionKey,
        callId: session.callId,
        instanceId: session.instanceId,
        wsUrl: "/ws/vb-session-1",
        session: { agentId: "main" },
      }),
    );
    getVoiceSession.mockReturnValue({ ...session, realtimeInstructions: "The operator's private notes." });

    const response = await invoke("voice.bot.start", {
      sessionKey: session.sessionKey,
      callId: session.callId,
      instanceId: session.instanceId,
      resumed: true,
    });

    expect(response).toEqual({
      ok: true,
      payload: {
        sessionId: "vb-session-1",
        sessionKey: session.sessionKey,
        callId: session.callId,
        instanceId: session.instanceId,
        wsUrl: "/ws/vb-session-1",
        session: { agentId: "main" },
      },
      error: undefined,
    });
    // The tunnel's host, over HTTP: never the public host the browser was refused.
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://voice.test:7860/start");
    expect(init.method).toBe("POST");
    const sent = JSON.parse(init.body as string) as { preparedSession: boolean; body: Record<string, unknown> };
    expect(sent.preparedSession).toBe(true);
    expect(sent.body).toMatchObject({
      sessionKey: session.sessionKey,
      callId: session.callId,
      instanceId: session.instanceId,
      gatewayId: "gateway-test",
      resumed: true,
    });
    // The gateway's own token, signed by its tunnel over the gateway, agent,
    // chat and an expiry five minutes ahead at most: the only start the
    // voice-bot accepts.
    const expires = sent.body.voiceExpires as number;
    const now = Math.floor(Date.now() / 1000);
    expect(expires).toBeGreaterThan(now);
    expect(expires - now).toBeLessThanOrEqual(300);
    expect(sent.body.voiceTokenV2).toBe(`signed:${session.agentId}:${session.sessionKey}:${expires}`);
    // What the browser may not see stays here: the Realtime instructions, and the token.
    expect(sent.body).not.toHaveProperty("realtimeInstructions");
    expect(JSON.stringify(response)).not.toContain(String(sent.body.voiceTokenV2));
  });

  it("sends no shared-secret token, even where VOICE_AUTH_SECRET is still set", async () => {
    // Deployments still set it for voice-bots that predate the signed start;
    // the runtime no longer reads it, and the voice-bot no longer accepts it.
    vi.stubEnv("VOICE_AUTH_SECRET", "left-over-shared-secret"); // secret-scan-ok: test fixture
    fetchMock.mockResolvedValue(answer(200, { sessionId: "vb-session-1", wsUrl: "/ws/vb-session-1" }));
    getVoiceSession.mockReturnValue(session);

    await invoke("voice.bot.start", { sessionKey: session.sessionKey, instanceId: session.instanceId });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const sent = JSON.parse(init.body as string) as { body: Record<string, unknown> };
    expect(sent.body).not.toHaveProperty("voiceToken");
    expect(init.body as string).not.toContain("left-over-shared-secret");
    const expires = sent.body.voiceExpires as number;
    expect(sent.body.voiceTokenV2).toBe(`signed:${session.agentId}:${session.sessionKey}:${expires}`);
  });

  it("answers with the voice-bot's own reason when it refuses the call", async () => {
    fetchMock.mockResolvedValue(answer(422, { detail: "The ElevenLabs voice is not available. Pick another voice." }));
    const response = await invoke("voice.bot.start", {
      sessionKey: session.sessionKey,
      instanceId: session.instanceId,
    });
    expect(response).toMatchObject({
      ok: false,
      error: { code: "voice_bot_start_error", message: "The ElevenLabs voice is not available. Pick another voice." },
    });
  });

  it("says the voice-bot cannot be reached, rather than failing silently", async () => {
    fetchMock.mockRejectedValue(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }));
    const response = await invoke("voice.bot.start", {
      sessionKey: session.sessionKey,
      instanceId: session.instanceId,
    });
    expect(response).toMatchObject({
      ok: false,
      error: {
        code: "voice_bot_start_error",
        message:
          "Arc's voice service didn't answer. Try again in a moment. If it goes on, whoever runs this Arc needs to restart the voice service.",
      },
    });
  });

  it("starts nothing for a call this runtime does not hold", async () => {
    getVoiceSession.mockReturnValue(undefined);
    const response = await invoke("voice.bot.start", { sessionKey: session.sessionKey, instanceId: "attempt-stale" });
    expect(response).toMatchObject({ ok: false, error: { code: "voice_session_not_found" } });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("starts an operator call on the voice-bot only from an owner connection", async () => {
    getVoiceSession.mockReturnValue({ ...session, startedByOrigin: "operator" });
    fetchMock.mockResolvedValue(
      answer(200, {
        sessionId: "vb-session-owner",
        sessionKey: session.sessionKey,
        callId: session.callId,
        instanceId: session.instanceId,
        wsUrl: "/ws/vb-session-owner",
      }),
    );

    const nonOwner = await invoke(
      "voice.bot.start",
      { sessionKey: session.sessionKey, instanceId: session.instanceId },
      { connect: { scopes: ["operator.write"], client: { id: "player-one-control-ui", mode: "ui" } } },
    );
    expect(nonOwner).toMatchObject({ ok: false, error: { code: "owner_only" } });
    expect(fetchMock).not.toHaveBeenCalled();

    const owner = await invoke(
      "voice.bot.start",
      { sessionKey: session.sessionKey, instanceId: session.instanceId },
      { connect: { scopes: ["operator.admin"], client: { id: "player-one-control-ui", mode: "ui" } } },
    );
    expect(owner?.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("refuses to start a telephony session on the voice-bot", async () => {
    getVoiceSession.mockReturnValue({ ...session, transport: "telephony", startedByOrigin: "phone" });
    const response = await invoke(
      "voice.bot.start",
      { sessionKey: session.sessionKey, instanceId: session.instanceId },
      { connect: { scopes: ["operator.admin"], client: { id: "player-one-control-ui", mode: "ui" } } },
    );
    expect(response).toMatchObject({ ok: false, error: { code: "voice_bot_start_forbidden" } });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("ends only the voice-bot's attempt on a reconnect, and the whole call otherwise", async () => {
    fetchMock.mockImplementation(async () => answer(200, { ok: true }));
    await invoke("voice.bot.end", {
      sessionId: "vb-session-1",
      sessionKey: session.sessionKey,
      instanceId: session.instanceId,
      endGatewaySession: false,
    });
    await invoke("voice.bot.end", { sessionId: "vb-session-2", sessionKey: session.sessionKey });

    const bodies = fetchMock.mock.calls.map(([url, init]) => [url, JSON.parse((init as RequestInit).body as string)]);
    expect(bodies).toEqual([
      [
        "http://voice.test:7860/end",
        {
          sessionId: "vb-session-1",
          sessionKey: session.sessionKey,
          instanceId: session.instanceId,
          endGatewaySession: false,
        },
      ],
      [
        "http://voice.test:7860/end",
        { sessionId: "vb-session-2", sessionKey: session.sessionKey, endGatewaySession: true },
      ],
    ]);
  });

  it("reads the voice-bot's view of a call, and reports one it does not hold as not found", async () => {
    // A call id this runtime holds no record of: asked for by call id alone.
    getVoiceSession.mockReturnValue(undefined);
    fetchMock.mockResolvedValueOnce(answer(200, { sessionId: "vb-session-1", status: "connected" }));
    await expect(invoke("voice.bot.call", { callId: "call 1" })).resolves.toMatchObject({
      ok: true,
      payload: { status: "connected" },
    });
    expect(fetchMock.mock.calls[0]?.[0]).toBe("http://voice.test:7860/calls/call%201");

    fetchMock.mockResolvedValueOnce(answer(404, { detail: "Voice session not found" }));
    await expect(invoke("voice.bot.call", { callId: "gone" })).resolves.toMatchObject({
      ok: false,
      error: { code: "voice_session_not_found" },
    });

    // A call this runtime holds is asked for with its instance id, the
    // capability the voice-bot wants before it shows the call's transcript.
    getVoiceSession.mockReturnValue(session);
    fetchMock.mockResolvedValueOnce(answer(200, { sessionId: "vb-session-1", status: "connected" }));
    await invoke("voice.bot.call", { callId: session.callId });
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe(
      `http://voice.test:7860/calls/${encodeURIComponent(session.callId)}?instanceId=${encodeURIComponent(session.instanceId)}`,
    );
  });

  it("records a failed start in the call's chat before the call-ended marker", async () => {
    endVoiceSession.mockReturnValue(session);
    const response = await invoke("voice.session.end", {
      sessionKey: session.sessionKey,
      callId: session.callId,
      instanceId: session.instanceId,
      startFailure: "  The runtime cannot reach the voice bot (ECONNREFUSED).  ",
    });

    expect(response).toMatchObject({ ok: true });
    expect(recordVoiceCallStartFailed).toHaveBeenCalledWith(
      session,
      "The runtime cannot reach the voice bot (ECONNREFUSED).",
    );
    expect(recordVoiceCallEnded).toHaveBeenCalledWith(session);
    expect(recordVoiceCallStartFailed.mock.invocationCallOrder[0]).toBeLessThan(
      recordVoiceCallEnded.mock.invocationCallOrder[0],
    );
  });

  it("records nothing more for an ordinary hang-up", async () => {
    endVoiceSession.mockReturnValue(session);
    await invoke("voice.session.end", { sessionKey: session.sessionKey, instanceId: session.instanceId });
    expect(recordVoiceCallStartFailed).not.toHaveBeenCalled();
    expect(recordVoiceCallEnded).toHaveBeenCalledWith(session);
  });

  it("redacts tunnel-only fields from voice.session.end responses", async () => {
    endVoiceSession.mockReturnValue({
      ...session,
      realtimeInstructions: "System instructions with operator notes.",
      realtimeTools: [{ name: "internal_tool" }],
      realtimeContext: { recentMessages: [{ role: "user", text: "private turn" }] },
      startedOnNewRow: true,
    });
    const response = await invoke("voice.session.end", {
      sessionKey: session.sessionKey,
      instanceId: session.instanceId,
    });
    expect(response?.ok).toBe(true);
    expect(response?.payload?.session).not.toHaveProperty("realtimeInstructions");
    expect(response?.payload?.session).not.toHaveProperty("realtimeTools");
    expect(response?.payload?.session).not.toHaveProperty("realtimeContext");
    expect(response?.payload?.session).not.toHaveProperty("startedOnNewRow");
  });

  it("requires an owner connection for voice.session.start, voice.session.prime, and voice.session.end", async () => {
    const writeOnlyDevice = {
      connect: {
        role: "operator",
        scopes: ["operator.read", "operator.write"],
        device: { id: "dev-write-only" },
        client: { id: "player-one-control-ui", mode: "ui" },
      },
    };
    const nonOwnerApp = {
      connect: {
        role: "operator",
        scopes: ["operator.read", "operator.write"],
        client: { id: "player-one-app", mode: "app" },
      },
      internal: {
        app: { source: "arc", name: "arc-live", title: "Live arc", mintedByOwner: false },
      },
    };
    const ownerApp = {
      connect: {
        role: "operator",
        scopes: ["operator.read", "operator.write"],
        client: { id: "player-one-app", mode: "app" },
      },
      internal: {
        app: { source: "arc", name: "arc-live", title: "Live arc", mintedByOwner: true },
      },
    };

    for (const caller of [writeOnlyDevice, nonOwnerApp]) {
      for (const method of ["voice.session.start", "voice.session.prime", "voice.session.end"] as const) {
        const res = await invoke(
          method,
          { sessionKey: session.sessionKey, callId: session.callId, instanceId: session.instanceId },
          caller,
        );
        expect(res?.ok, method).toBe(false);
        expect(res?.error, method).toMatchObject({ code: "owner_only" });
      }
    }
    expect(startVoiceSession).not.toHaveBeenCalled();
    expect(primeVoiceCall).not.toHaveBeenCalled();
    expect(endVoiceSession).not.toHaveBeenCalled();

    // Owner-minted installation app is allowed.
    getVoiceSession.mockReturnValue(session);
    endVoiceSession.mockReturnValue(session);
    expect(
      (
        await invoke(
          "voice.session.end",
          { sessionKey: session.sessionKey, callId: session.callId, instanceId: session.instanceId },
          ownerApp,
        )
      )?.ok,
    ).toBe(true);
  });
});
