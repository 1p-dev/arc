/**
 * What a call says while it connects (ARC, 2026-11-17), a Fast voice call and a chained call alike: a new call says its
 * cues in its language, and a reconnect of the live call says none.
 *
 * A dropped call the browser reconnected said its English cues again, and a call in French opened in English. The
 * gateway now gives the voice bot the lines to say (`connectionCues`): a new call's, in the call's language, and none
 * on a reconnect, which is a start on a chat whose call is live (`preexistingCall`). A voice bot that predates the cues
 * ignores them: on a Fast voice call it reads only `realtimeOpening`, which stays the English opening, and on a chained
 * call its own English cues, on every connection, as before.
 *
 * The real registry and the real handlers; the speech stack, the voice bot and the transcript writes are doubled. The
 * realtime session is the real opening's words on a voice bot that speaks the opening.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { realCatalogue } from "../../../test/helpers/models.js";
import { VOICE_TUNNEL_CAPABILITY_VOICE_RESUME } from "../../canon/voice-speech-models.js";
import { fastVoiceCues, fastVoiceOpening } from "../../voice/fast-voice-opening.js";
import { FAST_VOICE_TOOLS } from "../../voice/fast-voice-tool-specs.js";
import { endVoiceSession } from "../../voice/sessions.js";

const { getAgentVoiceConfig, resolveRealtimeVoiceSession, startVoiceBotCall, voiceBotCapabilities } = vi.hoisted(
  () => ({
    getAgentVoiceConfig: vi.fn(),
    resolveRealtimeVoiceSession: vi.fn(),
    startVoiceBotCall: vi.fn(async (_payload: Record<string, unknown>) => ({ sessionId: "voice-bot-session" })),
    // What the connected voice bot announced; none by default, so no preparation lease to time out.
    voiceBotCapabilities: new Set<string>(),
  }),
);

vi.mock("../system-entry.js", () => ({
  appendSystemEntry: vi.fn(),
  appendSystemEntryInSessionLane: vi.fn(async () => ({ ok: true, messageId: "m1" })),
}));
vi.mock("../../sessions/surface-presence.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/surface-presence.js")>()),
  attachSurface: vi.fn(),
  detachSurface: vi.fn(),
}));
vi.mock("../../agents/routing/voice-session.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/routing/voice-session.js")>()),
  beginVoiceRoutingSession: vi.fn(),
  endVoiceRoutingSession: vi.fn(),
}));
// The ended marker pins the remote live voice skill into the chat's session store.
vi.mock("../../sessions/session-skill-state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/session-skill-state.js")>()),
  loadSkill: vi.fn(async () => "added" as const),
}));
vi.mock("../../voice/realtime-mode.js", () => ({ resolveRealtimeVoiceSession }));
vi.mock("../../voice/bot-http.js", () => ({
  startVoiceBotCall,
  endVoiceBotCall: vi.fn(),
  getVoiceBotCall: vi.fn(),
}));
vi.mock("../../voice/connection.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../voice/connection.js")>()),
  connectedVoiceProviders: vi.fn(() => ["openai"]),
  resolveVoiceCallConnections: vi.fn(async () => ({})),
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
    signStart: () => "signed",
    supportsCapability: (capability: string) => voiceBotCapabilities.has(capability),
    isConnected: () => true,
    status: () => ({ configured: true, connected: true }),
    ping: async () => 3,
  }),
}));

const { voiceHandlers } = await import("./voice.js");

type Responded = { ok: boolean; payload?: Record<string, unknown>; error?: unknown };

async function invoke(method: string, params: Record<string, unknown>): Promise<Responded> {
  let response: Responded = { ok: false };
  await voiceHandlers[method]({
    params,
    respond(ok: boolean, payload?: Record<string, unknown>, error?: unknown) {
      response = { ok, payload, error };
    },
  } as never);
  return response;
}

const sessionKey = "agent:ada:chat:call-opening";
const ENGLISH_OPENING = "Hi, I'm Fast Chat. I can check things with Ada.";
const FRENCH_CUES = ["Bonjour, je suis Fast Chat. Je peux vérifier des choses avec Ada.", "Je vous écoute."];
const CHAINED_ENGLISH = ["Just a moment, connecting.", "Listening, go ahead!"];
const CHAINED_FRENCH = ["Un instant, connexion en cours.", "Je vous écoute, allez-y !"];

/** Prepare the call (or reconnect it) as the browser does, start it on the voice bot, and return what that was sent. */
async function prepareAndStart(browser: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const prepared = await invoke("voice.session.start", { agentId: "ada", sessionKey, deferPrime: true, ...browser });
  expect(prepared.ok, JSON.stringify(prepared.error)).toBe(true);
  const started = await invoke("voice.bot.start", { sessionKey });
  expect(started.ok, JSON.stringify(started.error)).toBe(true);
  return startVoiceBotCall.mock.calls.at(-1)![0];
}

