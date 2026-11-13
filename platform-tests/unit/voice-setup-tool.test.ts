import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  getAgentVoiceConfig,
  listProviderVoices,
  readElevenLabsAccount,
  readElevenLabsVoice,
  resolveVoiceConnection,
  setAgentVoiceConfig,
  voiceConnectionStatus,
} = vi.hoisted(() => ({
  getAgentVoiceConfig: vi.fn(),
  listProviderVoices: vi.fn(),
  readElevenLabsAccount: vi.fn(),
  readElevenLabsVoice: vi.fn(),
  resolveVoiceConnection: vi.fn(),
  setAgentVoiceConfig: vi.fn(),
  voiceConnectionStatus: vi.fn(),
}));

// Doubled at the modules `setup-tool.ts` imports, NOT at a seam: the voice
// providers' connections (voice/connection.ts, the provider access seam's
// answer) and their voice lists. voice_setup keeps no key of its own
// (one-provider-connection, phase 6).
vi.mock("../../runtime/src/voice/connection.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/voice/connection.js")>()),
  resolveVoiceConnection,
  voiceConnectionStatus,
  voiceConnectionStatuses: vi.fn(() => [
    { provider: "elevenlabs", connected: true },
    { provider: "openai", connected: false, reason: "not-connected", message: "OpenAI is not connected." },
  ]),
}));
vi.mock("../../runtime/src/voice/provider-voices.js", () => ({ listProviderVoices }));
vi.mock("../../runtime/src/voice/elevenlabs-api.js", () => ({
  readElevenLabsAccount,
  readElevenLabsVoice,
}));
vi.mock("../../runtime/src/voice/config.js", () => ({
  getAgentVoiceConfig,
  setAgentVoiceConfig,
}));

import { realCatalogue } from "../../runtime/test/helpers/models.js";
import { createVoiceSetupTool } from "../../runtime/src/voice/setup-tool.js";

type ToolResult = { content: Array<{ type: string; text: string }> };

async function run(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const result = await createVoiceSetupTool().execute("voice-test", params) as ToolResult;
  return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

/** The providers whose connection can serve voice in a case. */
function connected(...providers: string[]) {
  voiceConnectionStatus.mockImplementation((provider: string) =>
    providers.includes(provider)
      ? { provider, connected: true }
      : { provider, connected: false, reason: "not-connected", message: `${provider} is not connected.` },
  );
}

describe("voice_setup", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    connected();
    setAgentVoiceConfig.mockImplementation((_agentId, patch) => patch);
  });

  it("takes no key: save_credential is gone, and the schema names no credential field", async () => {
    // A voice provider is connected once, on the Providers page or with the providers tool.
    await expect(run({ action: "save_credential", provider: "openai" })).resolves.toMatchObject({
      error: "unknown_action",
    });
    const properties = createVoiceSetupTool().parameters.properties as Record<string, unknown>;
    expect(properties).not.toHaveProperty("credentialRef");
    expect(properties).not.toHaveProperty("projectId");
    expect(createVoiceSetupTool().parameters.properties.action.enum).not.toContain("save_credential");
  });

  it("reports each voice provider's connection in get_config, never a key", async () => {
    getAgentVoiceConfig.mockReturnValueOnce({ ttsProvider: "elevenlabs" });
    const result = await run({ action: "get_config", agentId: "main" });
    expect(result).toMatchObject({
      agentId: "main",
      providers: [
        { provider: "elevenlabs", connected: true },
        { provider: "openai", connected: false, reason: "not-connected" },
      ],
    });
    expect(result).not.toHaveProperty("credentials");
  });

  it("requires a provider when assigning a voice", async () => {
    await expect(run({
      action: "set_voice",
      agentId: "main",
      ttsVoiceId: "nova",
    })).resolves.toMatchObject({ error: "missing_params" });
    expect(setAgentVoiceConfig).not.toHaveBeenCalled();
  });

  it("stores a compatible OpenAI speech stack", async () => {
    connected("openai");
    await run({
      action: "set_voice",
      provider: "openai",
      agentId: "main",
      ttsVoiceId: "marin",
      ttsVoiceName: "Marin",
    });

    expect(setAgentVoiceConfig).toHaveBeenCalledWith("main", expect.objectContaining({
      sttProvider: "openai",
      ttsProvider: "openai",
      ttsVoiceId: "marin",
      ttsVoiceName: "Marin",
    }));
    // No model is stored the call did not name: the agent follows the
    // installation's voice models, then the catalogue's, at each call.
    const patch = setAgentVoiceConfig.mock.calls[0][1] as Record<string, unknown>;
    expect(patch.sttModel).toBeUndefined();
    expect(patch.ttsModel).toBeUndefined();
  });

  it("rejects an OpenAI voice that is not supported by Realtime calls", async () => {
    connected("openai");

    await expect(run({
      action: "set_voice",
      provider: "openai",
      agentId: "main",
      ttsVoiceId: "nova",
    })).resolves.toMatchObject({ error: "invalid_voice" });
    expect(setAgentVoiceConfig).not.toHaveBeenCalled();
  });

  it("preserves the case-sensitive ElevenLabs voice ID", async () => {
    connected("elevenlabs");

    await run({
      action: "set_voice",
      provider: "elevenlabs",
      agentId: "main",
      ttsVoiceId: "AbC123VoiceId",
      ttsVoiceName: "Test voice",
    });

    expect(setAgentVoiceConfig).toHaveBeenCalledWith("main", expect.objectContaining({
      sttProvider: "elevenlabs",
      ttsProvider: "elevenlabs",
      ttsVoiceId: "AbC123VoiceId",
    }));
    expect((setAgentVoiceConfig.mock.calls[0][1] as Record<string, unknown>).ttsModel).toBeUndefined();
  });

  it("stores a narration model on its own, without a provider, as given", async () => {
    // Like ttsModel, the id is not checked against a list: ElevenLabs refuses
    // an id it does not know when audio_say renders, and says so.
    await expect(run({
      action: "set_voice",
      agentId: "main",
      narrationModel: " eleven_v4_whatever ",
    })).resolves.toMatchObject({ agentId: "main" });

    expect(setAgentVoiceConfig).toHaveBeenCalledWith("main", expect.objectContaining({
      narrationModel: "eleven_v4_whatever",
    }));
    const patch = setAgentVoiceConfig.mock.calls[0][1] as Record<string, unknown>;
    // Setting it touches nothing else the agent already has.
    expect(patch.ttsProvider).toBeUndefined();
    expect(patch.ttsModel).toBeUndefined();
    expect(patch.ttsVoiceId).toBeUndefined();
  });

  it("refuses the narration alias as a stored narration model", async () => {
    await expect(run({
      action: "set_voice",
      agentId: "main",
      narrationModel: "Narration",
    })).resolves.toMatchObject({ error: "invalid_model" });
    expect(setAgentVoiceConfig).not.toHaveBeenCalled();
  });

  it("stores a narration stability from 0 to 1 and refuses anything else", async () => {
    await run({ action: "set_voice", agentId: "main", narrationStability: 0 });
    expect(setAgentVoiceConfig).toHaveBeenCalledWith("main", expect.objectContaining({ narrationStability: 0 }));

    for (const bad of [1.5, -1, "natural"]) {
      setAgentVoiceConfig.mockClear();
      await expect(run({ action: "set_voice", agentId: "main", narrationStability: bad })).resolves.toMatchObject({
        error: "invalid_voice_settings",
      });
      expect(setAgentVoiceConfig).not.toHaveBeenCalled();
    }
  });

  it("describes narrationModel's default without naming a model", () => {
    // Tool text rides the cached prompt, and the catalogue can move a default
    // between two turns, so it says what the default is, not which id.
    const description = createVoiceSetupTool().parameters.properties.narrationModel.description;
    expect(description).toContain("expressive narration model");
    expect(description).not.toContain(realCatalogue.kindDefault("speech", "elevenlabs", "narration").id);
  });

  it("requires an ElevenLabs voice ID when switching providers", async () => {
    connected("elevenlabs");

    await expect(run({
      action: "set_voice",
      provider: "elevenlabs",
      agentId: "main",
    })).resolves.toMatchObject({ error: "missing_params" });
    expect(setAgentVoiceConfig).not.toHaveBeenCalled();
  });
});

