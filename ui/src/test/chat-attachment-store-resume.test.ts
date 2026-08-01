import { afterEach, describe, expect, it, vi } from "vitest";

import type { GatewayClient } from "@/gateway/client";
import {
  uploadChatAttachment,
  type ChatAttachmentUploadCheckpoint,
} from "@/lib/chat-attachment-store";

const findWorkspace = vi.hoisted(() => vi.fn());

vi.mock("@/gateway/workspaceLookup", () => ({ findWorkspace }));

function gateway(): GatewayClient {
  return {
    httpBaseUrl: "https://gateway.test",
    token: "test-token",
    onStatus: vi.fn(() => () => {}),
  } as unknown as GatewayClient;
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("resumable chat attachment uploads", () => {
  it("accepts a durable completion receipt without uploading the Blob again", async () => {
    findWorkspace.mockResolvedValue({ id: "workspace-complete" });
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => jsonResponse({
      uploadId: "upload-complete",
      receivedBytes: 5,
      totalBytes: 5,
      completed: true,
      size: 5,
    }));
    vi.stubGlobal("fetch", fetchMock);
    const checkpoints: ChatAttachmentUploadCheckpoint[] = [];

    const result = await uploadChatAttachment(gateway(), "resume-complete-agent", {
      fileName: "voice.webm",
      mimeType: "audio/webm",
      file: new Blob(["voice"], { type: "audio/webm" }),
      checkpoint: {
        uploadId: "upload-complete",
        workspaceId: "workspace-complete",
        path: "attachments/2026/aug/01/voice.webm",
        receivedBytes: 0,
        totalBytes: 5,
      },
      onCheckpoint: (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("/workspace-upload/status");
    expect(result).toEqual({
      workspaceId: "workspace-complete",
      path: "attachments/2026/aug/01/voice.webm",
      fileName: "voice.webm",
      mimeType: "audio/webm",
      size: 5,
    });
    expect(checkpoints).toEqual([
      expect.objectContaining({
        uploadId: "upload-complete",
        receivedBytes: 5,
        completed: true,
      }),
    ]);
  });

  it("continues a partial upload from the server-acknowledged byte", async () => {
    findWorkspace.mockResolvedValue({ id: "workspace-partial" });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/workspace-upload/status")) {
        return jsonResponse({
          uploadId: "upload-partial",
          receivedBytes: 2,
          totalBytes: 5,
          completed: false,
        });
      }
      if (url.includes("/workspace-upload/complete") && init?.method === "POST") {
        return jsonResponse({ size: 5 });
      }
      throw new Error(`Unexpected fetch: ${init?.method ?? "GET"} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const uploadedChunks: Blob[] = [];
    class SuccessfulUploadRequest {
      status = 0;
      responseText = "";
      upload: { onprogress: ((event: ProgressEvent) => void) | null } = { onprogress: null };
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      onload: (() => void) | null = null;

      open() {}
      setRequestHeader() {}
      abort() {
        this.onabort?.();
      }
      send(body: Blob) {
        uploadedChunks.push(body);
        queueMicrotask(() => {
          this.upload.onprogress?.({
            lengthComputable: true,
            loaded: body.size,
            total: body.size,
          } as ProgressEvent);
          this.status = 200;
          this.responseText = JSON.stringify({
            uploadId: "upload-partial",
            receivedBytes: 5,
            totalBytes: 5,
            done: true,
          });
          this.onload?.();
        });
      }
    }
    vi.stubGlobal("XMLHttpRequest", SuccessfulUploadRequest);
    const checkpoints: ChatAttachmentUploadCheckpoint[] = [];

    const result = await uploadChatAttachment(gateway(), "resume-partial-agent", {
      fileName: "voice.webm",
      mimeType: "audio/webm",
      file: new Blob(["voice"], { type: "audio/webm" }),
      checkpoint: {
        uploadId: "upload-partial",
        workspaceId: "workspace-partial",
        path: "attachments/2026/aug/01/voice.webm",
        receivedBytes: 1,
        totalBytes: 5,
      },
      onCheckpoint: (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });

    expect(uploadedChunks).toHaveLength(1);
    expect(uploadedChunks[0]?.size).toBe(3);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.size).toBe(5);
    expect(checkpoints.map((checkpoint) => ({
      receivedBytes: checkpoint.receivedBytes,
      completed: checkpoint.completed,
    }))).toEqual([
      { receivedBytes: 2, completed: false },
      { receivedBytes: 5, completed: undefined },
      { receivedBytes: 5, completed: true },
    ]);
  });
});