/** A Fast voice call on a voice bot that speaks the opening, in the words the real builder gives it. */
function fastVoiceSession(params: { callLanguage?: string }) {
  return {
    provider: "openai",
    model: realCatalogue.kindDefault("realtime", "openai", "realtime-voice").id,
    voice: "marin",
    decidedBy: "config",
    instructions: "You are Fast Chat for Ada.",
    tools: [...FAST_VOICE_TOOLS],
    opening: fastVoiceOpening("Ada"),
    cues: fastVoiceCues("Ada", true, params.callLanguage),
  };
}

beforeEach(() => {
  endVoiceSession({ sessionKey });
  startVoiceBotCall.mockClear();
  voiceBotCapabilities.clear();
  getAgentVoiceConfig.mockReset().mockReturnValue({ sttLanguage: "de" });
  resolveRealtimeVoiceSession.mockReset().mockImplementation(async (params) => fastVoiceSession(params));
});

describe("a new Fast voice call", () => {
  it('says its opening and "I\'m listening" in its language, and an older voice bot is sent the English opening', async () => {
    const sent = await prepareAndStart({ sttLanguage: "fr" });
    expect(resolveRealtimeVoiceSession).toHaveBeenCalledWith(expect.objectContaining({ callLanguage: "fr" }));
    expect(sent).toMatchObject({ realtimeMode: true, sttLanguage: "fr", connectionCues: FRENCH_CUES });
    // What a voice bot that predates the cues reads, unchanged: it says this, then its own "I'm listening.".
    expect(sent.realtimeOpening).toBe(ENGLISH_OPENING);
    // And the name a voice bot built from main between the realtime cues and these reads.
    expect(sent.realtimeCues).toEqual(FRENCH_CUES);
  });

  it("says them in the agent's language when the browser names none", async () => {
    const sent = await prepareAndStart();
    expect(resolveRealtimeVoiceSession).toHaveBeenCalledWith(expect.objectContaining({ callLanguage: "de" }));
    expect(sent.connectionCues).toEqual(["Hallo, ich bin Fast Chat. Ich kann Dinge mit Ada abklären.", "Ich höre zu."]);
  });

  it("says them in English on a call in English", async () => {
    const sent = await prepareAndStart({ sttLanguage: "en" });
    expect(sent.connectionCues).toEqual([ENGLISH_OPENING, "I'm listening."]);
  });
});

describe("a reconnect of a live Fast voice call", () => {
  it("says neither line, every time, while an older voice bot is sent its opening as before", async () => {
    const first = await prepareAndStart({ sttLanguage: "fr" });
    expect(first.connectionCues).toEqual(FRENCH_CUES);

    // The socket dropped and the browser prepares the same call again.
    const again = await prepareAndStart({ sttLanguage: "fr" });
    expect(again).toMatchObject({
      connectionCues: [],
      realtimeCues: [],
      instanceId: first.instanceId,
      callId: first.callId,
    });
    expect(again.realtimeOpening).toBe(ENGLISH_OPENING);

    const third = await prepareAndStart({ sttLanguage: "fr" });
    expect(third.connectionCues).toEqual([]);
  });

  it("says nothing even when the reconnect resolves no realtime session: the call keeps its mode", async () => {
    await prepareAndStart({ sttLanguage: "fr" });
    resolveRealtimeVoiceSession.mockResolvedValue(undefined);
    const again = await prepareAndStart({ sttLanguage: "fr" });
    expect(again).toMatchObject({ realtimeMode: true, connectionCues: [], realtimeCues: [] });
  });

  it("is over when the call ends: the next call opens again", async () => {
    const first = await prepareAndStart({ sttLanguage: "fr" });
    await prepareAndStart({ sttLanguage: "fr" });
    const ended = await invoke("voice.session.end", { sessionKey, instanceId: first.instanceId });
    expect(ended.ok).toBe(true);

    const next = await prepareAndStart({ sttLanguage: "fr" });
    expect(next.connectionCues).toEqual(FRENCH_CUES);
    expect(next.instanceId).not.toBe(first.instanceId);
  });
});

