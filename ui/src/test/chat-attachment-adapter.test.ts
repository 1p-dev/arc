/** @vitest-environment jsdom */
import { describe, expect, it, vi } from "vitest";
import { ChatAttachmentAdapter } from "@/lib/chat-attachment-adapter";

describe("ChatAttachmentAdapter", () => {
  it("accepts and completes a paperclip .webm audio file without losing its File", async () => {
    const adapter = new ChatAttachmentAdapter();
    const webm = new File(["opus-bytes"], "tone.webm", { type: "audio/webm" });

    const pending = await adapter.add({ file: webm });
    expect(pending).toMatchObject({
      type: "file",
      name: "tone.webm",
      contentType: "audio/webm",
      file: webm,
      status: { type: "requires-action", reason: "composer-send" },
    });

    const completed = await adapter.send(pending);
    expect(completed).toMatchObject({
      type: "file",
      name: "tone.webm",
      contentType: "audio/webm",
      file: webm,
      status: { type: "complete" },
      content: [],
    });
  });

  it("does not reject send when image preview encoding fails, so the composer draft is never silently dropped", async () => {
    const adapter = new ChatAttachmentAdapter();
    const brokenPng = new File(["not-a-real-png"], "broken.png", { type: "image/png" });
    const pending = await adapter.add({ file: brokenPng });

    const readAsDataURLSpy = vi.spyOn(FileReader.prototype, "readAsDataURL").mockImplementation(function (this: FileReader) {
      queueMicrotask(() => {
        this.onerror?.(new ProgressEvent("error") as ProgressEvent<FileReader>);
      });
    });

    try {
      // BaseComposerRuntimeCore.send() empties the composer before awaiting
      // adapter.send(). A rejection here drops the message before AgentRuntimeProvider.onNew
      // can either upload the real File or restore the draft.
      const completed = await adapter.send(pending);
      expect(completed).toMatchObject({
        type: "image",
        name: "broken.png",
        file: brokenPng,
        status: { type: "complete" },
        content: [],
      });
    } finally {
      readAsDataURLSpy.mockRestore();
    }
  });
});
