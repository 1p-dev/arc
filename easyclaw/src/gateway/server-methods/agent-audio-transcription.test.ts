import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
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

describe("transcribeAudioAttachments workspace references", () => {
  it("decodes a recording from its workspace path without copying it", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "voice-ref-"));
    try {
      const relative = "attachments/2026/aug/10/recording.webm";
      const filePath = path.join(root, ...relative.split("/"));
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, "spoken words");
      const size = (await fs.stat(filePath)).size;

      let transcribedFrom: string | undefined;
      const result = await transcribeAudioAttachments({
        message: "",
        attachments: [{
          mimeType: "audio/webm",
          fileName: "recording.webm",
          workspaceId: "workspace-test",
          path: relative,
          size,
        }],
        cfg: {} as OpenClawConfig,
        workspaceRoot: root,
        transcribeFile: async ({ filePath: seen }) => {
          transcribedFrom = seen;
          return { text: "Steer the run." };
        },
      });

      // Read in place: the transcriber sees the workspace file itself, not a
      // temp copy, because the bytes never travelled through the request.
      expect(transcribedFrom).toBe(await fs.realpath(filePath));
      expect(result.message).toBe("Steer the run.");
      expect(result.voiceTranscriptionFailed).toBeUndefined();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("passes a reference through untouched when no workspace root is known", async () => {
    const transcribeFile = vi.fn(async () => ({ text: "should not run" }));
    const attachment = {
      mimeType: "audio/webm",
      fileName: "recording.webm",
      workspaceId: "workspace-test",
      path: "attachments/recording.webm",
      size: 12,
    };

    const result = await transcribeAudioAttachments({
      message: "keep me",
      attachments: [attachment],
      cfg: {} as OpenClawConfig,
      transcribeFile,
    });

    expect(transcribeFile).not.toHaveBeenCalled();
    expect(result.message).toBe("keep me");
    expect(result.nonAudioAttachments).toEqual([attachment]);
  });
});

describe("transcribeAudioAttachments raw RPC shape", () => {
  it("decodes a reference recording that chat attachment normalisation would drop", async () => {
    // Regression: the normaliser keeps only `content` and filters out anything
    // without it, so a steered voice note reached the agent as a silent file.
    // The transcriber must be fed the raw attachments, which keep the
    // reference fields.
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "voice-raw-"));
    try {
      const relative = "attachments/steered.webm";
      const filePath = path.join(root, ...relative.split("/"));
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, "mid turn words");

      const result = await transcribeAudioAttachments({
        message: "<chat-attachments>[]</chat-attachments>",
        attachments: [{
          type: "audio",
          mimeType: "audio/webm",
          fileName: "steered.webm",
          workspaceId: "workspace-test",
          path: relative,
          size: (await fs.stat(filePath)).size,
        }],
        cfg: {} as OpenClawConfig,
        workspaceRoot: root,
        transcribeFile: async () => ({ text: "Stop and look at this." }),
      });

      expect(result.message).toContain("Stop and look at this.");
      expect(result.voiceTranscriptionFailed).toBeUndefined();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
