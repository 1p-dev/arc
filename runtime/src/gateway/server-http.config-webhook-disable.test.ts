import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { getEndpointByName, setEndpointEnabled } from "../infra/webhook-endpoints.js";
import type { createSubsystemLogger } from "../logging/subsystem.js";
import { setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { createHooksConfig } from "./hooks-test-helpers.js";
import { createHooksRequestHandler } from "./server-http.js";
import { createHookRequest, createResponse } from "./server-http.test-harness.js";
import { reconcileWebhookEndpointsFromConfig } from "./webhook-endpoint-sync.js";

const { readJsonBodyMock } = vi.hoisted(() => ({
  readJsonBodyMock: vi.fn(),
}));

vi.mock("./hooks.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./hooks.js")>();
  return {
    ...actual,
    readJsonBody: readJsonBodyMock,
  };
});

type HooksHandlerDeps = Parameters<typeof createHooksRequestHandler>[0];

function createMappedHooksHandler() {
  const dispatchWakeHook = vi.fn<HooksHandlerDeps["dispatchWakeHook"]>();
  const dispatchAgentHook = vi.fn<HooksHandlerDeps["dispatchAgentHook"]>(() => "run-1");
  const baseConfig = createHooksConfig();
  const handler = createHooksRequestHandler({
    getHooksConfig: () => ({
      ...baseConfig,
      mappings: [
        {
          id: "thrivecart",
          hasExplicitId: true,
          matchPath: "thrivecart",
          action: "agent",
          agentId: "main",
          messageTemplate: "Order {{orderId}}",
        },
      ],
    }),
    bindHost: "127.0.0.1",
    port: 18789,
    logHooks: {
      warn: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      error: vi.fn(),
    } as unknown as ReturnType<typeof createSubsystemLogger>,
    dispatchWakeHook,
    dispatchAgentHook,
    dispatchNotifyHook: async () => ({ ok: true }),
  });
  return { handler, dispatchWakeHook, dispatchAgentHook };
}

function seedConfigEndpoints() {
  const cfg = {
    hooks: {
      enabled: true,
      token: "hook-secret",
      mappings: [{ id: "thrivecart", match: { path: "thrivecart" }, action: "agent", agentId: "main" }],
    },
  } as unknown as PlayerOneConfig;
  reconcileWebhookEndpointsFromConfig(cfg);
}

describe("createHooksRequestHandler disabled config webhooks", () => {
  beforeEach(() => {
    setOrchestrationDbPathForTests(":memory:");
    seedConfigEndpoints();
    readJsonBodyMock.mockReset();
    readJsonBodyMock.mockResolvedValue({ ok: true, value: { orderId: "123", text: "ping" } });
  });

  afterEach(() => {
    setOrchestrationDbPathForTests(null);
  });

  it("refuses a disabled config mapping and restores it when re-enabled", async () => {
    const row = getEndpointByName("thrivecart");
    expect(row?.source).toBe("config");
    expect(row?.enabled).toBe(true);

    const { handler, dispatchAgentHook } = createMappedHooksHandler();

    // Disable via the registry override (what the Webhooks UI does).
    expect(setEndpointEnabled(row!.id, false)).toBe(true);

    const disabledReq = createHookRequest({ url: "/hooks/thrivecart" });
    const disabledRes = createResponse();
    expect(await handler(disabledReq, disabledRes.res)).toBe(true);
    expect(disabledRes.res.statusCode).toBe(403);
    expect(JSON.parse(disabledRes.getBody())).toMatchObject({
      ok: false,
      error: "endpoint_disabled",
      name: "thrivecart",
    });
    expect(dispatchAgentHook).not.toHaveBeenCalled();

    // Also refused on the public /webhooks/ alias.
    const aliasReq = createHookRequest({ url: "/webhooks/thrivecart" });
    const aliasRes = createResponse();
    expect(await handler(aliasReq, aliasRes.res)).toBe(true);
    expect(aliasRes.res.statusCode).toBe(403);
    expect(dispatchAgentHook).not.toHaveBeenCalled();

    // Re-enabling restores dispatch.
    expect(setEndpointEnabled(row!.id, true)).toBe(true);
    const enabledReq = createHookRequest({ url: "/hooks/thrivecart" });
    const enabledRes = createResponse();
    expect(await handler(enabledReq, enabledRes.res)).toBe(true);
    expect(enabledRes.res.statusCode).toBe(200);
    expect(dispatchAgentHook).toHaveBeenCalledTimes(1);
  });

  it("refuses a disabled built-in wake config endpoint and restores it when re-enabled", async () => {
    const row = getEndpointByName("wake");
    expect(row?.source).toBe("config");
    expect(setEndpointEnabled(row!.id, false)).toBe(true);

    const { handler, dispatchWakeHook } = createMappedHooksHandler();

    const disabledRes = createResponse();
    expect(await handler(createHookRequest({ url: "/hooks/wake" }), disabledRes.res)).toBe(true);
    expect(disabledRes.res.statusCode).toBe(403);
    expect(JSON.parse(disabledRes.getBody())).toMatchObject({
      ok: false,
      error: "endpoint_disabled",
      name: "wake",
    });
    expect(dispatchWakeHook).not.toHaveBeenCalled();

    expect(setEndpointEnabled(row!.id, true)).toBe(true);
    const enabledRes = createResponse();
    expect(await handler(createHookRequest({ url: "/hooks/wake" }), enabledRes.res)).toBe(true);
    expect(enabledRes.res.statusCode).toBe(200);
    expect(dispatchWakeHook).toHaveBeenCalledTimes(1);
  });

  it("still rejects unauthenticated requests with 401 when a config hook is disabled", async () => {
    const row = getEndpointByName("thrivecart");
    expect(setEndpointEnabled(row!.id, false)).toBe(true);

    const { handler, dispatchAgentHook } = createMappedHooksHandler();
    const unauthReq = createHookRequest({
      url: "/hooks/thrivecart",
      authorization: "Bearer wrong-secret",
    });
    const unauthRes = createResponse();
    expect(await handler(unauthReq, unauthRes.res)).toBe(true);
    expect(unauthRes.res.statusCode).toBe(401);
    expect(dispatchAgentHook).not.toHaveBeenCalled();
  });
});
