import fs from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import { transcribeAudioAttachments } from "./agent-audio-transcription.js";

describe("transcribeAudioAttachments", () => {
  it("uses the shared media transcriber, preserves order, and removes temp files", async () => {
    const seenPaths: string[] = [];
    const transcribeFile = vi.fn(
      async (params: {
        filePath: string;
        cfg: OpenClawConfig;
        agentDir?: string;
        mime?: string;
        provider: string;
        model?: string;
      }) => {
        seenPaths.push(params.filePath);
        const bytes = await fs.readFile(params.filePath, "utf8");
        return { text: bytes === "first clip" ? "First words." : "Second words." };
      },
    );
    const cfg = {} as OpenClawConfig;

    const result = await transcribeAudioAttachments({
      message: "<chat-attachments>[]</chat-attachments>",
      attachments: [
        {
          content: Buffer.from("first clip").toString("base64"),
          mimeType: "audio/webm",
          fileName: "first.webm",
        },
        {
          content: Buffer.from("image").toString("base64"),
          mimeType: "image/png",
          fileName: "image.png",
        },
        {
          content: Buffer.from("second clip").toString("base64"),
          mimeType: "audio/mp4",
          fileName: "second.m4a",
        },
      ],
      cfg,
      agentDir: "C:/state/agents/main/agent",
      transcribeFile,
    });

    expect(transcribeFile).toHaveBeenCalledTimes(2);
    expect(transcribeFile).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        cfg,
        agentDir: "C:/state/agents/main/agent",
        mime: "audio/webm",
        provider: "groq",
        model: "whisper-large-v3-turbo",
      }),
    );
    expect(transcribeFile).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        cfg,
        agentDir: "C:/state/agents/main/agent",
        mime: "audio/mp4",
        provider: "groq",
        model: "whisper-large-v3-turbo",
      }),
    );
    expect(result.message).toBe(
      "First words.\n\nSecond words.\n\n<chat-attachments>[]</chat-attachments>",
    );
    expect(result.nonAudioAttachments).toEqual([
      expect.objectContaining({ mimeType: "image/png", fileName: "image.png" }),
    ]);
    for (const filePath of seenPaths) {
      await expect(fs.access(filePath)).rejects.toThrow();
    }
  });

  it("removes the legacy audio placeholder when a transcript succeeds", async () => {
    const result = await transcribeAudioAttachments({
      message: "[Audio message]",
      attachments: [
        {
          content: Buffer.from("clip").toString("base64"),
          mimeType: "audio/webm",
          fileName: "clip.webm",
        },
      ],
      cfg: {} as OpenClawConfig,
      agentDir: "C:/state/agents/main/agent",
      transcribeFile: async () => ({ text: "Spoken request." }),
    });

    expect(result.message).toBe("Spoken request.");
  });

  it("reports a failed voice transcription instead of sending the placeholder to the agent", async () => {
    const result = await transcribeAudioAttachments({
      message: "[Audio message]",
      attachments: [
        {
          content: Buffer.from("clip").toString("base64"),
          mimeType: "audio/webm",
          fileName: "clip.webm",
        },
      ],
      cfg: {} as OpenClawConfig,
      agentDir: "C:/state/agents/main/agent",
      transcribeFile: async () => {
        throw new Error("missing Groq credential");
      },
    });

    expect(result).toEqual({
      message: "[Audio message]",
      nonAudioAttachments: [],
      voiceTranscriptionFailed: true,
    });
  });
});
