import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  getAgentVoiceConfig,
  listProviderVoices,
  listVoiceCredentials,
  setAgentVoiceConfig,
  validateVoiceCredential,
} = vi.hoisted(() => ({
  getAgentVoiceConfig: vi.fn(),
  listProviderVoices: vi.fn(),
  listVoiceCredentials: vi.fn(),
  setAgentVoiceConfig: vi.fn(),
  validateVoiceCredential: vi.fn(),
}));

// One double, not two: `easy/plugin-sdk/easy-voice` now carries the call
// registry, the credential store AND the per-agent voice config, so a second
// `vi.mock` on that specifier would silently replace the first.
vi.mock("easy/plugin-sdk/easy-voice", () => ({
  listProviderVoices,
  listVoiceCredentials,
  validateVoiceCredential,
  getAgentVoiceConfig,
  setAgentVoiceConfig,
}));

import { createVoiceCredentialSaveTool } from "../../plugin/src/tools/voice-credential-save.js";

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
