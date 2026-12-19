import { describe, expect, it, vi } from "vitest";

vi.mock("../../auto-reply/tokens.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../auto-reply/tokens.js")>()),
  SILENT_REPLY_TOKEN: "QUIET_TOKEN",
}));

vi.mock("../../tts/tts.js", () => ({
  textToSpeech: vi.fn(),
}));

const { createTtsTool } = await import("./tts-tool.js");
const { textToSpeech } = await import("../../tts/tts.js");

describe("createTtsTool", () => {
  it("uses SILENT_REPLY_TOKEN in guidance text", () => {
    const tool = createTtsTool();

    expect(tool.description).toContain("QUIET_TOKEN");
    expect(tool.description).not.toContain("NO_REPLY");
  });

  it("stores audio delivery in details.media", async () => {
    vi.mocked(textToSpeech).mockResolvedValue({
      success: true,
      audioPath: "/tmp/reply.opus",
      provider: "test",
      voiceCompatible: true,
    });

    const tool = createTtsTool();
    const result = await tool.execute("call-1", { text: "hello" });

    expect(result).toMatchObject({
      content: [{ type: "text", text: "Generated audio reply." }],
      details: {
        audioPath: "/tmp/reply.opus",
        provider: "test",
        media: {
          mediaUrl: "/tmp/reply.opus",
          audioAsVoice: true,
        },
      },
    });
    expect(JSON.stringify(result.content)).not.toContain("MEDIA:");
  });
  it("tells the agent when a later provider of the Spoken replies list spoke, and when an own voice cannot", async () => {
    vi.mocked(textToSpeech).mockResolvedValueOnce({
      success: true,
      audioPath: "/tmp/reply.mp3",
      provider: "elevenlabs",
      notice: "Spoken on ElevenLabs, not on OpenAI (switched off).",
    });
    const spoken = await createTtsTool({ agentId: "narrator" }).execute("call-2", { text: "hello" });
    expect(textToSpeech).toHaveBeenLastCalledWith(expect.objectContaining({ agentId: "narrator" }));
    expect(JSON.stringify(spoken.content)).toContain("Spoken on ElevenLabs, not on OpenAI (switched off).");

    vi.mocked(textToSpeech).mockResolvedValueOnce({
      success: false,
      error: "TTS conversion failed: elevenlabs: not connected",
      notSpokenNotice: "This reply was not spoken: this agent's own voice is on ElevenLabs.",
    });
    const refused = await createTtsTool({ agentId: "narrator" }).execute("call-3", { text: "hello" });
    expect(JSON.stringify(refused.content)).toContain("This reply was not spoken");
  });
});
