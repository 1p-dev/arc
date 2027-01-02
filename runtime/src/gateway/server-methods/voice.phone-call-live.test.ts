/**
 * `voice.session.start` from a browser while a phone call is live in the chat. It is refused, and the phone call keeps
 * its record, its confirmed PIN included.
 *
 * Against the real registry (`voice/sessions.ts`), with only the collaborators around it doubled. Every case has its own
 * chat: the registry is process-global.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HOUSE_SPEECH_VOICES } from "../../canon/voice-speech-models.js";

const { resolveVoiceCallConnections, resolveRealtimeVoiceSession } = vi.hoisted(() => ({
  resolveVoiceCallConnections: vi.fn(),
  resolveRealtimeVoiceSession: vi.fn(),
}));

vi.mock("../../agents/routing/voice-session.js", () => ({
  beginVoiceRoutingSession: vi.fn(),
  endVoiceRoutingSession: vi.fn(),
}));
vi.mock("../../sessions/surface-presence.js", () => ({ attachSurface: vi.fn(), detachSurface: vi.fn() }));
vi.mock("../system-entry.js", () => ({
  appendSystemEntry: vi.fn(async () => ({ ok: true, messageId: "m1" })),
  appendSystemEntryInSessionLane: vi.fn(async () => ({ ok: true, messageId: "m1" })),
}));
vi.mock("../voice-call-owner-authority.js", () => ({
  hasExistingVoiceSessionRow: vi.fn(() => true),
  stampVoiceSessionOrigin: vi.fn(async () => true),
  stampCallOwnerAuthority: vi.fn(async () => true),
}));
vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => ({}),
}));
vi.mock("../../voice/realtime-mode.js", () => ({ resolveRealtimeVoiceSession }));
vi.mock("../../voice/connection.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../voice/connection.js")>()),
  connectedVoiceProviders: vi.fn(() => ["elevenlabs"]),
  resolveVoiceCallConnections,
  voiceConnectionStatuses: vi.fn(() => []),
}));
vi.mock("../../voice/config.js", () => ({
  // A house voice: no plan check reaches ElevenLabs.
  getAgentVoiceConfig: () => ({ ttsProvider: "elevenlabs", ttsVoiceId: HOUSE_SPEECH_VOICES.elevenlabs }),
  setAgentVoiceConfig: vi.fn(),
  getVoiceBotUrl: () => "ws://voice.test/tunnel",
  getVoiceBotPublicUrl: () => "https://voice.example",
  hasVoiceBotUrl: () => true,
}));
vi.mock("../../voice/tunnel-runtime.js", () => ({
  getVoiceTunnelClient: () => ({
    getGatewayId: () => "gateway-test",
    supportsCapability: () => false,
    isConnected: () => true,
    status: () => ({ configured: true, connected: true }),
  }),
}));

const { voiceHandlers } = await import("./voice.js");
const {
  buildVoiceSessionKey,
  endVoiceSession,
  getVoiceSession,
  rebindVoiceSessionCall,
  startVoiceSession,
  updateVoiceSessionMetadata,
} = await import("../../voice/sessions.js");

const REFUSED = {
  ok: false,
  error: {
    code: "voice_session_start_refused",
    message: "A phone call is live in this chat. Start a voice call here once it has ended.",
  },
};

let seq = 0;
let sessionKey: string;
let callId: string;

/** The operator's phone call in the chat, its PIN confirmed; the record as it then stands. */
function phoneCall() {
  startVoiceSession({
    sessionKey,
    callId,
    agentId: "main",
    transport: "telephony",
    startedByOrigin: "phone",
    metadata: { lineId: "line-1", direction: "inbound", from: "+15550001111", provider: "vapi", ownerNumber: true },
  });
  updateVoiceSessionMetadata(sessionKey, { ownerAuthority: true });
  return getVoiceSession({ sessionKey });
}

