import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGatewayPluginRequestHandler } from "../gateway/server/plugins-http.js";
/**
 * Core HTTP routes ride AFTER the active registry's routes (plugin-migration
 * chunk 23, ruling R1). Pinned: a core route serves through the plugins-http
 * dispatcher; a plugin-registered route on the same path wins for as long as
 * it exists (the migration-window rule); and the core list needs no replay --
 * it lives beside the registry, not on it, so an activating rebuild cannot
 * clear it.
 */
import { textFromUnknown } from "../shared/unknown-text.js";
import { clearCoreHttpRoutesForTest, registerCoreHttpRoute } from "./core-registrations.js";
import type { PluginRegistry } from "./registry.js";

function fakeReqRes(path: string): { req: IncomingMessage; res: ServerResponse; sent: () => string } {
  let body = "";
  const req = { url: path, headers: {}, method: "GET" } as unknown as IncomingMessage;
  const res = {
    headersSent: false,
    statusCode: 0,
    setHeader: vi.fn(),
    end: (chunk?: unknown) => {
      body = textFromUnknown(chunk ?? "");
    },
  } as unknown as ServerResponse;
  return { req, res, sent: () => body };
}

function registryWith(routes: PluginRegistry["httpRoutes"]): PluginRegistry {
  return { httpRoutes: routes, plugins: [] } as unknown as PluginRegistry;
}

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;

afterEach(() => {
  clearCoreHttpRoutesForTest();
});

describe("core HTTP routes through the plugins-http dispatcher", () => {
  it("serves a core route when no plugin route claims the path", async () => {
    registerCoreHttpRoute({
      path: "/__core_probe__",
      auth: "plugin",
      handler: async (_req, res) => {
        res.end("core");
      },
    });
    const handler = createGatewayPluginRequestHandler({ registry: registryWith([]), log });
    const { req, res, sent } = fakeReqRes("/__core_probe__");
    await expect(handler(req, res)).resolves.toBe(true);
    expect(sent()).toBe("core");
  });

  it("lets a live plugin route on the same path win, exactly as before its cutover", async () => {
    registerCoreHttpRoute({
      path: "/__shared__",
      auth: "plugin",
      handler: async (_req, res) => {
        res.end("core");
      },
    });
    const pluginRoute = {
      pluginId: "owner",
      path: "/__shared__",
      auth: "plugin" as const,
      match: "exact" as const,
      handler: async (_req: IncomingMessage, res: ServerResponse) => {
        res.end("plugin");
        return true;
      },
    };
    const handler = createGatewayPluginRequestHandler({
      registry: registryWith([pluginRoute]),
      log,
    });
    const { req, res, sent } = fakeReqRes("/__shared__");
    await expect(handler(req, res)).resolves.toBe(true);
    expect(sent()).toBe("plugin");
  });
});
