/**
 * Who started a call is read from the connection that started it, never from the request (`voice/call-starter-origin.ts`,
 * T-inside-rule item 23). The review of #270 (A-1125-15) asked for the door's own proof: a `startedByOrigin` a client
 * puts in `voice.session.start`'s params is not what the call records.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HOUSE_SPEECH_VOICES } from "../../canon/voice-speech-models.js";
import { __resetVoicePlanChecksForTests } from "../../voice/voice-plan-check.js";
import { setProcessPlayerOneAuthServiceForTest } from "../player-one-auth-process.js";
import type { PlayerOneAuthService, PlayerOneAuthUser } from "../player-one-auth-service.js";

const {
  getAgentVoiceConfig,
  connectedVoiceProviders,
  resolveVoiceCallConnections,
  resolveVoiceConnection,
  startVoiceSession,
  getVoiceSession,
  resolveRealtimeVoiceSession,
  hasExistingVoiceSessionRow,
  stampVoiceSessionOrigin,
  stampCallOwnerAuthority,
} = vi.hoisted(() => ({
  getAgentVoiceConfig: vi.fn(),
  connectedVoiceProviders: vi.fn(),
  resolveVoiceCallConnections: vi.fn(),
  resolveVoiceConnection: vi.fn(),
  startVoiceSession: vi.fn(),
  getVoiceSession: vi.fn(),
  resolveRealtimeVoiceSession: vi.fn(),
  hasExistingVoiceSessionRow: vi.fn(() => false),
  stampVoiceSessionOrigin: vi.fn(async () => true),
  stampCallOwnerAuthority: vi.fn(async () => true),
}));

vi.mock("../voice-call-owner-authority.js", () => ({
  hasExistingVoiceSessionRow,
  stampVoiceSessionOrigin,
  stampCallOwnerAuthority,
}));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => ({}),
}));
vi.mock("../system-entry.js", () => ({ appendSystemEntry: vi.fn() }));
vi.mock("../../voice/realtime-mode.js", () => ({ resolveRealtimeVoiceSession }));
vi.mock("../../voice/sessions.js", () => ({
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
  getVoiceSession.mockReset().mockReturnValue(undefined);
  resolveRealtimeVoiceSession.mockReset().mockResolvedValue(undefined);
  hasExistingVoiceSessionRow.mockReset().mockReturnValue(false);
  stampVoiceSessionOrigin.mockReset().mockResolvedValue(true);
  stampCallOwnerAuthority.mockReset().mockResolvedValue(true);
  startVoiceSession.mockReset().mockImplementation((input: Record<string, unknown>) => ({
    ...input,
    sessionKey: "agent:main:voice:origin",
    callId: "call-1",
  }));
});

afterEach(() => {
  setProcessPlayerOneAuthServiceForTest(undefined);
});

describe("who started a call, at voice.session.start", () => {
  it("ignores startedByOrigin and startedByOperatorId in the params: a write-only device's call is api", async () => {
    const { result, started } = await startFrom(
      { connect: { scopes: ["operator.write"] } },
      { startedByOrigin: "operator", startedByOperatorId: "user-victim" },
    );

    expect(result.error).toBeUndefined();
    expect(started?.startedByOrigin).toBe("api");
    expect(started?.startedByOperatorId).toBeUndefined();
  });

  it("ignores a startedByOrigin in the params the other way too: the operator's device stays the operator", async () => {
    const { result, started } = await startFrom(
      { connect: { scopes: ["operator.admin"] } },
      { startedByOrigin: "api" },
    );

    expect(result.error).toBeUndefined();
    expect(started?.startedByOrigin).toBe("operator");
  });

  it("records the authenticated co-admin's operatorId from the connection, ignoring spoofed params", async () => {
    const coadmin: PlayerOneAuthUser = {
      id: "user-coadmin",
      username: "coadmin",
      role: "admin",
      createdAt: "2026-12-01T00:00:00.000Z",
      isSeedUser: false,
    };
    setProcessPlayerOneAuthServiceForTest({
      getUser: (id: string) => (id === coadmin.id ? coadmin : null),
      getUserByDeviceId: (deviceId: string) => (deviceId === "dev-coadmin" ? coadmin : null),
      listUsers: () => [coadmin],
    } as unknown as PlayerOneAuthService);

    const { result, started } = await startFrom(
      {
        connect: {
          scopes: ["operator.admin"],
          device: { id: "dev-coadmin" },
        },
      },
      { startedByOrigin: "api", startedByOperatorId: "user-spoof" },
    );

    expect(result.error).toBeUndefined();
    expect(started?.startedByOrigin).toBe("operator");
    expect(started?.startedByOperatorId).toBe("user-coadmin");
  });

  it("reads telephony ownerAuthority metadata for Fast voice on owner and non-owner calls", async () => {
    // Call record shaped as voice/telephony/resolver.ts writes it: startedByOrigin is always "phone",
    // while owner calls carry metadata.ownerAuthority: true.
    getVoiceSession.mockReturnValueOnce({
      agentId: "main",
      sessionKey: "agent:main:main",
      callId: "call-owner",
      transport: "telephony",
      startedByOrigin: "phone",
      metadata: {
        lineId: "line-1",
        direction: "inbound",
        from: "+35699000001",
        to: "+35699000002",
        provider: "vapi",
        ownerAuthority: true,
      },
    });
    const ownerStart = await startFrom({ connect: { scopes: ["operator.write"] } }, { sessionKey: "agent:main:main" });
    expect(ownerStart.result.error).toBeUndefined();
    expect(resolveRealtimeVoiceSession).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:main",
        telephonyTurn: true,
        senderIsOwner: true,
      }),
    );

    getVoiceSession.mockReturnValueOnce({
      agentId: "main",
      sessionKey: "agent:main:telephony:line-1:direct:+15550001111",
      callId: "call-stranger",
      transport: "telephony",
      startedByOrigin: "phone",
      metadata: {
        lineId: "line-1",
        direction: "inbound",
        from: "+15550001111",
        to: "+35699000002",
        provider: "vapi",
      },
    });
    const strangerStart = await startFrom(
      { connect: { scopes: ["operator.write"] } },
      { sessionKey: "agent:main:telephony:line-1:direct:+15550001111" },
    );
    expect(strangerStart.result.error).toBeUndefined();
    expect(resolveRealtimeVoiceSession).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:telephony:line-1:direct:+15550001111",
        telephonyTurn: true,
        senderIsOwner: false,
      }),
    );
  });

  it("records startedOnNewRow at voice.session.start so deferred voice.session.prime still stamps origin after VoiceOrb sessions.patch", async () => {
    // 1. Brand-new :voice: chat with deferPrime: true records startedOnNewRow: true at start time.
    hasExistingVoiceSessionRow.mockReturnValueOnce(false);
    const deferred = await startFrom(
      { connect: { scopes: ["operator.admin"] } },
      { sessionKey: "agent:main:voice:orb-new", deferPrime: true },
    );
    expect(deferred.result.error).toBeUndefined();
    expect(deferred.started?.startedOnNewRow).toBe(true);
    expect(stampVoiceSessionOrigin).not.toHaveBeenCalled();

    // 2. Even if VoiceOrb calls sessions.patch before voice.session.prime (so the row now exists),
    //    voice.session.prime reads startedOnNewRow from the live record and stamps operator origin.
    hasExistingVoiceSessionRow.mockReturnValue(true);
    getVoiceSession.mockReturnValueOnce({
      agentId: "main",
      sessionKey: "agent:main:voice:orb-new",
      callId: "call-orb",
      instanceId: "inst-orb",
      transport: "webrtc",
      startedByOrigin: "operator",
      startedOnNewRow: true,
    });
    let primeResult: { ok: boolean; error?: unknown } = { ok: false };
    await voiceHandlers["voice.session.prime"]({
      params: { sessionKey: "agent:main:voice:orb-new", callId: "call-orb", instanceId: "inst-orb" },
      client: { connect: { scopes: ["operator.admin"] } },
      respond(ok: boolean, _payload?: unknown, error?: unknown) {
        primeResult = { ok, error };
      },
    } as never);
    expect(primeResult.ok).toBe(true);
    expect(stampVoiceSessionOrigin).toHaveBeenCalledWith({
      sessionKey: "agent:main:voice:orb-new",
      origin: "operator",
      isNewRow: true,
      transport: "webrtc",
    });

    // 3. A preexisting :voice: row ignores any client-supplied startedOnNewRow param and does not stamp.
    stampVoiceSessionOrigin.mockClear();
    hasExistingVoiceSessionRow.mockReturnValueOnce(true);
    const existing = await startFrom(
      { connect: { scopes: ["operator.admin"] } },
      { sessionKey: "agent:main:voice:preexisting", startedOnNewRow: true },
    );
    expect(existing.result.error).toBeUndefined();
    expect(existing.started?.startedOnNewRow).toBeUndefined();
    expect(stampVoiceSessionOrigin).not.toHaveBeenCalled();
  });
});
