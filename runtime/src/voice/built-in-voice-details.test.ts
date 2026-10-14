/**
 * A provider's built-in voices carry what the provider itself states about
 * them (the model catalogue's `voiceDetails`: gender, accent, description, use
 * cases) into the voice list the Voice settings page and `voice_setup
 * list_voices` show, so a voice can be chosen by more than its name. Nothing
 * is inferred: a voice the provider states nothing about carries nothing.
 */
import { describe, expect, it, vi } from "vitest";
import { useFixtureCatalogue } from "../../test/helpers/models.js";

const { listVoiceCredentials, listProviderVoices } = vi.hoisted(() => ({
  listVoiceCredentials: vi.fn(),
  listProviderVoices: vi.fn(),
}));

vi.mock("./credentials.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./credentials.js")>()),
  listVoiceCredentials,
  listProviderVoices,
}));

const { builtInVoiceRecords } = await import("./credentials.js");
const { createVoiceCredentialSaveTool } = await import("./setup-tool.js");

describe("builtInVoiceRecords", () => {
  // player-one-fixture-l8 states facts about two of its three realtime voices.
  useFixtureCatalogue();

  it("lists the realtime default's voices, each with only the facts the provider states", () => {
    expect(builtInVoiceRecords("player-one-fixture-l8")).toEqual([
      {
        voiceId: "voice-one",
        name: "Voice-one",
        category: "built-in",
        gender: "female",
        accent: "Fixture",
        description: "Bright and quick",
        useCase: "Support, Narration",
      },
      { voiceId: "voice-two", name: "Voice-two", category: "built-in", description: "Calm and low" },
      { voiceId: "voice-three", name: "Voice-three", category: "built-in" },
    ]);
  });

  it("lists nothing for a provider with no realtime model", () => {
    expect(builtInVoiceRecords("player-one-fixture-api")).toEqual([]);
  });
});

describe("voice_setup list_voices", () => {
  it("passes each voice's stated facts on, and leaves out the ones not stated", async () => {
    listVoiceCredentials.mockReturnValue([{ credentialId: "voice:openai:default", provider: "openai" }]);
    listProviderVoices.mockResolvedValue([
      {
        voiceId: "voice-one",
        name: "Voice-one",
        category: "built-in",
        gender: "female",
        accent: "Fixture",
        description: "Bright and quick",
        useCase: "Support, Narration",
        previewUrl: "https://voices.fixture.example/one.mp3",
      },
      { voiceId: "voice-three", name: "Voice-three", category: "built-in" },
    ]);
    const result = await createVoiceCredentialSaveTool().execute("call-1", {
      action: "list_voices",
      provider: "openai",
    });
    expect(listProviderVoices).toHaveBeenCalledWith({ provider: "openai", credentialId: "voice:openai:default" });
    expect(JSON.parse(result.content[0].text)).toEqual({
      voices: [
        {
          id: "voice-one",
          name: "Voice-one",
          category: "built-in",
          gender: "female",
          accent: "Fixture",
          description: "Bright and quick",
          useCase: "Support, Narration",
        },
        { id: "voice-three", name: "Voice-three", category: "built-in" },
      ],
    });
  });
});
