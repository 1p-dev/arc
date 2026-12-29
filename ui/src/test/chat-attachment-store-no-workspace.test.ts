import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { GatewayClient } from "@/gateway/client";
import { describeChatAttachmentUploadError, uploadChatAttachment } from "@/lib/chat-attachment-store";

const findWorkspace = vi.hoisted(() => vi.fn());

vi.mock("@/gateway/workspaceLookup", () => ({ findWorkspace }));

const gateway = {
  httpBaseUrl: "https://gateway.test",
  token: "test-token",
  onStatus: vi.fn(() => () => {}),
} as unknown as GatewayClient;

const NO_WORKSPACE =
  "The file wasn't sent: this agent has no workspace to keep files in. To set it up again, choose Restart runtime in Admin > Runtime.";

/** The workspaces the runtime has; an upload to any other is answered as it answers for a deleted one. */
let workspaces: Set<string>;
let startedIn: string[];

beforeEach(() => {
  vi.useFakeTimers();
  findWorkspace.mockReset();
  workspaces = new Set();
  startedIn = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).includes("/workspace-upload/start")) return Response.json({ size: 0 });
    const { workspaceId } = JSON.parse(String(init?.body)) as { workspaceId: string };
    startedIn.push(workspaceId);
    return workspaces.has(workspaceId)
      ? Response.json({ uploadId: "upload-1", receivedBytes: 0, totalBytes: 0 })
      : Response.json({ error: "not_found", message: "Workspace not found" }, { status: 404 });
  }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function justStarted(): GatewayClient {
  return { ...gateway, snapshot: { bootedAtMs: Date.now() - 5_000 } } as unknown as GatewayClient;
}

/** The stored file, or what the person is told. Each test names its own agent: the page remembers workspaces. */
function send(agentId: string, signal?: AbortSignal, runtime = gateway) {
  return uploadChatAttachment(runtime, agentId, { fileName: "notes.txt", file: new Blob([]), signal }).catch(
    (error: unknown) => (error instanceof Error && error.name === "AbortError" ? "cancelled" : describeChatAttachmentUploadError(error)),
  );
}

describe("a file for an agent without a workspace", () => {
  it("is not sent, and the person is told what to do, once a second look finds none either", async () => {
    findWorkspace.mockResolvedValue(null);

    const outcome = send("agent-none");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(findWorkspace).toHaveBeenCalledTimes(1);
    await vi.runAllTimersAsync();

    expect(await outcome).toBe(NO_WORKSPACE);
    expect(findWorkspace).toHaveBeenCalledTimes(2);
    expect(startedIn).toEqual([]);
  });

  it("is sent when the workspace is there on the second look, as while the runtime starts", async () => {
    workspaces.add("ws-late");
    findWorkspace.mockResolvedValueOnce(null).mockResolvedValue({ id: "ws-late" });

    const outcome = send("agent-late");
    await vi.runAllTimersAsync();

    expect(await outcome).toMatchObject({ workspaceId: "ws-late", fileName: "notes.txt" });
  });

  it("is still sent when the workspace takes a while, right after a restart", async () => {
    workspaces.add("ws-slow");
    for (let look = 0; look < 5; look += 1) findWorkspace.mockResolvedValueOnce(null);
    findWorkspace.mockResolvedValue({ id: "ws-slow" });

    const outcome = send("agent-slow", undefined, justStarted());
    await vi.runAllTimersAsync();

    expect(await outcome).toMatchObject({ workspaceId: "ws-slow" });
  });

  it("gives up after half a minute, right after a restart too", async () => {
    findWorkspace.mockResolvedValue(null);

    const outcome = send("agent-none-restarted", undefined, justStarted());
    await vi.advanceTimersByTimeAsync(30_000);

    expect(await outcome).toBe(NO_WORKSPACE);
    expect(findWorkspace).toHaveBeenCalledTimes(11);
  });

  it("stops waiting for the second look when the person cancels", async () => {
    findWorkspace.mockResolvedValue(null);
    const cancel = new AbortController();

    const outcome = send("agent-cancelled", cancel.signal);
    await vi.advanceTimersByTimeAsync(1_000);
    cancel.abort();
    await vi.runAllTimersAsync();

    expect(await outcome).toBe("cancelled");
    expect(findWorkspace).toHaveBeenCalledTimes(1);
  });
});

describe("a workspace deleted while the page is open", () => {
  it("is looked up again, and the file goes to the one the agent has now", async () => {
    workspaces.add("ws-old");
    findWorkspace.mockResolvedValueOnce({ id: "ws-old" }).mockResolvedValue({ id: "ws-new" });
    await send("agent-moved");

    workspaces = new Set(["ws-new"]);

    expect(await send("agent-moved")).toMatchObject({ workspaceId: "ws-new" });
    expect(startedIn).toEqual(["ws-old", "ws-old", "ws-new"]);
  });

  it("gives the same sentence when the agent has none now", async () => {
    workspaces.add("ws-old");
    findWorkspace.mockResolvedValueOnce({ id: "ws-old" }).mockResolvedValue(null);
    await send("agent-lost");
    workspaces.clear();

    const outcome = send("agent-lost");
    await vi.runAllTimersAsync();

    expect(await outcome).toBe(NO_WORKSPACE);
  });

  it("tries only once more when the runtime keeps saying that it is gone", async () => {
    findWorkspace.mockResolvedValue({ id: "ws-odd" });

    expect(await send("agent-odd")).toBe("Workspace not found");
    expect(startedIn).toEqual(["ws-odd", "ws-odd"]);
  });
});
