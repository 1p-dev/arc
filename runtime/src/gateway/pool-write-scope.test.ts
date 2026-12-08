import { describe, expect, it, vi } from "vitest";
import {
  ADMIN_SCOPE,
  authorizeOperatorScopesForMethod,
  READ_SCOPE,
  resolveRequiredOperatorScopeForMethod,
  WRITE_SCOPE,
} from "./method-scopes.js";
import { handleGatewayRequest } from "./server-methods.js";
import type { GatewayClient } from "./server-methods/types.js";

/**
 * Which pool pays for a project's or an agent's chats is the operator's decision, as one chat's pool is
 * (`sessions.patch` is admin scope): a connection that may only write could otherwise widen a project's allowed pools,
 * which is what makes an agent's pool pick ask first (T-1208). Each case goes through `handleGatewayRequest`, the gate
 * every frame takes, with a stand-in handler, so a refusal shows as a handler never reached.
 */

const POOL_BINDING_METHODS = ["pools.assignProject", "pools.assignAgent"] as const;

function operatorClient(scopes: readonly string[]): GatewayClient {
  return {
    connect: {
      minProtocol: 1,
      maxProtocol: 1,
      role: "operator",
      scopes: [...scopes],
      client: { id: "webchat-ui", mode: "ui", displayName: "Arc", version: "1", platform: "web" },
    },
    connId: "operator-conn",
  } as GatewayClient;
}

async function call(method: string, client: GatewayClient, params: Record<string, unknown>) {
  const respond = vi.fn();
  const handler = vi.fn(({ respond: answer }: { respond: (ok: boolean, payload?: unknown) => void }) => {
    answer(true, { ok: true });
  });
  await handleGatewayRequest({
    req: { type: "req", id: "1", method, params },
    respond,
    client,
    isWebchatConnect: () => false,
    context: { logGateway: { warn: vi.fn() } } as never,
    extraHandlers: { [method]: handler as never },
  });
  const [ok, payload, error] = respond.mock.calls[0] ?? [];
  return { ok, payload, error, reached: handler.mock.calls.length > 0 };
}

describe("binding a project's or an agent's account pool", () => {
  it("needs the admin scope, the scope that stores one chat's pool", () => {
    for (const method of POOL_BINDING_METHODS) {
      expect(resolveRequiredOperatorScopeForMethod(method), method).toBe(ADMIN_SCOPE);
    }
    expect(resolveRequiredOperatorScopeForMethod("sessions.patch")).toBe(ADMIN_SCOPE);
  });

  it("refuses a connection that may only read, or read and write, naming the scope it lacks", () => {
    for (const method of POOL_BINDING_METHODS) {
      for (const scopes of [[READ_SCOPE], [READ_SCOPE, WRITE_SCOPE]]) {
        expect(authorizeOperatorScopesForMethod(method, scopes), `${method} with ${scopes.join(",")}`).toEqual({
          allowed: false,
          missingScope: ADMIN_SCOPE,
        });
      }
      expect(authorizeOperatorScopesForMethod(method, [ADMIN_SCOPE]), method).toEqual({ allowed: true });
    }
  });

  it("never reaches the handler for a write-scope connection, and reaches it for an admin one", async () => {
    const params: Record<string, Record<string, unknown>> = {
      "pools.assignProject": { projectId: "p1", allowedPools: ["default", "g1"] },
      "pools.assignAgent": { agentId: "main", poolId: "g1" },
    };
    for (const method of POOL_BINDING_METHODS) {
      const refused = await call(method, operatorClient([READ_SCOPE, WRITE_SCOPE]), params[method]);
      expect(refused.reached, `${method} reached by a write-scope connection`).toBe(false);
      expect(refused.ok).toBe(false);
      expect(JSON.stringify(refused.error)).toContain("missing scope: operator.admin");

      const allowed = await call(method, operatorClient([READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE]), params[method]);
      expect(allowed, method).toMatchObject({ ok: true, reached: true });
    }
  });
});
