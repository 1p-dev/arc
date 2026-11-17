/**
 * A call set_language switched comes back in that language when the browser reconnects it (`call-language.ts`).
 *
 * Only the voice bot's realtime session knew of the switch, so `voice.session.start` on the live chat prepared the
 * call again from the browser's saved language, then the agent's voice config, and the call came back in English.
 * The voice bot now reports the switch (`control.language`, which runs `keepVoiceCallLanguage`), and the call's record
 * keeps it: a reconnect of the same call is prepared in it, and `voice.bot.start` sends it to the voice bot, which
 * builds the call's instructions and transcription from it. A new call, after the call has ended, starts as before,
 * and nothing is written to the agent's voice config.
 *
 * The real registry and the real handlers; the speech stack, the voice bot and the transcript writes are doubled.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { realCatalogue } from "../../../test/helpers/models.js";
import { keepVoiceCallLanguage } from "../../voice/call-language.js";
import { FAST_VOICE_SET_LANGUAGE_TOOL, FAST_VOICE_TOOLS } from "../../voice/fast-voice-tool-specs.js";
import { endVoiceSession } from "../../voice/sessions.js";

const { getAgentVoiceConfig, setAgentVoiceConfig, resolveRealtimeVoiceSession, startVoiceBotCall } = vi.hoisted(() => ({
  getAgentVoiceConfig: vi.fn(),
  setAgentVoiceConfig: vi.fn(),
  resolveRealtimeVoiceSession: vi.fn(),
  startVoiceBotCall: vi.fn(async (_payload: Record<string, unknown>) => ({ sessionId: "voice-bot-session" })),
}));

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
  setAgentVoiceConfig,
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
    // No preparation lease to time out, and no other ability the case does not need.
    supportsCapability: () => false,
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

const sessionKey = "agent:ada:chat:switched-language";

/** What the browser sends to prepare the call, and again to reconnect it: its saved language among it. */
const browserStart = { agentId: "ada", sessionKey, sttLanguage: "en", deferPrime: true };

/** Prepare the call (or reconnect it), start it on the voice bot, and return what the voice bot was sent. */
async function prepareAndStart(): Promise<Record<string, unknown>> {
  const prepared = await invoke("voice.session.start", browserStart);
  expect(prepared.ok, JSON.stringify(prepared.error)).toBe(true);
  const started = await invoke("voice.bot.start", { sessionKey });
  expect(started.ok, JSON.stringify(started.error)).toBe(true);
  return startVoiceBotCall.mock.calls.at(-1)![0];
}

beforeEach(() => {
  endVoiceSession({ sessionKey });
  startVoiceBotCall.mockClear();
  setAgentVoiceConfig.mockClear();
  // The agent's voice config names a language of its own, which the browser's beats.
  getAgentVoiceConfig.mockReset().mockReturnValue({ sttLanguage: "de" });
  resolveRealtimeVoiceSession.mockReset().mockResolvedValue({
    provider: "openai",
    model: realCatalogue.kindDefault("realtime", "openai", "realtime-voice").id,
    voice: "marin",
    decidedBy: "config",
    instructions: "You are Fast Chat for Ada.",
    tools: [...FAST_VOICE_TOOLS, FAST_VOICE_SET_LANGUAGE_TOOL],
  });
});

describe("a reconnect of a call set_language switched", () => {
  it("is prepared in the switched language, over the browser's and the agent's, and the voice bot is sent it", async () => {
    const first = await prepareAndStart();
    expect(first).toMatchObject({ realtimeMode: true, sttLanguage: "en", languageReport: true });

    // The voice bot ran set_language on the call and reported it (control.language).
    expect(
      keepVoiceCallLanguage({
        sessionKey,
        callId: first.callId,
        instanceId: first.instanceId,
        language: "fr",
      }),
    ).toEqual({ status: "kept", language: "fr" });

    // The browser reconnects the call with its saved language, as it did when the call came back in English.
    const again = await prepareAndStart();
    expect(again).toMatchObject({ sttLanguage: "fr", instanceId: first.instanceId, callId: first.callId });
    expect(setAgentVoiceConfig).not.toHaveBeenCalled();
  });

  it("leaves a new call, after the call has ended, to start as before", async () => {
    const first = await prepareAndStart();
    keepVoiceCallLanguage({ sessionKey, callId: first.callId, instanceId: first.instanceId, language: "fr" });
    const ended = await invoke("voice.session.end", { sessionKey, instanceId: first.instanceId });
    expect(ended.ok).toBe(true);

    const next = await prepareAndStart();
    expect(next).toMatchObject({ sttLanguage: "en" });
    expect(next).not.toHaveProperty("switchedLanguage");
    expect(next.instanceId).not.toBe(first.instanceId);

    // With no language from the browser either, the agent's voice config decides, as for any new call.
    endVoiceSession({ sessionKey });
    const prepared = await invoke("voice.session.start", { ...browserStart, sttLanguage: undefined });
    expect(prepared.payload?.session).toMatchObject({ sttLanguage: "de" });
    expect(setAgentVoiceConfig).not.toHaveBeenCalled();
  });
});