describe("a new chained call", () => {
  beforeEach(() => {
    resolveRealtimeVoiceSession.mockResolvedValue(undefined);
  });

  it("says its cues in its language, and an older voice bot is sent nothing it reads", async () => {
    const sent = await prepareAndStart({ sttLanguage: "fr" });
    expect(sent).toMatchObject({ sttLanguage: "fr", connectionCues: CHAINED_FRENCH });
    // A voice bot that predates the cues reads none of these on a chained call: it says its own English cues.
    expect(sent).not.toHaveProperty("realtimeMode");
    expect(sent).not.toHaveProperty("realtimeCues");
    expect(sent).not.toHaveProperty("realtimeOpening");
  });

  it("says them in the agent's language when the browser names none", async () => {
    getAgentVoiceConfig.mockReturnValue({ sttLanguage: "nl-BE" });
    const sent = await prepareAndStart();
    expect(sent.connectionCues).toEqual(["Een moment, ik maak verbinding.", "Ik luister, ga je gang!"]);
  });

  it("says the voice bot's English, unchanged, in English and in a language without words of its own", async () => {
    expect((await prepareAndStart({ sttLanguage: "en-GB" })).connectionCues).toEqual(CHAINED_ENGLISH);
    endVoiceSession({ sessionKey });
    expect((await prepareAndStart({ sttLanguage: "ja" })).connectionCues).toEqual(CHAINED_ENGLISH);
  });
});

describe("a reconnect of a live chained call", () => {
  beforeEach(() => {
    resolveRealtimeVoiceSession.mockResolvedValue(undefined);
  });

  it("says none of its cues, every time, on the same call", async () => {
    const first = await prepareAndStart({ sttLanguage: "fr" });
    expect(first.connectionCues).toEqual(CHAINED_FRENCH);

    const again = await prepareAndStart({ sttLanguage: "fr" });
    expect(again).toMatchObject({ connectionCues: [], instanceId: first.instanceId, callId: first.callId });
    expect(again).not.toHaveProperty("realtimeCues");
    expect((await prepareAndStart({ sttLanguage: "fr" })).connectionCues).toEqual([]);
  });

  it("still resumes a reply the drop cut off: the call keeps its voiceResume mark, and only the cues go", async () => {
    voiceBotCapabilities.add(VOICE_TUNNEL_CAPABILITY_VOICE_RESUME);
    const first = await prepareAndStart({ sttLanguage: "fr" });
    expect(first).toMatchObject({ voiceResume: true, connectionCues: CHAINED_FRENCH });

    const again = await prepareAndStart({ sttLanguage: "fr" });
    expect(again).toMatchObject({ voiceResume: true, connectionCues: [] });
  });

  it("says none after the voice bot restarted, which drops its capabilities until its tunnel is back", async () => {
    voiceBotCapabilities.add(VOICE_TUNNEL_CAPABILITY_VOICE_RESUME);
    const first = await prepareAndStart({ sttLanguage: "fr" });
    // The tunnel closed: the runtime keeps the live call, and the browser reconnects it to the new voice bot.
    voiceBotCapabilities.clear();
    const again = await prepareAndStart({ sttLanguage: "fr" });
    expect(again).toMatchObject({ instanceId: first.instanceId, voiceResume: true, connectionCues: [] });
  });

  it("is over when the call ends: the next call says its cues again", async () => {
    const first = await prepareAndStart({ sttLanguage: "fr" });
    await prepareAndStart({ sttLanguage: "fr" });
    expect((await invoke("voice.session.end", { sessionKey, instanceId: first.instanceId })).ok).toBe(true);

    const next = await prepareAndStart({ sttLanguage: "fr" });
    expect(next.connectionCues).toEqual(CHAINED_FRENCH);
    expect(next.instanceId).not.toBe(first.instanceId);
  });
});
