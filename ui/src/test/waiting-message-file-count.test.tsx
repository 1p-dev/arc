/** @vitest-environment jsdom */

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueuedMessagesPanel } from "@/components/assistant-ui/thread/queued-messages";
import { buildOptimisticUserMessage, type QueuedChatMessagePreview } from "@/hooks/useChatSync";
import { appendAttachmentManifest, extractAttachmentManifest, type ChatAttachmentRef } from "@/lib/chat-attachment-store";
import { convertToThreadMessages } from "@/lib/message-converter";

const mocks = vi.hoisted(() => ({
  queuedMessages: [] as QueuedChatMessagePreview[],
  isCompacting: false,
  isQueuePaused: false,
  isRunning: true,
}));

vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({
    queuedMessages: mocks.queuedMessages,
    removeQueuedMessage: vi.fn(),
    moveQueuedMessage: vi.fn(),
    clearQueuedMessages: vi.fn(),
    isQueuePaused: mocks.isQueuePaused,
    pauseQueue: vi.fn(),
    resumeQueue: vi.fn(),
    editingQueuedId: null,
    startEditingQueued: vi.fn(),
  }),
  useChatIsCompacting: () => mocks.isCompacting,
}));

vi.mock("@/contexts/ChatModelContext", () => ({
  useChatModel: () => ({ revertQueuedModel: vi.fn() }),
}));

vi.mock("@assistant-ui/store", () => ({
  useAui: () => ({ composer: () => ({ getState: () => ({ text: "" }), setText: vi.fn() }) }),
  useAuiState: (select: (state: { thread: { isRunning: boolean } }) => unknown) =>
    select({ thread: { isRunning: mocks.isRunning } }),
}));

const PDF_REF: ChatAttachmentRef = {
  workspaceId: "ws-main",
  path: "attachments/brief.pdf",
  fileName: "brief.pdf",
  mimeType: "application/pdf",
  size: 4096,
};

const NOTES_REF: ChatAttachmentRef = {
  workspaceId: "ws-main",
  path: "attachments/notes.txt",
  fileName: "notes.txt",
  mimeType: "text/plain",
  size: 512,
};

const PHOTO_REF: ChatAttachmentRef = {
  workspaceId: "ws-main",
  path: "attachments/photo.png",
  fileName: "photo.png",
  mimeType: "image/png",
  size: 2048,
};

function queuedRowFromManifest(id: string, words: string, refs: ChatAttachmentRef[]): QueuedChatMessagePreview {
  const wireText = appendAttachmentManifest(words, refs);
  const extracted = extractAttachmentManifest(wireText);
  return {
    kind: "message",
    id,
    preview: buildOptimisticUserMessage(id, extracted.text, extracted.attachments),
    state: "queued",
    editable: true,
    cancellable: true,
  };
}

beforeEach(() => {
  mocks.queuedMessages = [];
  mocks.isCompacting = false;
  mocks.isQueuePaused = false;
  mocks.isRunning = true;
});

afterEach(() => {
  cleanup();
});

describe("waiting message file count with manifest attachments", () => {
  it("shows '1 file · Joins at the next step' for a waiting message carrying an ordinary PDF", () => {
    mocks.queuedMessages = [queuedRowFromManifest("row-pdf", "Please check the figures", [PDF_REF])];
    render(<QueuedMessagesPanel />);

    const label = screen.getByText("Joins at the next step");
    expect(label.parentElement).toHaveTextContent(/^1 file · Joins at the next step/);
  });

  it("shows '2 files · Joins at the next step' for two ordinary files", () => {
    mocks.queuedMessages = [queuedRowFromManifest("row-two", "Compare both documents", [PDF_REF, NOTES_REF])];
    render(<QueuedMessagesPanel />);

    const label = screen.getByText("Joins at the next step");
    expect(label.parentElement).toHaveTextContent(/^2 files · Joins at the next step/);
  });

  it("shows '2 files · Joins at the next step' for an ordinary file plus an uploaded picture", () => {
    mocks.queuedMessages = [queuedRowFromManifest("row-mixed", "Brief and screenshot", [PDF_REF, PHOTO_REF])];
    render(<QueuedMessagesPanel />);

    const label = screen.getByText("Joins at the next step");
    expect(label.parentElement).toHaveTextContent(/^2 files · Joins at the next step/);
  });

  it("shows '1 file · Joins at the next step' for a file-only waiting message", () => {
    mocks.queuedMessages = [queuedRowFromManifest("row-only-file", "", [PDF_REF])];
    render(<QueuedMessagesPanel />);

    expect(screen.getByText("Attachment-only message")).toBeInTheDocument();
    const label = screen.getByText("Joins at the next step");
    expect(label.parentElement).toHaveTextContent(/^1 file · Joins at the next step/);
  });
});

describe("optimistic user bubbles with workspace attachments", () => {
  it("keeps a workspace file card when no signed URL is present yet, and omits data-less images", () => {
    const optimistic = buildOptimisticUserMessage("opt-1", "See attached", [PDF_REF, PHOTO_REF]);
    const [converted] = convertToThreadMessages([optimistic]);
    const parts = converted?.content as unknown as Array<Record<string, unknown>>;

    expect(parts).toEqual([
      { type: "text", text: "See attached" },
      {
        type: "file",
        data: "",
        filename: "brief.pdf",
        mimeType: "application/pdf",
        workspaceId: "ws-main",
        path: "attachments/brief.pdf",
        size: 4096,
      },
    ]);
  });

  it("keeps the signed download URL on an ordinary file when one is already present", () => {
    const signedUrl = "https://example.test/files/brief.pdf?sig=abc";
    const optimistic = buildOptimisticUserMessage("opt-2", "See attached", [
      { ...PDF_REF, url: signedUrl },
    ]);
    const [converted] = convertToThreadMessages([optimistic]);
    const parts = converted?.content as unknown as Array<Record<string, unknown>>;

    expect(parts).toEqual([
      { type: "text", text: "See attached" },
      {
        type: "file",
        data: signedUrl,
        filename: "brief.pdf",
        mimeType: "application/pdf",
        workspaceId: "ws-main",
        path: "attachments/brief.pdf",
        size: 4096,
      },
    ]);
  });

  it("still drops an unreachable file block that has neither URL nor workspace reference", () => {
    const orphan = {
      role: "user",
      content: [{ type: "file", fileName: "missing.pdf", mimeType: "application/pdf" }],
      createdAt: new Date(),
    } as unknown as Parameters<typeof convertToThreadMessages>[0][number];

    expect(convertToThreadMessages([orphan])).toEqual([]);
  });

  it("keeps a message's text while dropping an unreachable file block beside it", () => {
    const mixed = {
      role: "user",
      content: [
        { type: "text", text: "Hello" },
        { type: "file", fileName: "missing.pdf", mimeType: "application/pdf" },
      ],
      createdAt: new Date(),
    } as unknown as Parameters<typeof convertToThreadMessages>[0][number];
    const [converted] = convertToThreadMessages([mixed]);

    expect(converted?.content).toBe("Hello");
  });
});
