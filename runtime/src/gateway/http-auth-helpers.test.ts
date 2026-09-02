import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResolvedGatewayAuth } from "./auth.js";
import {
  authorizeGatewayBearerRequestOrReply,
  authorizeGatewayRouteBearerRequestOrReply,
} from "./http-auth-helpers.js";
import {
  clearLocalRuntimeGatewayCapabilitiesForTest,
  issueLocalRuntimeGatewayCapability,
  LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS,
  revokeLocalRuntimeGatewayCapability,
} from "./local-runtime-capability.js";

vi.mock("./auth.js", () => ({
  authorizeHttpGatewayConnect: vi.fn(),
  isLocalDirectRequest: vi.fn(),
}));

vi.mock("./http-common.js", () => ({
  sendGatewayAuthFailure: vi.fn(),
}));

vi.mock("./http-utils.js", () => ({
  getBearerToken: vi.fn(),
}));

const { authorizeHttpGatewayConnect, isLocalDirectRequest } = await import("./auth.js");
const { sendGatewayAuthFailure } = await import("./http-common.js");
const { getBearerToken } = await import("./http-utils.js");

describe("authorizeGatewayBearerRequestOrReply", () => {
  const bearerAuth = {
    mode: "token",
    token: "secret",
    password: undefined,
    allowTailscale: true,
  } satisfies ResolvedGatewayAuth;

  const makeAuthorizeParams = () => ({
    req: {} as IncomingMessage,
    res: {} as ServerResponse,
    auth: bearerAuth,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    clearLocalRuntimeGatewayCapabilitiesForTest();
    vi.mocked(isLocalDirectRequest).mockReturnValue(true);
  });

  afterEach(() => {
    vi.useRealTimers();
    clearLocalRuntimeGatewayCapabilitiesForTest();
  });

  it("disables tailscale header auth for HTTP bearer checks", async () => {
    vi.mocked(getBearerToken).mockReturnValue(undefined);
    vi.mocked(authorizeHttpGatewayConnect).mockResolvedValue({
      ok: false,
      reason: "token_missing",
    });

    const ok = await authorizeGatewayBearerRequestOrReply(makeAuthorizeParams());

    expect(ok).toBe(false);
    expect(vi.mocked(authorizeHttpGatewayConnect)).toHaveBeenCalledWith(
      expect.objectContaining({
        connectAuth: null,
      }),
    );
    expect(vi.mocked(sendGatewayAuthFailure)).toHaveBeenCalledTimes(1);
  });

  it("forwards bearer token and returns true on successful auth", async () => {
    vi.mocked(getBearerToken).mockReturnValue("abc");
    vi.mocked(authorizeHttpGatewayConnect).mockResolvedValue({ ok: true, method: "token" });

    const ok = await authorizeGatewayBearerRequestOrReply(makeAuthorizeParams());

    expect(ok).toBe(true);
    expect(vi.mocked(authorizeHttpGatewayConnect)).toHaveBeenCalledWith(
      expect.objectContaining({
        connectAuth: { token: "abc", password: "abc" },
      }),
    );
    expect(vi.mocked(sendGatewayAuthFailure)).not.toHaveBeenCalled();
  });

  const makeLocalRuntimeParams = (params?: {
    remoteAddress?: string;
    headers?: Record<string, string>;
  }) => ({
    req: {
      headers: { host: "127.0.0.1:18789", ...params?.headers },
      socket: { remoteAddress: params?.remoteAddress ?? "127.0.0.1" },
    } as unknown as IncomingMessage,
    res: {} as ServerResponse,
    auth: bearerAuth,
    localRuntimeOperation: LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS.V1_CHAT_COMPLETIONS,
  });

  it("authorizes an HTTP capability without returning its raw token", async () => {
    const issued = issueLocalRuntimeGatewayCapability({
      agentId: "agent-1",
      projectId: "project-1",
      sessionKey: "agent:agent-1:session-1",
      allowedHttpOperations: [LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS.V1_CHAT_COMPLETIONS],
      runtimeIdentity: "easy-agent-22001",
      runtimeUid: 22_001,
    });
    vi.mocked(getBearerToken).mockReturnValue(issued.token);

    const authorization = await authorizeGatewayRouteBearerRequestOrReply(makeLocalRuntimeParams());

    expect(authorization).toMatchObject({
      kind: "local-runtime-capability",
      capability: {
        capabilityId: issued.capability.capabilityId,
        agentId: "agent-1",
        projectId: "project-1",
        sessionKey: "agent:agent-1:session-1",
        runtimeIdentity: "easy-agent-22001",
        runtimeUid: 22_001,
      },
    });
    expect(Object.isFrozen(authorization)).toBe(true);
    expect(JSON.stringify(authorization)).not.toContain(issued.token);
    expect(authorizeHttpGatewayConnect).not.toHaveBeenCalled();
  });

  it.each([
    ["Forwarded", { forwarded: "for=127.0.0.1" }],
    ["X-Forwarded-For", { "x-forwarded-for": "127.0.0.1" }],
    ["X-Forwarded-Proto", { "x-forwarded-proto": "http" }],
    ["X-Real-IP", { "x-real-ip": "127.0.0.1" }],
    ["Via", { via: "1.1 proxy" }],
  ])("rejects a capability request carrying %s", async (_label, headers) => {
    const issued = issueLocalRuntimeGatewayCapability({
      agentId: "agent-1",
      allowedHttpOperations: [LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS.V1_CHAT_COMPLETIONS],
    });
    vi.mocked(getBearerToken).mockReturnValue(issued.token);

    await expect(
      authorizeGatewayRouteBearerRequestOrReply(makeLocalRuntimeParams({ headers })),
    ).resolves.toBeUndefined();
    expect(sendGatewayAuthFailure).toHaveBeenCalledTimes(1);
    expect(authorizeHttpGatewayConnect).not.toHaveBeenCalled();
  });

  it("rejects non-loopback and non-direct capability requests", async () => {
    const issued = issueLocalRuntimeGatewayCapability({
      agentId: "agent-1",
      allowedHttpOperations: [LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS.V1_CHAT_COMPLETIONS],
    });
    vi.mocked(getBearerToken).mockReturnValue(issued.token);

    await expect(
      authorizeGatewayRouteBearerRequestOrReply(
        makeLocalRuntimeParams({ remoteAddress: "203.0.113.10" }),
      ),
    ).resolves.toBeUndefined();

    vi.mocked(sendGatewayAuthFailure).mockClear();
    vi.mocked(isLocalDirectRequest).mockReturnValue(false);
    await expect(
      authorizeGatewayRouteBearerRequestOrReply(makeLocalRuntimeParams()),
    ).resolves.toBeUndefined();
    expect(sendGatewayAuthFailure).toHaveBeenCalledTimes(1);
  });

  it("rejects revoked, expired, and WebSocket-only capabilities", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);

    const revoked = issueLocalRuntimeGatewayCapability({
      agentId: "agent-1",
      allowedHttpOperations: [LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS.V1_CHAT_COMPLETIONS],
    });
    revokeLocalRuntimeGatewayCapability(revoked.capability.capabilityId);
    vi.mocked(getBearerToken).mockReturnValue(revoked.token);
    await expect(
      authorizeGatewayRouteBearerRequestOrReply(makeLocalRuntimeParams()),
    ).resolves.toBeUndefined();

    const expired = issueLocalRuntimeGatewayCapability({
      agentId: "agent-1",
      allowedHttpOperations: [LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS.V1_CHAT_COMPLETIONS],
      ttlMs: 10,
    });
    vi.setSystemTime(1_010);
    vi.mocked(getBearerToken).mockReturnValue(expired.token);
    await expect(
      authorizeGatewayRouteBearerRequestOrReply(makeLocalRuntimeParams()),
    ).resolves.toBeUndefined();

    const websocketOnly = issueLocalRuntimeGatewayCapability({
      agentId: "agent-1",
      allowedMethods: ["health"],
    });
    vi.mocked(getBearerToken).mockReturnValue(websocketOnly.token);
    await expect(
      authorizeGatewayRouteBearerRequestOrReply(makeLocalRuntimeParams()),
    ).resolves.toBeUndefined();
    expect(authorizeHttpGatewayConnect).not.toHaveBeenCalled();
  });

  it("preserves shared bearer authentication for non-capability tokens", async () => {
    vi.mocked(getBearerToken).mockReturnValue("abc");
    vi.mocked(authorizeHttpGatewayConnect).mockResolvedValue({ ok: true, method: "token" });

    await expect(
      authorizeGatewayRouteBearerRequestOrReply(makeLocalRuntimeParams()),
    ).resolves.toEqual({ kind: "gateway" });
    expect(authorizeHttpGatewayConnect).toHaveBeenCalledTimes(1);
  });
});