describe("voice_setup reads from ElevenLabs", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resolveVoiceConnection.mockResolvedValue({ provider: "elevenlabs", profileId: "elevenlabs:default", apiKey: "el-key" }); // secret-scan-ok
    getAgentVoiceConfig.mockReturnValue({ ttsProvider: "elevenlabs", ttsVoiceId: "agent-voice" });
  });

  it("inspects the agent's own voice when no voice is named", async () => {
    readElevenLabsVoice.mockResolvedValue({ voiceId: "agent-voice", verifiedLanguages: [] });
    await expect(run({ action: "get_voice", agentId: "main" })).resolves.toMatchObject({
      provider: "elevenlabs",
      voice: { voiceId: "agent-voice" },
    });
    expect(readElevenLabsVoice).toHaveBeenCalledWith({ apiKey: "el-key", baseUrl: undefined, voiceId: "agent-voice" });

    await run({ action: "get_voice", agentId: "main", ttsVoiceId: "other-voice" });
    expect(readElevenLabsVoice).toHaveBeenLastCalledWith(expect.objectContaining({ voiceId: "other-voice" }));
  });

  it("shows the plan and usage, or says plainly why it cannot", async () => {
    readElevenLabsAccount.mockResolvedValueOnce({ ok: true, account: { tier: "creator", charactersLeft: 5 } });
    await expect(run({ action: "get_account" })).resolves.toMatchObject({
      account: { tier: "creator", charactersLeft: 5 },
    });

    readElevenLabsAccount.mockResolvedValueOnce({
      ok: false,
      reason: "missing_permission",
      message: "This ElevenLabs key is not allowed to read the account (user_read).",
    });
    await expect(run({ action: "get_account" })).resolves.toEqual({
      error: "missing_permission",
      message: "This ElevenLabs key is not allowed to read the account (user_read).",
    });
  });

  it("reads ElevenLabs only, and needs its connection, saying why when it cannot serve", async () => {
    await expect(run({ action: "get_account", provider: "openai" })).resolves.toMatchObject({
      error: "unsupported_provider",
    });
    const { VoiceConnectionError } = await import("../../runtime/src/voice/connection.js");
    resolveVoiceConnection.mockRejectedValue(new VoiceConnectionError("elevenlabs", "needs-api-key"));
    const result = await run({ action: "get_voice", agentId: "main" });
    expect(result).toMatchObject({ error: "provider_not_connected", provider: "elevenlabs", reason: "needs-api-key" });
    expect(String(result.message)).toContain("Providers page");
    expect(readElevenLabsVoice).not.toHaveBeenCalled();
  });
});