async function browserStart(params: Record<string, unknown>) {
  let answer: { ok: boolean; payload?: { sessionKey?: string; callId?: string }; error?: unknown } = { ok: false };
  await voiceHandlers["voice.session.start"]({
    params: { agentId: "main", deferPrime: true, ...params },
    client: { connect: { scopes: ["operator.admin"], client: { id: "player-one-control-ui", mode: "ui" } } },
    respond(ok: boolean, payload?: { sessionKey?: string; callId?: string }, error?: unknown) {
      answer = { ok, payload, error };
    },
  } as never);
  return answer;
}

beforeEach(() => {
  seq += 1;
  callId = `phone-live-${seq}`;
  sessionKey = `agent:main:aa:phone-live-${seq}`;
  const connection = { provider: "elevenlabs", profileId: "elevenlabs:default", apiKey: "el-key" }; // secret-scan-ok
  resolveVoiceCallConnections.mockReset().mockResolvedValue({ stt: connection, tts: connection });
  resolveRealtimeVoiceSession.mockReset().mockResolvedValue(undefined);
});

describe("a browser's voice.session.start in a chat with a live phone call", () => {
  it.each([
    ["the chat", () => ({ sessionKey })],
    ["the chat and the call", () => ({ sessionKey, callId })],
    ["the call alone", () => ({ callId })],
    ["another chat and the call", () => ({ sessionKey: `agent:main:aa:other-${seq}`, callId })],
  ])(
    "is refused before anything is prepared when it names %s, and the phone call stays registered",
    async (_, names) => {
      const live = phoneCall();
      expect(live?.metadata).toMatchObject({ ownerAuthority: true });

      expect(await browserStart(names())).toMatchObject(REFUSED);

      expect(resolveRealtimeVoiceSession).not.toHaveBeenCalled();
      expect(resolveVoiceCallConnections).not.toHaveBeenCalled();
      expect(getVoiceSession({ sessionKey })).toEqual(live);
    },
  );

  it("is refused before anything is prepared when a phone call runs in its own voice chat", async () => {
    const voiceChatKey = buildVoiceSessionKey("main", callId);
    startVoiceSession({
      sessionKey: voiceChatKey,
      callId,
      agentId: "main",
      transport: "telephony",
      startedByOrigin: "phone",
      metadata: { lineId: "line-1", direction: "inbound", from: "+15550001111", provider: "vapi", ownerNumber: true },
    });
    updateVoiceSessionMetadata(voiceChatKey, { ownerAuthority: true });
    const live = getVoiceSession({ sessionKey: voiceChatKey });
    try {
      expect(await browserStart({ sessionKey: "   ", callId })).toMatchObject(REFUSED);
      expect(resolveRealtimeVoiceSession).not.toHaveBeenCalled();
      expect(resolveVoiceCallConnections).not.toHaveBeenCalled();
      expect(getVoiceSession({ sessionKey: voiceChatKey })).toEqual(live);

      const rebound = rebindVoiceSessionCall({ sessionKey: voiceChatKey, callId: `${callId}-provider` });
      expect(await browserStart({ callId })).toMatchObject(REFUSED);
      expect(resolveRealtimeVoiceSession).not.toHaveBeenCalled();
      expect(resolveVoiceCallConnections).not.toHaveBeenCalled();
      expect(getVoiceSession({ sessionKey: voiceChatKey })).toEqual(rebound);
    } finally {
      endVoiceSession({ sessionKey: voiceChatKey });
    }
  });

  it("is refused when the phone call comes in while the start is prepared", async () => {
    let live: ReturnType<typeof phoneCall>;
    resolveVoiceCallConnections.mockImplementation(async () => {
      live = phoneCall();
      return {};
    });

    const answer = await browserStart({ sessionKey });

    expect(answer).toMatchObject(REFUSED);
    expect(answer.payload).toBeUndefined();
    expect(getVoiceSession({ sessionKey })).toEqual(live);
  });

  it("starts once the phone call has ended", async () => {
    phoneCall();
    endVoiceSession({ sessionKey });

    const answer = await browserStart({ sessionKey });

    expect(answer).toMatchObject({ ok: true, payload: { sessionKey } });
    expect(answer.payload?.callId).not.toBe(callId);
    expect(getVoiceSession({ sessionKey })?.transport).not.toBe("telephony");
    endVoiceSession({ sessionKey });
  });
});
