import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  acquireRemoteMcpSession,
  closeAllRemoteMcpSessions,
  REMOTE_MCP_IDLE_MS,
  REMOTE_MCP_MAX_AGE_MS,
  REMOTE_MCP_RETRY_AFTER_FAILURE_MS,
  type RemoteMcpConnection,
  remoteMcpSessionKey,
} from "./mcp-remote-sessions.js";

/**
 * When a kept remote MCP session is reused, and when it closes: idle, max
 * age, a failed call, a changed entry. The connections are fakes; only their
 * close calls are watched.
 */

type FakeConnection = RemoteMcpConnection & { clientClose: ReturnType<typeof vi.fn> };

const opened: FakeConnection[] = [];

function fakeOpen(): Promise<RemoteMcpConnection> {
  const clientClose = vi.fn(async () => {});
  const connection: FakeConnection = {
    client: { close: clientClose } as unknown as Client,
    transport: { close: vi.fn(async () => {}) } as unknown as Transport,
    tools: [{ name: "my_agents", inputSchema: { type: "object" } }],
    prompts: [],
    clientClose,
  };
  opened.push(connection);
  return Promise.resolve(connection);
}

const KEY = remoteMcpSessionKey("meme", { url: "https://us.meme.example/owner/mcp" });

function acquire(key = KEY, open: () => Promise<RemoteMcpConnection> = fakeOpen) {
  return acquireRemoteMcpSession({ key, serverName: "meme", open });
}

beforeEach(() => {
  vi.useFakeTimers();
  opened.length = 0;
});

afterEach(async () => {
  await closeAllRemoteMcpSessions();
  vi.useRealTimers();
});

describe("a kept remote MCP session", () => {
  it("is reused by later runs, and runs that start together share one connect", async () => {
    const [first, second] = await Promise.all([acquire(), acquire()]);
    first?.release();
    second?.release();
    const third = await acquire();
    third?.release();
    expect(opened).toHaveLength(1);
    expect(third?.tools.map((tool) => tool.name)).toEqual(["my_agents"]);
  });

  it("closes ten minutes after its last run ends, never while a run holds it", async () => {
    const holding = await acquire();
    await vi.advanceTimersByTimeAsync(REMOTE_MCP_IDLE_MS * 3);
    expect(opened[0].clientClose).not.toHaveBeenCalled();

    holding?.release();
    await vi.advanceTimersByTimeAsync(REMOTE_MCP_IDLE_MS - 1_000);
    expect(opened[0].clientClose).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(opened[0].clientClose).toHaveBeenCalledOnce();

    (await acquire())?.release();
    expect(opened).toHaveLength(2);
  });

  it("is replaced at the first run after it turns an hour old, and the old one closes when its run ends", async () => {
    const startedAt = Date.now();
    // A run every five minutes keeps it from going idle.
    for (let minute = 0; minute < 60; minute += 5) {
      (await acquire())?.release();
      await vi.advanceTimersByTimeAsync(5 * 60_000);
    }
    expect(opened).toHaveLength(1);
    expect(Date.now() - startedAt).toBe(REMOTE_MCP_MAX_AGE_MS);

    const stillRunning = (await acquire())!;
    expect(opened).toHaveLength(2);
    expect(stillRunning.client).toBe(opened[1].client);
    expect(opened[0].clientClose).toHaveBeenCalledOnce();
    stillRunning.release();
  });

  it("that a run retires is not handed out again, and closes once that run ends", async () => {
    const failing = (await acquire())!;
    const other = (await acquire())!;
    failing.retire("a tool call failed");

    const next = (await acquire())!;
    expect(next.client).toBe(opened[1].client);

    failing.release();
    expect(opened[0].clientClose).not.toHaveBeenCalled();
    other.release();
    expect(opened[0].clientClose).toHaveBeenCalledOnce();
    next.release();
  });

  it("that failed to connect is not tried again for a minute, and every run waiting on it is told", async () => {
    const refused = Object.assign(new Error("refused"), { code: 401 });
    const open = vi.fn(async () => {
      throw refused;
    });
    const waits = await Promise.allSettled([acquire(KEY, open), acquire(KEY, open)]);
    expect(waits.map((wait) => wait.status)).toEqual(["rejected", "rejected"]);
    expect(open).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(REMOTE_MCP_RETRY_AFTER_FAILURE_MS - 1_000);
    expect(await acquire(KEY, open)).toBeNull();
    expect(open).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(1_000);
    (await acquire())?.release();
    expect(opened).toHaveLength(1);
  });

  it("is a different session once its entry or its destination changes", async () => {
    const entry = { url: "https://us.meme.example/owner/mcp", auth: "instance-signature", destination: "meme" };
    const destination = { origin: "https://us.meme.example", enabled: true };
    (await acquire(remoteMcpSessionKey("meme", entry, destination)))?.release();
    (await acquire(remoteMcpSessionKey("meme", entry, destination)))?.release();
    (await acquire(remoteMcpSessionKey("meme", entry, { ...destination, enabled: false })))?.release();
    (
      await acquire(remoteMcpSessionKey("meme", { ...entry, url: "https://us.meme.example/owner/mcp2" }, destination))
    )?.release();
    (await acquire(remoteMcpSessionKey("other", entry, destination)))?.release();
    expect(opened).toHaveLength(4);
  });
});
