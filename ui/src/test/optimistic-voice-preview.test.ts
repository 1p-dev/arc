import { describe, expect, it } from "vitest";
import { buildOptimisticUserMessage } from "@/hooks/useChatSync";
import { extractAudioParts } from "@/components/assistant-ui/thread/message-helpers";

type Block = { type?: string; url?: unknown };

function blocksOf(message: { content: unknown }): Block[] {
  return Array.isArray(message.content) ? (message.content as Block[]) : [];
}

describe("optimistic voice-note preview", () => {
  it("reserves a player frame while the recording is still uploading", () => {
    // Before the send prepares it, a recording has no signed URL and no inline
    // bytes -- the blob is in IndexedDB. Without a reserved frame the bubble
    // renders completely empty and then pops a player in later.
    const message = buildOptimisticUserMessage("pending-1", "", [{
      mimeType: "audio/webm;codecs=opus",
      fileName: "recording.webm",
      localVoiceJobId: "job-1",
      origin: "voice-recorder",
    }]);

    const audio = blocksOf(message).filter((b) => b.type === "audio");
    expect(audio).toHaveLength(1);
    expect(audio[0]?.url).toBe("");
  });

  it("keeps the reserved frame visible to the audio extractor", () => {
    // extractAudioParts drops any part whose url is not a string, so an
    // undefined url would silently remove the pending player again.
    const message = buildOptimisticUserMessage("pending-2", "", [{
      mimeType: "audio/webm",
      fileName: "recording.webm",
      localVoiceJobId: "job-2",
      origin: "voice-recorder",
    }]);

    const urls = extractAudioParts(blocksOf(message) as Array<{ type?: string; url?: string }>);
    expect(urls).toEqual([""]);
  });

  it("uses the real URL once the upload has produced one", () => {
    const message = buildOptimisticUserMessage("pending-3", "", [{
      mimeType: "audio/webm",
      fileName: "recording.webm",
      workspaceId: "workspace-test",
      path: "attachments/recording.webm",
      url: "https://gateway.test/file/recording.webm",
      origin: "voice-recorder",
    }]);

    const audio = blocksOf(message).filter((b) => b.type === "audio");
    expect(audio).toHaveLength(1);
    expect(audio[0]?.url).toBe("https://gateway.test/file/recording.webm");
  });
});
