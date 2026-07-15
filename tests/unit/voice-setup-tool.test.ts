import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  getAgentVoiceConfig,
  listProviderVoices,
  listVoiceCredentials,
  setAgentVoiceConfig,
  upsertVoiceCredential,
  validateVoiceCredential,
  vaultResolve,
} = vi.hoisted(() => ({
  getAgentVoiceConfig: vi.fn(),
  listProviderVoices: vi.fn(),
  listVoiceCredentials: vi.fn(),
  setAgentVoiceConfig: vi.fn(),
  upsertVoiceCredential: vi.fn(),
  validateVoiceCredential: vi.fn(),
  vaultResolve: vi.fn(),
}));

vi.mock("../../plugin/src/voice-credentials.js", () => ({
  listProviderVoices,
  listVoiceCredentials,
  upsertVoiceCredential,
  validateVoiceCredential,
}));
vi.mock("../../plugin/src/voice-config.js", () => ({
  getAgentVoiceConfig,
  setAgentVoiceConfig,
}));
vi.mock("../../plugin/src/vault.js", () => ({ vaultResolve }));

import { createVoiceCredentialSaveTool } from "../../plugin/src/tools/voice-credential-save.js";

type ToolResult = { content: Array<{ type: string; text: string }> };

async function run(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const result = await createVoiceCredentialSaveTool().execute("voice-test", params) as ToolResult;
  return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

describe("voice_setup", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listVoiceCredentials.mockReturnValue([]);
    validateVoiceCredential.mockResolvedValue(undefined);
    upsertVoiceCredential.mockReturnValue({
      credentialId: "voice:openai:default",
      provider: "openai",
      preview: "sk-…test",
    });
    setAgentVoiceConfig.mockImplementation((_agentId, patch) => patch);
  });

  it("resolves and validates a vault key before persisting it", async () => {
    vaultResolve.mockReturnValue("sk-real-key");

    await expect(run({
      action: "save_credential",
      provider: "openai",
      apiKey: "vault:good",
    })).resolves.toMatchObject({ validated: true, provider: "openai" });

    expect(vaultResolve).toHaveBeenCalledWith("vault:good");
    expect(validateVoiceCredential).toHaveBeenCalledWith({
      provider: "openai",
      apiKey: "sk-real-key",
    });
    expect(upsertVoiceCredential).toHaveBeenCalledWith({
      provider: "openai",
      apiKey: "sk-real-key",
    });
    expect(validateVoiceCredential.mock.invocationCallOrder[0])
      .toBeLessThan(upsertVoiceCredential.mock.invocationCallOrder[0]);
  });

  it("does not persist an expired vault reference", async () => {
    vaultResolve.mockReturnValue(null);

    await expect(run({
      action: "save_credential",
      provider: "openai",
      apiKey: "vault:expired", // secret-scan-ok: test fixture
    })).resolves.toMatchObject({ error: "expired_secret" });

    expect(validateVoiceCredential).not.toHaveBeenCalled();
    expect(upsertVoiceCredential).not.toHaveBeenCalled();
  });

  it("does not persist a key rejected by the provider", async () => {
    vaultResolve.mockReturnValue("sk-rejected");
    validateVoiceCredential.mockRejectedValue(new Error("OpenAI rejected this API key."));

    await expect(run({
      action: "save_credential",
      provider: "openai",
      apiKey: "vault:bad",
    })).resolves.toMatchObject({
      error: "error",
      message: "OpenAI rejected this API key.",
    });
    expect(upsertVoiceCredential).not.toHaveBeenCalled();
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
      sttModel: "gpt-4o-mini-transcribe",
      ttsProvider: "openai",
      ttsModel: "gpt-4o-mini-tts",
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
    }));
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
