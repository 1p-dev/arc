import { describe, expect, test } from "vitest";
import {
  LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS,
  LocalRuntimeGatewayCapabilityRegistry,
  resolveLocalRuntimeGatewayHttpOperation,
  type LocalRuntimeGatewayHttpOperation,
} from "./local-runtime-capability.js";

describe("local runtime gateway capabilities", () => {
  test("issues an opaque capability with audit metadata and exact method access", () => {
    let now = 10_000;
    const registry = new LocalRuntimeGatewayCapabilityRegistry({ now: () => now });
    const issued = registry.issue({
      agentId: "agent-1",
      projectId: "project-1",
      sessionKey: "agent:agent-1:session-1",
      allowedMethods: ["health", "flow.runtime.call", "health"],
      allowedHttpOperations: [LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS.V1_CHAT_COMPLETIONS],
      runtimeIdentity: "player-one-agent-22001",
      runtimeUid: 22_001,
      ttlMs: 60_000,
    });

    expect(issued.token.length).toBeGreaterThan(40);
    expect(issued.capability).toMatchObject({
      agentId: "agent-1",
      projectId: "project-1",
      sessionKey: "agent:agent-1:session-1",
      allowedMethods: ["health", "flow.runtime.call"],
      allowedHttpOperations: ["http.v1.chat.completions"],
      issuedAtMs: 10_000,
      expiresAtMs: 70_000,
      runtimeIdentity: "player-one-agent-22001",
      runtimeUid: 22_001,
    });

    now += 5;
    const authenticated = registry.authenticate({
      token: issued.token,
      remoteAddress: "::ffff:127.0.0.1",
      isDirectConnection: true,
    });
    expect(authenticated).toMatchObject({
      kind: "authenticated",
      capability: { capabilityId: issued.capability.capabilityId, lastUsedAtMs: now },
    });
    expect(registry.authorizeMethod(issued.capability.capabilityId, "health")).toBe(true);
    expect(registry.authorizeMethod(issued.capability.capabilityId, "health.extra")).toBe(false);
    expect(registry.authorizeMethod(issued.capability.capabilityId, "flow.runtime")).toBe(false);
    expect(
      registry.authorizeHttpOperation({
        token: issued.token,
        operation: LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS.V1_CHAT_COMPLETIONS,
        remoteAddress: "127.0.0.1",
        isDirectConnection: true,
      }),
    ).toMatchObject({
      kind: "authenticated",
      capability: { capabilityId: issued.capability.capabilityId },
    });

    const introspection = registry.getMetadata(issued.capability.capabilityId);
    expect(JSON.stringify({ introspection, authenticated, registry })).not.toContain(issued.token);
  });

  test("keeps HTTP operations separate from WebSocket methods", () => {
    const registry = new LocalRuntimeGatewayCapabilityRegistry();
    const httpOnly = registry.issue({
      agentId: "agent-1",
      allowedHttpOperations: [LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS.V1_CHAT_COMPLETIONS],
    });

    expect(httpOnly.capability.allowedMethods).toEqual([]);
    expect(
      registry.authenticate({
        token: httpOnly.token,
        remoteAddress: "127.0.0.1",
        isDirectConnection: true,
      }),
    ).toEqual({ kind: "denied" });
    expect(
      registry.authorizeHttpOperation({
        token: httpOnly.token,
        operation: LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS.V1_CHAT_COMPLETIONS,
        remoteAddress: "127.0.0.1",
        isDirectConnection: true,
      }),
    ).toMatchObject({ kind: "authenticated" });
    expect(
      registry.authorizeHttpOperation({
        token: httpOnly.token,
        operation: "http.v1.responses" as LocalRuntimeGatewayHttpOperation,
        remoteAddress: "127.0.0.1",
        isDirectConnection: true,
      }),
    ).toEqual({ kind: "denied" });

    const websocketOnly = registry.issue({ agentId: "agent-1", allowedMethods: ["health"] });
    expect(
      registry.authorizeHttpOperation({
        token: websocketOnly.token,
        operation: LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS.V1_CHAT_COMPLETIONS,
        remoteAddress: "127.0.0.1",
        isDirectConnection: true,
      }),
    ).toEqual({ kind: "denied" });
  });

  test("maps only the exact chat completions route and verb", () => {
    expect(
      resolveLocalRuntimeGatewayHttpOperation({
        method: "POST",
        pathname: "/v1/chat/completions",
      }),
    ).toBe(LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS.V1_CHAT_COMPLETIONS);
    expect(
      resolveLocalRuntimeGatewayHttpOperation({
        method: "GET",
        pathname: "/v1/chat/completions",
      }),
    ).toBeUndefined();
    expect(
      resolveLocalRuntimeGatewayHttpOperation({
        method: "POST",
        pathname: "/v1/responses",
      }),
    ).toBeUndefined();
    expect(
      resolveLocalRuntimeGatewayHttpOperation({
        method: "POST",
        pathname: "/admin",
      }),
    ).toBeUndefined();
  });

  test("denies capability replay outside a direct loopback connection", () => {
    const registry = new LocalRuntimeGatewayCapabilityRegistry();
    const issued = registry.issue({ agentId: "agent-1", allowedMethods: ["health"] });

    expect(
      registry.authenticate({
        token: issued.token,
        remoteAddress: "203.0.113.10",
        isDirectConnection: true,
      }),
    ).toEqual({ kind: "denied" });
    expect(
      registry.authorizeHttpOperation({
        token: issued.token,
        operation: LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS.V1_CHAT_COMPLETIONS,
        remoteAddress: "203.0.113.10",
        isDirectConnection: true,
      }),
    ).toEqual({ kind: "denied" });
    expect(
      registry.authenticate({
        token: issued.token,
        remoteAddress: "127.0.0.1",
        isDirectConnection: false,
      }),
    ).toEqual({ kind: "denied" });
  });

  test("expires, prunes, revokes, and invalidates capabilities across registries", () => {
    let now = 1_000;
    const registry = new LocalRuntimeGatewayCapabilityRegistry({ now: () => now });
    const expired = registry.issue({
      agentId: "agent-1",
      allowedMethods: ["health"],
      ttlMs: 10,
    });
    now = 1_010;

    expect(
      registry.authenticate({
        token: expired.token,
        remoteAddress: "127.0.0.1",
        isDirectConnection: true,
      }),
    ).toEqual({ kind: "denied" });
    expect(registry.authorizeMethod(expired.capability.capabilityId, "health")).toBe(false);
    expect(registry.getMetadata(expired.capability.capabilityId)).toBeUndefined();

    const active = registry.issue({ agentId: "agent-1", allowedMethods: ["health"] });
    expect(registry.revoke(active.capability.capabilityId)).toBe(true);
    expect(registry.authorizeMethod(active.capability.capabilityId, "health")).toBe(false);
    expect(
      registry.authenticate({
        token: active.token,
        remoteAddress: "127.0.0.1",
        isDirectConnection: true,
      }),
    ).toEqual({ kind: "denied" });

    const restartedRegistry = new LocalRuntimeGatewayCapabilityRegistry();
    expect(
      restartedRegistry.authenticate({
        token: active.token,
        remoteAddress: "127.0.0.1",
        isDirectConnection: true,
      }),
    ).toEqual({ kind: "denied" });
  });

  test("rejects empty, wildcard, and confused authority grants", () => {
    const registry = new LocalRuntimeGatewayCapabilityRegistry();
    expect(() => registry.issue({ agentId: "agent-1", allowedMethods: [] })).toThrow(
      "requires at least one gateway method or HTTP operation",
    );
    expect(() => registry.issue({ agentId: "agent-1", allowedMethods: ["*"] })).toThrow(
      "allowedMethods entries must be exact post-connect gateway methods",
    );
    expect(() => registry.issue({ agentId: "agent-1", allowedMethods: ["connect"] })).toThrow(
      "allowedMethods entries must be exact post-connect gateway methods",
    );
    expect(() =>
      registry.issue({
        agentId: "agent-1",
        allowedMethods: ["http.v1.chat.completions"],
      }),
    ).toThrow("allowedMethods entries must be exact post-connect gateway methods");
    expect(() =>
      registry.issue({
        agentId: "agent-1",
        allowedHttpOperations: ["http.v1.responses" as LocalRuntimeGatewayHttpOperation],
      }),
    ).toThrow("unknown local runtime HTTP operation");
  });
});
