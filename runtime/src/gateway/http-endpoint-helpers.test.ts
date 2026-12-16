import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import type { ResolvedGatewayAuth } from "./auth.js";
import { handleGatewayPostJsonEndpoint } from "./http-endpoint-helpers.js";
import { LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS } from "./local-runtime-capability.js";

vi.mock("./http-auth-helpers.js", () => {
  return {
    authorizeGatewayBearerRequestOrReply: vi.fn(),
    authorizeGatewayBearerRequestResultOrReply: vi.fn(),
    authorizeGatewayRouteBearerRequestOrReply: vi.fn(),
  };
});

vi.mock("./http-common.js", () => {
  return {
    readJsonBodyOrError: vi.fn(),
    sendMethodNotAllowed: vi.fn(),
  };
});

const {
  authorizeGatewayBearerRequestOrReply,
  authorizeGatewayBearerRequestResultOrReply,
  authorizeGatewayRouteBearerRequestOrReply,
} = await import("./http-auth-helpers.js");
const { readJsonBodyOrError, sendMethodNotAllowed } = await import("./http-common.js");

describe("handleGatewayPostJsonEndpoint", () => {
  it("returns false when path does not match", async () => {
    const result = await handleGatewayPostJsonEndpoint(
      {
        url: "/nope",
        method: "POST",
        headers: { host: "localhost" },
      } as unknown as IncomingMessage,
      {} as unknown as ServerResponse,
      { pathname: "/v1/ok", auth: {} as unknown as ResolvedGatewayAuth, maxBodyBytes: 1 },
    );
    expect(result).toBe(false);
  });

  it("returns undefined and replies when method is not POST", async () => {
    const mockedSendMethodNotAllowed = vi.mocked(sendMethodNotAllowed);
    mockedSendMethodNotAllowed.mockClear();
    const result = await handleGatewayPostJsonEndpoint(
      {
        url: "/v1/ok",
        method: "GET",
        headers: { host: "localhost" },
      } as unknown as IncomingMessage,
      {} as unknown as ServerResponse,
      { pathname: "/v1/ok", auth: {} as unknown as ResolvedGatewayAuth, maxBodyBytes: 1 },
    );
    expect(result).toBeUndefined();
    expect(mockedSendMethodNotAllowed).toHaveBeenCalledTimes(1);
  });

  it("returns undefined when auth fails", async () => {
    vi.mocked(authorizeGatewayBearerRequestOrReply).mockResolvedValue(false);
    const result = await handleGatewayPostJsonEndpoint(
      {
        url: "/v1/ok",
        method: "POST",
        headers: { host: "localhost" },
      } as unknown as IncomingMessage,
      {} as unknown as ServerResponse,
      { pathname: "/v1/ok", auth: {} as unknown as ResolvedGatewayAuth, maxBodyBytes: 1 },
    );
    expect(result).toBeUndefined();
  });

  it("returns body when auth succeeds and JSON parsing succeeds", async () => {
    vi.mocked(authorizeGatewayBearerRequestOrReply).mockResolvedValue(true);
    vi.mocked(readJsonBodyOrError).mockResolvedValue({ hello: "world" });
    const result = await handleGatewayPostJsonEndpoint(
      {
        url: "/v1/ok",
        method: "POST",
        headers: { host: "localhost" },
      } as unknown as IncomingMessage,
      {} as unknown as ServerResponse,
      { pathname: "/v1/ok", auth: {} as unknown as ResolvedGatewayAuth, maxBodyBytes: 123 },
    );
    expect(result).toEqual({ body: { hello: "world" } });
  });

  it("marks only the gateway's own token or password as the gateway secret", async () => {
    vi.mocked(readJsonBodyOrError).mockResolvedValue({ model: "agent:passthrough" });
    const call = () =>
      handleGatewayPostJsonEndpoint(
        {
          url: "/v1/chat/completions",
          method: "POST",
          headers: { host: "localhost" },
        } as unknown as IncomingMessage,
        {} as unknown as ServerResponse,
        {
          pathname: "/v1/chat/completions",
          localRuntimeOperation: LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS.V1_CHAT_COMPLETIONS,
          auth: {} as unknown as ResolvedGatewayAuth,
          maxBodyBytes: 123,
        },
      );
    for (const method of ["token", "password"] as const) {
      vi.mocked(authorizeGatewayRouteBearerRequestOrReply).mockResolvedValue({ kind: "gateway", method });
      await expect(call()).resolves.toEqual({ body: { model: "agent:passthrough" }, gatewaySecret: true });
    }
    for (const method of ["api-key", "trusted-proxy", "tailscale", "none", undefined] as const) {
      vi.mocked(authorizeGatewayRouteBearerRequestOrReply).mockResolvedValue({ kind: "gateway", method });
      await expect(call()).resolves.toEqual({ body: { model: "agent:passthrough" } });
    }
  });

  it("returns immutable local runtime identity for an explicitly mapped operation", async () => {
    vi.mocked(authorizeGatewayBearerRequestOrReply).mockClear();
    const capability = Object.freeze({
      capabilityId: "capability-1",
      agentId: "agent-1",
      projectId: "project-1",
      sessionKey: "agent:agent-1:session-1",
      allowedMethods: Object.freeze([]),
      allowedHttpOperations: Object.freeze(["http.v1.chat.completions"] as const),
      issuedAtMs: 1,
      expiresAtMs: 2,
    });
    vi.mocked(authorizeGatewayRouteBearerRequestOrReply).mockResolvedValue({
      kind: "local-runtime-capability",
      capability,
    });
    vi.mocked(readJsonBodyOrError).mockResolvedValue({ stream: true });

    const result = await handleGatewayPostJsonEndpoint(
      {
        url: "/v1/chat/completions",
        method: "POST",
        headers: { host: "localhost" },
      } as unknown as IncomingMessage,
      {} as unknown as ServerResponse,
      {
        pathname: "/v1/chat/completions",
        localRuntimeOperation: LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS.V1_CHAT_COMPLETIONS,
        auth: {} as unknown as ResolvedGatewayAuth,
        maxBodyBytes: 123,
      },
    );

    expect(result).toEqual({ body: { stream: true }, localRuntimeCapability: capability });
    if (!result) {
      throw new Error("expected an authorized endpoint result");
    }
    expect(Object.isFrozen(result.localRuntimeCapability)).toBe(true);
    expect(authorizeGatewayBearerRequestOrReply).not.toHaveBeenCalled();
  });

  it("returns immutable platformCaller identity on both route-bearer and platformCallerScope branches", async () => {
    vi.mocked(authorizeGatewayRouteBearerRequestOrReply).mockResolvedValue({
      kind: "platform-caller",
      actor: "product:fold",
    });
    vi.mocked(readJsonBodyOrError).mockResolvedValue({ model: "agent:main" });

    const routeResult = await handleGatewayPostJsonEndpoint(
      {
        url: "/v1/chat/completions",
        method: "POST",
        headers: { host: "localhost" },
      } as unknown as IncomingMessage,
      {} as unknown as ServerResponse,
      {
        pathname: "/v1/chat/completions",
        localRuntimeOperation: LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS.V1_CHAT_COMPLETIONS,
        platformCallerScope: "operator.write",
        auth: {} as unknown as ResolvedGatewayAuth,
        maxBodyBytes: 123,
      },
    );
    expect(routeResult).toEqual({
      body: { model: "agent:main" },
      platformCaller: { actor: "product:fold" },
    });

    vi.mocked(authorizeGatewayBearerRequestResultOrReply).mockResolvedValue({
      kind: "platform-caller",
      actor: "instance:inst-2",
    });
    const scopeResult = await handleGatewayPostJsonEndpoint(
      {
        url: "/v1/responses",
        method: "POST",
        headers: { host: "localhost" },
      } as unknown as IncomingMessage,
      {} as unknown as ServerResponse,
      {
        pathname: "/v1/responses",
        platformCallerScope: "operator.write",
        auth: {} as unknown as ResolvedGatewayAuth,
        maxBodyBytes: 123,
      },
    );
    expect(scopeResult).toEqual({
      body: { model: "agent:main" },
      platformCaller: { actor: "instance:inst-2" },
    });
  });
});
