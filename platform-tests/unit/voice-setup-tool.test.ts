import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  getAgentVoiceConfig,
  listProviderVoices,
  listVoiceCredentials,
  readElevenLabsAccount,
  readElevenLabsVoice,
  resolveVoiceCredentials,
  setAgentVoiceConfig,
  validateVoiceCredential,
} = vi.hoisted(() => ({
  getAgentVoiceConfig: vi.fn(),
  listProviderVoices: vi.fn(),
  listVoiceCredentials: vi.fn(),
  readElevenLabsAccount: vi.fn(),
  readElevenLabsVoice: vi.fn(),
  resolveVoiceCredentials: vi.fn(),
  setAgentVoiceConfig: vi.fn(),
  validateVoiceCredential: vi.fn(),
}));

// Doubled at the modules `setup-tool.ts` imports, NOT at the seam. It moved
// into the runtime with this chunk and now imports `./credentials.js` and
// `./config.js` directly, so a double aimed at `easy/plugin-sdk/easy-voice`
// resolves nothing the code under test binds: the real readers run, find no
// credentials on the machine, and every case fails as `no_credential` -- which
// reads as a defect in the tool rather than a mis-aimed double.
vi.mock("../../runtime/src/voice/credentials.js", () => ({
  listProviderVoices,
  listVoiceCredentials,
  resolveVoiceCredentials,
  validateVoiceCredential,
}));
vi.mock("../../runtime/src/voice/elevenlabs-api.js", () => ({
  readElevenLabsAccount,
  readElevenLabsVoice,
}));
vi.mock("../../runtime/src/voice/config.js", () => ({
  getAgentVoiceConfig,
  setAgentVoiceConfig,
}));

import { realCatalogue } from "../../runtime/test/helpers/models.js";
import { createVoiceCredentialSaveTool } from "../../runtime/src/voice/setup-tool.js";

type ToolResult = { content: Array<{ type: string; text: string }> };
const linkCredential = vi.fn();
const capturedRef = { source: "vault", provider: "easy", id: "voice-capture-1" } as const;

async function run(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const result = await createVoiceCredentialSaveTool({ linkCredential }).execute(
    "voice-test",
    params,
  ) as ToolResult;
  return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

describe("voice_setup", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listVoiceCredentials.mockReturnValue([]);
    validateVoiceCredential.mockResolvedValue(undefined);
    linkCredential.mockResolvedValue({
      credentialId: "voice:openai:default",
      provider: "openai",
      preview: "Stored securely",
      ref: capturedRef,
    });
    setAgentVoiceConfig.mockImplementation((_agentId, patch) => patch);
  });

  it("links a native captured ref without exposing plaintext", async () => {
    await expect(run({
      action: "save_credential",
      provider: "openai",
      credentialRef: capturedRef,
      projectId: "project-current",
    })).resolves.toMatchObject({ validated: true, provider: "openai" });

    expect(linkCredential).toHaveBeenCalledWith({
      provider: "openai",
      credentialRef: capturedRef,
      projectId: "project-current",
    });
    expect(JSON.stringify(linkCredential.mock.calls[0])).not.toMatch(/sk-|vault:/);
  });

  it("rejects a legacy vault token before linking", async () => {
    await expect(run({
      action: "save_credential",
      provider: "openai",
      credentialRef: "vault:expired", // secret-scan-ok: rejected compatibility fixture
    })).resolves.toMatchObject({ error: "invalid_credential_ref" });

    expect(linkCredential).not.toHaveBeenCalled();
  });

  it("rejects a raw key before linking", async () => {
    await expect(run({
      action: "save_credential",
      provider: "openai",
      apiKey: "sk-raw-key",
    })).resolves.toMatchObject({
      error: "raw_credential_rejected",
    });
    expect(linkCredential).not.toHaveBeenCalled();
  });

  it("rejects raw credential fields before non-credential actions", async () => {
    await expect(run({ action: "get_config", token: "vault:legacy-token" })).resolves.toMatchObject({
      error: "raw_credential_rejected",
    });
    expect(getAgentVoiceConfig).not.toHaveBeenCalled();
  });

  it("does not write a binding when server-side validation fails", async () => {
    linkCredential.mockRejectedValue(new Error("OpenAI rejected this API key."));

    await expect(run({
      action: "save_credential",
      provider: "openai",
      credentialRef: capturedRef,
    })).resolves.toMatchObject({
      error: "error",
      message: "OpenAI rejected this API key.",
    });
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
    listVoiceCredentials.mockReturnValue([{ credentialId: "voice:openai:default", provider: "openai" }]);
    await run({
      action: "set_voice",
      provider: "openai",
      agentId: "main",
      ttsVoiceId: "marin",
      ttsVoiceName: "Marin",
    });

    expect(setAgentVoiceConfig).toHaveBeenCalledWith("main", expect.objectContaining({
      sttProvider: "openai",
      // The catalogue's OpenAI live transcription model.
      sttModel: realCatalogue.kindDefault("transcription", "openai", "realtime-transcription").id,
      ttsProvider: "openai",
      // The catalogue's OpenAI reply model.
      ttsModel: realCatalogue.kindDefault("speech", "openai", "speech").id,
      ttsVoiceId: "marin",
      ttsVoiceName: "Marin",
    }));
  });

  it("rejects an OpenAI voice that is not supported by Realtime calls", async () => {
    listVoiceCredentials.mockReturnValue([{ credentialId: "voice:openai:default", provider: "openai" }]);

    await expect(run({
      action: "set_voice",
      provider: "openai",
      agentId: "main",
      ttsVoiceId: "nova",
    })).resolves.toMatchObject({ error: "invalid_voice" });
    expect(setAgentVoiceConfig).not.toHaveBeenCalled();
  });

  it("preserves the case-sensitive ElevenLabs voice ID", async () => {
    listVoiceCredentials.mockReturnValue([{ credentialId: "voice:elevenlabs:default", provider: "elevenlabs" }]);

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
      // The fast reply model, which is what audio_say renders with by default.
      ttsModel: realCatalogue.kindDefault("speech", "elevenlabs", "speech").id,
    }));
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
    const description = createVoiceCredentialSaveTool({ linkCredential }).parameters.properties.narrationModel
      .description;
    expect(description).toContain("expressive narration model");
    expect(description).not.toContain(realCatalogue.kindDefault("speech", "elevenlabs", "narration").id);
  });

  it("requires an ElevenLabs voice ID when switching providers", async () => {
    listVoiceCredentials.mockReturnValue([{ credentialId: "voice:elevenlabs:default", provider: "elevenlabs" }]);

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
    resolveVoiceCredentials.mockResolvedValue({ ttsApiKey: "el-key", ttsBaseUrl: undefined });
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

  it("reads ElevenLabs only, and needs a credential", async () => {
    await expect(run({ action: "get_account", provider: "openai" })).resolves.toMatchObject({
      error: "unsupported_provider",
    });
    resolveVoiceCredentials.mockResolvedValue({});
    await expect(run({ action: "get_voice", agentId: "main" })).resolves.toMatchObject({ error: "no_credential" });
    expect(readElevenLabsVoice).not.toHaveBeenCalled();
  });
});
