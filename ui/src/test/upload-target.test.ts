/**
 * The chunked upload behind chat attachments also carries backup parts: with a
 * `backup-import` target it starts the session with the import id and the
 * part's canonical name (the upload allow-list checks both), sends the same
 * 8 MiB resumable chunks, and completes the same way.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "@/gateway/client";
import { uploadWorkspaceFileHttp, type UploadCheckpoint } from "@/lib/chat-attachment-store";

function gateway(): GatewayClient {
  return { httpBaseUrl: "https://gateway.test", token: "test-token", onStatus: vi.fn(() => () => {}) } as unknown as GatewayClient;
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("uploadWorkspaceFileHttp with a backup target", () => {
  it("starts with the import id and the canonical part name, then chunks and completes", async () => {
    const bodies: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        bodies.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
        if (url.endsWith("/workspace-upload/start")) return jsonResponse({ uploadId: "up1", receivedBytes: 0, totalBytes: 5 });
        if (url.endsWith("/workspace-upload/complete")) return jsonResponse({ size: 5 });
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );
    const sent: Blob[] = [];
    class UploadRequest {
      status = 0;
      responseText = "";
      upload: { onprogress: ((event: ProgressEvent) => void) | null } = { onprogress: null };
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      onload: (() => void) | null = null;
      url = "";
      open(_method: string, url: string) {
        this.url = url;
      }
      setRequestHeader() {}
      abort() {
        this.onabort?.();
      }
      send(body: Blob) {
        sent.push(body);
        queueMicrotask(() => {
          this.status = 200;
          this.responseText = JSON.stringify({ uploadId: "up1", receivedBytes: 5, totalBytes: 5, done: true });
          this.onload?.();
        });
      }
    }
    vi.stubGlobal("XMLHttpRequest", UploadRequest);
    const checkpoints: UploadCheckpoint[] = [];

    await uploadWorkspaceFileHttp(gateway(), {
      target: { type: "backup-import", importId: "imp1", filename: "export-abc-part-001.zip" },
      file: new Blob(["hello"]),
      onCheckpoint: (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });

    expect(bodies[0]).toEqual({
      url: "https://gateway.test/__jobs__/workspace-upload/start",
      body: { totalBytes: 5, target: { type: "backup-import", importId: "imp1", filename: "export-abc-part-001.zip" } },
    });
    expect(bodies[0].body).not.toHaveProperty("workspaceId");
    expect(sent).toHaveLength(1);
    expect(bodies.at(-1)).toEqual({ url: "https://gateway.test/__jobs__/workspace-upload/complete", body: { uploadId: "up1" } });
    expect(checkpoints.at(-1)).toMatchObject({ uploadId: "up1", receivedBytes: 5, totalBytes: 5, completed: true });
    expect(checkpoints.every((checkpoint) => !("workspaceId" in checkpoint))).toBe(true);
  });
});
