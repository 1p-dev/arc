/**
 * voice_setup set_voice stores only the models the call names. An agent with
 * none follows the installation's voice models (Admin > Voice Models), then the model
 * catalogue's, read at each call, so set_voice never pins a default that would
 * hide them. A provider change drops a model stored for the old provider.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import { speaksOnLiveCalls } from "../canon/voice-speech-models.js";

const { getAgentVoiceConfig, voiceConnectionStatus, setAgentVoiceConfig, realtimeWithOptions } = vi.hoisted(() => ({
  getAgentVoiceConfig: vi.fn(),
  voiceConnectionStatus: vi.fn(),
  setAgentVoiceConfig: vi.fn((_agentId: string, patch: Record<string, unknown>) => patch),
  // What Realtime with can name now: OpenAI's row alone, as on a voice service that runs no other provider's.
  realtimeWithOptions: vi.fn(() => [{ provider: "openai", model: "gpt-realtime", voices: [], defaultVoice: "marin" }]),
}));

vi.mock("./connection.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./connection.js")>()),
  voiceConnectionStatus,
  voiceConnectionStatuses: vi.fn(() => []),
  resolveVoiceConnection: vi.fn(),
}));
vi.mock("./provider-voices.js", () => ({ listProviderVoices: vi.fn() }));
vi.mock("./elevenlabs-api.js", () => ({ readElevenLabsAccount: vi.fn(), readElevenLabsVoice: vi.fn() }));
vi.mock("./config.js", () => ({ getAgentVoiceConfig, setAgentVoiceConfig }));
vi.mock("./resolver/realtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./resolver/realtime.js")>()),
  realtimeWithOptions,
}));

const { createVoiceSetupTool } = await import("./setup-tool.js");

type ToolResult = { content: Array<{ type: string; text: string }> };

// A voice OpenAI's calls take: one its realtime model lists, by role.
const openaiVoice = () => realCatalogue.kindDefault("realtime", "openai", "realtime-voice").row.voices[0];

async function setVoice(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const result = (await createVoiceSetupTool().execute("set-voice-test", {
    action: "set_voice",
    agentId: "main",
    ...params,
  })) as ToolResult;
  return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

function stored(): { patch: Record<string, unknown>; remove: string[] } {
  const [, patch, , options] = setAgentVoiceConfig.mock.calls.at(-1) as unknown as [
    string,
    Record<string, unknown>,
    string | undefined,
    { remove?: string[] } | undefined,
  ];
  return { patch, remove: options?.remove ?? [] };
}

beforeEach(() => {
  getAgentVoiceConfig.mockReset().mockReturnValue(null);
  setAgentVoiceConfig.mockClear();
  voiceConnectionStatus.mockReset().mockImplementation((provider: string) => ({ provider, connected: true }));
});

describe("set_voice", () => {
  it("stores no model when the call names none, and says the agent follows the installation's defaults", async () => {
    const result = await setVoice({ provider: "elevenlabs", ttsVoiceId: "voice-abc" });
    const { patch, remove } = stored();
    expect(patch).toMatchObject({ sttProvider: "elevenlabs", ttsProvider: "elevenlabs", ttsVoiceId: "voice-abc" });
    expect(patch.sttModel).toBeUndefined();
    expect(patch.ttsModel).toBeUndefined();
    expect(remove).toEqual([]);
    expect(String(result.models)).toContain("installation's voice defaults");
  });

  it("stores the speech model the call names", async () => {
    await setVoice({ provider: "elevenlabs", ttsVoiceId: "voice-abc", ttsModel: " operator-speech " });
    expect(stored().patch.ttsModel).toBe("operator-speech");
  });

  it("stores a speech model live calls cannot stream, and says what the agent's live calls speak with", async () => {
    const replyDefault = realCatalogue.kindDefault("speech", "elevenlabs", "speech").id;
    const offSocket = realCatalogue
      .kindRows("speech", "elevenlabs")
      .find((row) => !speaksOnLiveCalls("elevenlabs", row.row));
    expect(offSocket).toBeDefined();
    const result = await setVoice({ provider: "elevenlabs", ttsVoiceId: "voice-abc", ttsModel: offSocket?.id });
    expect(stored().patch.ttsModel).toBe(offSocket?.id);
    expect(result.liveCalls).toBe(
      `${offSocket?.id} is not served on a socket the voice-bot streams live calls over, so this agent's live calls speak with ${replyDefault}. audio_say and channel replies use ${offSocket?.id}.`,
    );
    // A model live calls can stream, or one the catalogue does not know, gets no note.
    expect(
      await setVoice({ provider: "elevenlabs", ttsVoiceId: "voice-abc", ttsModel: replyDefault }),
    ).not.toHaveProperty("liveCalls");
    expect(
      await setVoice({ provider: "elevenlabs", ttsVoiceId: "voice-abc", ttsModel: "operator-speech" }),
    ).not.toHaveProperty("liveCalls");
  });

  it("drops models stored for another provider when the provider changes, unless the call names new ones", async () => {
    getAgentVoiceConfig.mockReturnValue({
      sttProvider: "elevenlabs",
      sttModel: "elevenlabs-live",
      ttsProvider: "elevenlabs",
      ttsModel: "elevenlabs-speech",
      narrationModel: "elevenlabs-story",
    });
    await setVoice({ provider: "openai", ttsVoiceId: openaiVoice() });
    expect(stored().remove.toSorted()).toEqual(["narrationModel", "sttModel", "ttsModel", "ttsVoiceName"]);

    await setVoice({ provider: "openai", ttsVoiceId: openaiVoice(), ttsVoiceName: "Cedar", ttsModel: "openai-speech" });
    expect(stored().remove.toSorted()).toEqual(["narrationModel", "sttModel"]);
  });

  it("drops a model stored with no provider when the catalogue says it was another provider's", async () => {
    const elevenModel = realCatalogue.kindDefault("speech", "elevenlabs", "speech").id;
    getAgentVoiceConfig.mockReturnValue({ ttsModel: elevenModel, narrationModel: elevenModel });
    await setVoice({ provider: "openai", ttsVoiceId: openaiVoice() });
    // Listening sits beside the voice (voice routing phase 3): with none of its own stored, nothing of it is dropped.
    expect(stored().remove.toSorted()).toEqual(["narrationModel", "ttsModel", "ttsVoiceName"]);
  });

  // Voice routing phase 3: the call mode takes the place of the Fast voice switch.
  it("sets the agent's call mode, dropping an older file's Fast voice switch, and refuses another value", async () => {
    getAgentVoiceConfig.mockReturnValue({ ttsProvider: "elevenlabs", realtimeMode: true });
    await setVoice({ callMode: "chained" });
    expect(stored().patch).toMatchObject({ callMode: "chained" });
    expect(stored().remove).toEqual(["realtimeMode"]);
    setAgentVoiceConfig.mockClear();
    expect(await setVoice({ callMode: "turbo" })).toMatchObject({ error: "invalid_params" });
    expect(setAgentVoiceConfig).not.toHaveBeenCalled();
  });

  // The operator could not find where to run an agent's realtime calls on Grok (2026-11-17): Realtime with.
  it("sets Realtime with, the provider and voice its realtime calls run on, dropping the voice another provider's left", async () => {
    const grokVoice = realCatalogue.kindDefault("realtime", "xai", "realtime-voice").row.voices[0];
    getAgentVoiceConfig.mockReturnValue({ realtimeProvider: "openai", realtimeVoice: "cedar" });
    const result = await setVoice({ realtimeProvider: "XAI", realtimeVoice: grokVoice.toUpperCase() });
    expect(stored().patch).toMatchObject({ realtimeProvider: "xai", realtimeVoice: grokVoice });
    expect(stored().remove).toEqual([]);
    // xAI has no row that can serve now: stored all the same, and the result says its calls run as Default.
    expect(String(result.realtimeWith)).toContain("run as Default");

    await setVoice({ realtimeProvider: "xai" });
    expect(stored().remove).toEqual(["realtimeVoice"]);
    expect(await setVoice({ realtimeProvider: "openai" })).not.toHaveProperty("realtimeWith");
  });

  it("refuses a Realtime with provider that runs no realtime calls, a voice its model does not list, or a voice alone", async () => {
    expect(await setVoice({ realtimeProvider: "elevenlabs" })).toMatchObject({ error: "invalid_params" });
    expect(await setVoice({ realtimeProvider: "xai", realtimeVoice: "not-a-grok-voice" })).toMatchObject({
      error: "invalid_voice",
    });
    expect(await setVoice({ realtimeVoice: "cedar" })).toMatchObject({ error: "missing_params" });
    expect(setAgentVoiceConfig).not.toHaveBeenCalled();
  });

  it("keeps the agent's own models when the provider stays the same", async () => {
    getAgentVoiceConfig.mockReturnValue({ ttsProvider: "elevenlabs", ttsModel: "elevenlabs-speech" });
    await setVoice({ provider: "elevenlabs", ttsVoiceId: "voice-abc" });
    expect(stored().remove).toEqual([]);
  });

  it("refuses a provider whose connection cannot serve voice, with the seam's reason and the Accounts page", async () => {
    voiceConnectionStatus.mockImplementation((provider: string) => ({
      provider,
      connected: false,
      reason: "needs-api-key",
      message: "OpenAI is connected by a sign-in, and this needs an API key.",
    }));
    const result = await setVoice({ provider: "openai", ttsVoiceId: openaiVoice() });
    expect(result).toMatchObject({ error: "provider_not_connected", provider: "openai", reason: "needs-api-key" });
    expect(String(result.message)).toContain("Accounts page");
    expect(setAgentVoiceConfig).not.toHaveBeenCalled();
  });

  it("names the chat's own pool, never an account, when the pool holds none of the provider's accounts", async () => {
    // The seam's own sentence names an account; the tool's names only the pool the seam set as a field.
    const seamSentence = "ElevenLabs (work) isn't in this chat's account pool, G1.";
    voiceConnectionStatus.mockImplementation((provider: string) => ({
      provider,
      connected: false,
      reason: "not-in-pool",
      message: seamSentence,
      poolName: "G1",
    }));
    const owner = await setVoice({ provider: "elevenlabs", ttsVoiceId: "voice-abc" });
    expect(owner).toEqual({
      error: "provider_not_in_pool",
      provider: "elevenlabs",
      reason: "not-in-pool",
      pool: "G1",
      message: "This chat's pool G1 has no speech account. Switch the chat's pool, or add a speech account to G1.",
    });
    // An outsider's turn: the seam sets no pool name, so the reason only.
    voiceConnectionStatus.mockImplementation((provider: string) => ({
      provider,
      connected: false,
      reason: "not-in-pool",
      message: "This isn't in this chat's account pool.",
    }));
    const outsider = await setVoice({ provider: "elevenlabs", ttsVoiceId: "voice-abc" });
    expect(outsider).toMatchObject({
      error: "provider_not_in_pool",
      message: "This chat's account pool has no speech account.",
    });
    expect(JSON.stringify(outsider)).not.toMatch(/G1|\(work\)|elevenlabs:/);
    expect(setAgentVoiceConfig).not.toHaveBeenCalled();
  });
});

// The voice-routing plan, section 04: an agent changes its own voice, and the main agent any agent's.
describe("whose voice an agent may change", () => {
  async function setVoiceAs(sessionKey: string, agentId: string) {
    const result = (await createVoiceSetupTool({ sessionKey }).execute("owner-test", {
      action: "set_voice",
      agentId,
      ttsSpeed: 1.1,
    })) as ToolResult;
    return JSON.parse(result.content[0].text) as Record<string, unknown>;
  }

  it("lets an agent change its own voice, and the main agent any agent's", async () => {
    expect(await setVoiceAs("agent:nova:main", "nova")).not.toHaveProperty("error");
    expect(await setVoiceAs("agent:main:main", "nova")).not.toHaveProperty("error");
  });

  it("refuses another agent's voice for an agent that is not main, and writes nothing", async () => {
    setAgentVoiceConfig.mockClear();
    expect(await setVoiceAs("agent:nova:main", "main")).toMatchObject({ error: "not_your_voice" });
    expect(setAgentVoiceConfig).not.toHaveBeenCalled();
  });
});
