import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearLocalRuntimeGatewayCapabilitiesForTest,
  issueLocalRuntimeGatewayCapability,
  LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS,
} from "./local-runtime-capability.js";
import { createPlayerOneCompatibilityHttpServer } from "./server-http.js";
import {
  AUTH_NONE,
  createRequest,
  createResponse,
  dispatchRequest,
  expectUnauthorizedResponse,
  withGatewayServer,
} from "./server-http.test-harness.js";

describe("local runtime HTTP capability route boundary", () => {
  beforeEach(() => {
    clearLocalRuntimeGatewayCapabilitiesForTest();
  });

  it("rejects the token before admin, plugin, arbitrary v1, and method-mismatch routes", async () => {
    const issued = issueLocalRuntimeGatewayCapability({
      agentId: "agent-1",
      allowedHttpOperations: [LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS.V1_CHAT_COMPLETIONS],
    });
    const playerOneHandler = vi.fn(async () => true);
    const pluginHandler = vi.fn(async () => true);

    await withGatewayServer({
      prefix: "local-runtime-http-route-boundary-",
      resolvedAuth: AUTH_NONE,
      overrides: {
        handlePlayerOneRequest: playerOneHandler,
        handlePluginRequest: pluginHandler,
        shouldEnforcePluginGatewayAuth: () => false,
      },
      run: async (server) => {
        const requests = [
          { path: "/admin", method: "POST" },
          { path: "/api/plugin-rpc", method: "POST" },
          { path: "/v1/responses", method: "POST" },
          { path: "/v1/anything", method: "POST" },
          { path: "/v1/chat/completions", method: "GET" },
          { path: "/v1/chat/completions", method: "POST" },
        ];

        for (const request of requests) {
          const response = createResponse();
          await dispatchRequest(
            server,
            createRequest({
              ...request,
              authorization: `Bearer ${issued.token}`,
              remoteAddress: "127.0.0.1",
              host: "127.0.0.1:18789",
            }),
            response.res,
          );
          expectUnauthorizedResponse(response, `${request.method} ${request.path}`);
          expect(response.getBody()).not.toContain(issued.token);
        }
      },
    });

    expect(playerOneHandler).not.toHaveBeenCalled();
    expect(pluginHandler).not.toHaveBeenCalled();
  });

  it("rejects the token on the compatibility listener", async () => {
    const issued = issueLocalRuntimeGatewayCapability({
      agentId: "agent-1",
      allowedHttpOperations: [LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS.V1_CHAT_COMPLETIONS],
    });
    const playerOneHandler = vi.fn(async () => true);
    const pluginHandler = vi.fn(async () => true);
    const server = createPlayerOneCompatibilityHttpServer({
      handlePlayerOneRequest: playerOneHandler,
      handlePluginRequest: pluginHandler,
    });
    const response = createResponse();

    await dispatchRequest(
      server,
      createRequest({
        path: "/internal/plugin-rpc",
        method: "POST",
        authorization: `Bearer ${issued.token}`,
        remoteAddress: "127.0.0.1",
        host: "127.0.0.1:8080",
      }),
      response.res,
    );

    expectUnauthorizedResponse(response);
    expect(response.getBody()).not.toContain(issued.token);
    expect(playerOneHandler).not.toHaveBeenCalled();
    expect(pluginHandler).not.toHaveBeenCalled();
  });
});
