import fs from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { DeliverSessionInputParams } from "../agents/session-input/types.js";
import {
  withPluginRuntimeGatewayRequestScope,
  type PluginRuntimeGatewayRequestScope,
} from "../plugins/runtime/gateway-request-scope.js";
import { ADMIN_SCOPE, WRITE_SCOPE } from "./method-scopes.js";
import type { GatewayRequestOptions } from "./server-methods/types.js";
import { createGatewayBoundSessionInputRuntime } from "./session-input-runtime.js";

function requestScope(
  scopes: string[],
  role: "operator" | "node" = "operator",
): PluginRuntimeGatewayRequestScope {
  return {
    client: {
      connect: {
        role,
        scopes,
      },
    } as GatewayRequestOptions["client"],
    isWebchatConnect: () => false,
  };
}

function connectionSetup(): DeliverSessionInputParams {
  return {
    sessionKey: "agent:main:workspace-drive-setup",
    idempotencyKey: "workspace-google-drive-setup-v3:test",
    input: {
      kind: "system",
      type: "connection-setup",
      text: "Set up Google Drive",
    },
  };
}

function createHarness() {
  const deliver = vi.fn(async () => ({
    deliveryId: "ordinary-delivery",
    status: "queued" as const,
  }));
  const deliverWithRunAuthority = vi.fn(async () => ({
    deliveryId: "owner-delivery",
    status: "queued" as const,
  }));
  return {
    deliver,
    deliverWithRunAuthority,
    runtime: createGatewayBoundSessionInputRuntime({
      deliver,
      deliverWithRunAuthority,
    }),
  };
}

describe("gateway-bound session input authority", () => {
  it("preserves owner authority for an admin-enqueued connection setup turn", async () => {
    const harness = createHarness();
    const params = connectionSetup();

    await withPluginRuntimeGatewayRequestScope(requestScope([ADMIN_SCOPE]), () =>
      harness.runtime.deliver(params),
    );

    expect(harness.deliverWithRunAuthority).toHaveBeenCalledWith(params, "owner");
    expect(harness.deliver).not.toHaveBeenCalled();
  });

  it("does not elevate a connection setup turn from a write-only request", async () => {
    const harness = createHarness();
    const params = connectionSetup();

    await withPluginRuntimeGatewayRequestScope(requestScope([WRITE_SCOPE]), () =>
      harness.runtime.deliver(params),
    );

    expect(harness.deliver).toHaveBeenCalledWith(params);
    expect(harness.deliverWithRunAuthority).not.toHaveBeenCalled();
  });

  it("does not treat a non-operator client with an admin-looking scope as an owner", async () => {
    const harness = createHarness();
    const params = connectionSetup();

    await withPluginRuntimeGatewayRequestScope(requestScope([ADMIN_SCOPE], "node"), () =>
      harness.runtime.deliver(params),
    );

    expect(harness.deliver).toHaveBeenCalledWith(params);
    expect(harness.deliverWithRunAuthority).not.toHaveBeenCalled();
  });

  it("does not infer an operator role when the request omitted it", async () => {
    const harness = createHarness();
    const params = connectionSetup();
    const scope = requestScope([ADMIN_SCOPE]);
    delete (scope.client?.connect as { role?: string }).role;

    await withPluginRuntimeGatewayRequestScope(scope, () => harness.runtime.deliver(params));

    expect(harness.deliver).toHaveBeenCalledWith(params);
    expect(harness.deliverWithRunAuthority).not.toHaveBeenCalled();
  });

  it("does not elevate other callback types from an admin request", async () => {
    const harness = createHarness();
    const params: DeliverSessionInputParams = {
      ...connectionSetup(),
      input: {
        kind: "system",
        type: "connection-status",
        text: "Connection ready",
        data: { runAuthority: "owner" },
      },
    };

    await withPluginRuntimeGatewayRequestScope(requestScope([ADMIN_SCOPE]), () =>
      harness.runtime.deliver(params),
    );

    expect(harness.deliver).toHaveBeenCalledWith(params);
    expect(harness.deliverWithRunAuthority).not.toHaveBeenCalled();
  });

  it("does not elevate a connection setup turn outside a gateway request", async () => {
    const harness = createHarness();
    const params = connectionSetup();

    await harness.runtime.deliver(params);

    expect(harness.deliver).toHaveBeenCalledWith(params);
    expect(harness.deliverWithRunAuthority).not.toHaveBeenCalled();
  });
});

describe("gateway session input startup order", () => {
  it("accepts durable connection callbacks before listeners and drains only after context binding", () => {
    const source = fs.readFileSync(new URL("./server.impl.ts", import.meta.url), "utf8");
    const constructAt = source.indexOf("const sessionInputService = minimalTestGateway");
    const connectionAt = source.indexOf("const connectionService = minimalTestGateway");
    const listenerAt = source.indexOf("} = await createGatewayRuntimeState({");
    const contextAt = source.lastIndexOf(
      "setFallbackGatewayContextResolver(() => gatewayRequestContext);",
    );
    const recoveryAt = source.indexOf("const restartRecovery = await recoverInterruptedRuns({");
    const startAt = source.indexOf("sessionInputService.start();");

    for (const position of [
      constructAt,
      connectionAt,
      listenerAt,
      contextAt,
      recoveryAt,
      startAt,
    ]) {
      expect(position).toBeGreaterThanOrEqual(0);
    }
    expect(constructAt).toBeLessThan(connectionAt);
    expect(connectionAt).toBeLessThan(listenerAt);
    expect(listenerAt).toBeLessThan(contextAt);
    expect(contextAt).toBeLessThan(recoveryAt);
    expect(recoveryAt).toBeLessThan(startAt);
  });
});
