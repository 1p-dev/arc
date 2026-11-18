/**
 * The gateway's content host answers agent-made pages and nothing else
 * (1p-dev/arc#61): a request on it never reaches the UI, the API, a plugin
 * route or a WebSocket, while the same paths on the UI's host behave as before.
 */
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CONTENT_URL_ENV_NAME, setContentHostHandler } from "./content-origin.js";
import { attachGatewayUpgradeHandler } from "./server-http.js";
import {
  AUTH_NONE,
  createRequest,
  createResponse,
  dispatchRequest,
  withGatewayServer,
} from "./server-http.test-harness.js";

const CONTENT_HOST = "pages.example";
const UI_HOST = "tenant.example";

afterEach(() => {
  vi.unstubAllEnvs();
  setContentHostHandler(undefined);
});

function contentAddress() {
  vi.stubEnv(CONTENT_URL_ENV_NAME, `https://${CONTENT_HOST}`);
  vi.stubEnv("PLAYER_ONE_PUBLIC_URL", `https://${UI_HOST}`);
}

describe("the gateway's content host", () => {
  it("hands /__files__/ to the content handler and answers every other path 404, before any plugin route sees it", async () => {
    contentAddress();
    const pageHandler = vi.fn(async (_req: IncomingMessage, res: ServerResponse) => {
      res.statusCode = 200;
      res.end("page");
    });
    setContentHostHandler(pageHandler);
    const handlePluginRequest = vi.fn(async (_req: IncomingMessage, res: ServerResponse) => {
      res.statusCode = 200;
      res.end("a plugin answered");
      return true;
    });
    await withGatewayServer({
      prefix: "content-host",
      resolvedAuth: AUTH_NONE,
      overrides: { handlePluginRequest },
      run: async (server) => {
        const page = createResponse();
        await dispatchRequest(server, createRequest({ path: "/__files__/abc/", host: CONTENT_HOST }), page.res);
        expect(page.getBody()).toBe("page");

        for (const path of [
          "/",
          "/api/sessions",
          "/__jobs__/workspace-file",
          "/__files__/../api/x",
          "/hooks/wake",
          "/v1/models",
        ]) {
          const res = createResponse();
          await dispatchRequest(server, createRequest({ path, host: CONTENT_HOST }), res.res);
          expect(res.res.statusCode, path).toBe(404);
        }
        expect(handlePluginRequest).not.toHaveBeenCalled();
        expect(pageHandler).toHaveBeenCalledTimes(1);

        // The UI's host is untouched: the same path reaches the plugin routes as before.
        const ui = createResponse();
        await dispatchRequest(server, createRequest({ path: "/api/sessions", host: UI_HOST }), ui.res);
        expect(ui.getBody()).toBe("a plugin answered");
      },
    });
  });

  it("is an ordinary host when no content address is set", async () => {
    const handlePluginRequest = vi.fn(async (_req: IncomingMessage, res: ServerResponse) => {
      res.end("a plugin answered");
      return true;
    });
    await withGatewayServer({
      prefix: "content-host-unset",
      resolvedAuth: AUTH_NONE,
      overrides: { handlePluginRequest },
      run: async (server) => {
        const res = createResponse();
        await dispatchRequest(server, createRequest({ path: "/api/sessions", host: CONTENT_HOST }), res.res);
        expect(res.getBody()).toBe("a plugin answered");
      },
    });
  });

  it("opens no WebSocket on the content host, and still upgrades on the UI's host", async () => {
    contentAddress();
    const httpServer = new EventEmitter();
    const handleUpgrade = vi.fn();
    attachGatewayUpgradeHandler({
      httpServer: httpServer as never,
      wss: { handleUpgrade, emit: vi.fn() } as never,
      canvasHost: null,
      clients: new Set(),
      resolvedAuth: AUTH_NONE,
    });
    const socket = () => ({ end: vi.fn(), destroy: vi.fn(), write: vi.fn() });

    const refused = socket();
    httpServer.emit("upgrade", createRequest({ path: "/", host: CONTENT_HOST }), refused, Buffer.alloc(0));
    await new Promise((resolve) => setImmediate(resolve));
    expect(refused.end).toHaveBeenCalledWith(expect.stringMatching(/^HTTP\/1\.1 404 /));
    expect(handleUpgrade).not.toHaveBeenCalled();

    httpServer.emit("upgrade", createRequest({ path: "/", host: UI_HOST }), socket(), Buffer.alloc(0));
    await new Promise((resolve) => setImmediate(resolve));
    expect(handleUpgrade).toHaveBeenCalledTimes(1);
  });
});
