import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import { rawDataToString } from "../infra/ws.js";
import {
  startVisualBrowserPageWatcher,
  type VisualBrowserPageWatcher,
} from "./visual-browser-page-watcher.js";

type TargetInfo = {
  targetId: string;
  type: string;
};

type MockCdpServer = {
  cdpUrl: string;
  connections: () => number;
  emit: (method: string, params: Record<string, unknown>) => void;
  getTargetsCalls: () => number;
  setTargets: (targetInfos: TargetInfo[]) => void;
  closeSocket: () => void;
  close: () => Promise<void>;
};

async function startMockCdpServer(initialTargets: TargetInfo[]): Promise<MockCdpServer> {
  let targetInfos = initialTargets;
  let getTargetsCalls = 0;
  let connections = 0;
  let activeSocket: WebSocket | undefined;
  const server = createServer((req, res) => {
    if (req.url === "/json/version") {
      const address = server.address() as AddressInfo;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          webSocketDebuggerUrl: `ws://127.0.0.1:${address.port}/devtools/browser/test`,
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    if (req.url !== "/devtools/browser/test") {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });
  wss.on("connection", (socket) => {
    connections += 1;
    activeSocket = socket;
    socket.on("message", (data) => {
      const command = JSON.parse(rawDataToString(data)) as {
        id: number;
        method: string;
        params?: Record<string, unknown>;
      };
      if (command.method === "Target.setDiscoverTargets") {
        expect(command.params).toEqual({ discover: true });
        socket.send(JSON.stringify({ id: command.id, result: {} }));
      } else if (command.method === "Target.getTargets") {
        getTargetsCalls += 1;
        socket.send(JSON.stringify({ id: command.id, result: { targetInfos } }));
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.listen(0, "127.0.0.1", resolve);
    server.once("error", reject);
  });
  const address = server.address() as AddressInfo;

  return {
    cdpUrl: `http://127.0.0.1:${address.port}`,
    connections: () => connections,
    emit: (method, params) => activeSocket?.send(JSON.stringify({ method, params })),
    getTargetsCalls: () => getTargetsCalls,
    setTargets: (nextTargetInfos) => {
      targetInfos = nextTargetInfos;
    },
    closeSocket: () => activeSocket?.close(),
    close: async () => {
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("visual browser page watcher", () => {
  const watchers: VisualBrowserPageWatcher[] = [];
  const servers: MockCdpServer[] = [];

  const startWatcher = async (server: MockCdpServer, onLastPageClosed: () => void) => {
    const watcher = await startVisualBrowserPageWatcher({
      cdpUrl: server.cdpUrl,
      onLastPageClosed,
    });
    watchers.push(watcher);
    return watcher;
  };

  afterEach(async () => {
    for (const watcher of watchers.splice(0)) {
      watcher.dispose();
    }
    for (const server of servers.splice(0)) {
      await server.close();
    }
  });

  it("confirms zero pages after a known page is destroyed", async () => {
    const server = await startMockCdpServer([
      { targetId: "page-1", type: "page" },
      { targetId: "worker-1", type: "service_worker" },
    ]);
    servers.push(server);
    const onLastPageClosed = vi.fn();
    await startWatcher(server, onLastPageClosed);

    server.emit("Target.targetDestroyed", { targetId: "worker-1" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(server.getTargetsCalls()).toBe(1);
    expect(onLastPageClosed).not.toHaveBeenCalled();

    server.setTargets([{ targetId: "worker-1", type: "service_worker" }]);
    server.emit("Target.targetDestroyed", { targetId: "page-1" });
    await vi.waitFor(() => expect(onLastPageClosed).toHaveBeenCalledOnce());
    expect(server.getTargetsCalls()).toBe(2);

    server.emit("Target.targetDestroyed", { targetId: "page-1" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(server.getTargetsCalls()).toBe(2);
    expect(onLastPageClosed).toHaveBeenCalledOnce();
  });

  it("tracks page types from target creation and info changes", async () => {
    const server = await startMockCdpServer([{ targetId: "page-1", type: "page" }]);
    servers.push(server);
    const onLastPageClosed = vi.fn();
    await startWatcher(server, onLastPageClosed);

    server.emit("Target.targetCreated", {
      targetInfo: { targetId: "promoted", type: "service_worker" },
    });
    server.emit("Target.targetInfoChanged", {
      targetInfo: { targetId: "promoted", type: "page" },
    });
    server.setTargets([{ targetId: "promoted", type: "page" }]);
    server.emit("Target.targetDestroyed", { targetId: "page-1" });
    await vi.waitFor(() => expect(server.getTargetsCalls()).toBe(2));
    expect(onLastPageClosed).not.toHaveBeenCalled();

    server.setTargets([]);
    server.emit("Target.targetDestroyed", { targetId: "promoted" });
    await vi.waitFor(() => expect(onLastPageClosed).toHaveBeenCalledOnce());
    expect(server.getTargetsCalls()).toBe(3);
  });

  it("debounces page destruction and cancels confirmation on dispose", async () => {
    const server = await startMockCdpServer([
      { targetId: "page-1", type: "page" },
      { targetId: "page-2", type: "page" },
    ]);
    servers.push(server);
    const onLastPageClosed = vi.fn();
    const watcher = await startWatcher(server, onLastPageClosed);

    server.setTargets([]);
    server.emit("Target.targetDestroyed", { targetId: "page-1" });
    server.emit("Target.targetDestroyed", { targetId: "page-2" });
    await vi.waitFor(() => expect(onLastPageClosed).toHaveBeenCalledOnce());
    expect(server.getTargetsCalls()).toBe(2);

    server.emit("Target.targetCreated", {
      targetInfo: { targetId: "page-3", type: "page" },
    });
    server.emit("Target.targetDestroyed", { targetId: "page-3" });
    watcher.dispose();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(server.getTargetsCalls()).toBe(2);
    expect(onLastPageClosed).toHaveBeenCalledOnce();
  });

  it("does not report zero when a replacement page appears during the debounce", async () => {
    const server = await startMockCdpServer([{ targetId: "page-1", type: "page" }]);
    servers.push(server);
    const onLastPageClosed = vi.fn();
    await startWatcher(server, onLastPageClosed);

    server.setTargets([{ targetId: "page-2", type: "page" }]);
    server.emit("Target.targetDestroyed", { targetId: "page-1" });
    server.emit("Target.targetCreated", {
      targetInfo: { targetId: "page-2", type: "page" },
    });
    await vi.waitFor(() => expect(server.getTargetsCalls()).toBe(2));

    expect(onLastPageClosed).not.toHaveBeenCalled();
  });

  it("stops quietly without reconnecting when the CDP socket closes", async () => {
    const server = await startMockCdpServer([{ targetId: "page-1", type: "page" }]);
    servers.push(server);
    const onLastPageClosed = vi.fn();
    await startWatcher(server, onLastPageClosed);

    server.closeSocket();
    await new Promise((resolve) => setTimeout(resolve, 75));

    expect(server.connections()).toBe(1);
    expect(onLastPageClosed).not.toHaveBeenCalled();
  });
});
