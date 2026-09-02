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
  const ensureTarget = vi.fn(async (params: { sessionKey: string }) => ({
    sessionKey: params.sessionKey,
    sessionId: "setup-session-id",
  }));
  const cancel = vi.fn(async () => ({
    cancelled: true,
    deliveryId: "ordinary-delivery",
  }));
  const deliveryStatus = vi.fn(async () => ({
    deliveryId: "ordinary-delivery",
    status: "queued" as const,
    attempts: 0,
  }));
  const deliver = vi.fn(async () => ({
    deliveryId: "ordinary-delivery",
    status: "queued" as const,
  }));
  const deliverWithRunAuthority = vi.fn(async () => ({
    deliveryId: "owner-delivery",
    status: "queued" as const,
  }));
  const deliverWithModelOverrideAuthorization = vi.fn(async () => ({
    deliveryId: "model-delivery",
    status: "queued" as const,
  }));
  return {
    ensureTarget,
    cancel,
    deliveryStatus,
    deliver,
    deliverWithRunAuthority,
    deliverWithModelOverrideAuthorization,
    runtime: createGatewayBoundSessionInputRuntime({
      ensureTarget,
      cancel,
      deliveryStatus,
      deliver,
      deliverWithRunAuthority,
      deliverWithModelOverrideAuthorization,
    }),
  };
}

describe("gateway-bound session input authority", () => {
  it("lets an admin operator create a proven session input target", async () => {
    const harness = createHarness();
    const params = { sessionKey: "agent:main:workspace-drive-setup" };

    await expect(
      withPluginRuntimeGatewayRequestScope(requestScope([ADMIN_SCOPE]), () =>
        harness.runtime.ensureTarget(params),
      ),
    ).resolves.toEqual({
      sessionKey: params.sessionKey,
      sessionId: "setup-session-id",
    });
    expect(harness.ensureTarget).toHaveBeenCalledWith(params);
  });

  it.each([
    ["write-only operator", requestScope([WRITE_SCOPE])],
    ["admin-looking node", requestScope([ADMIN_SCOPE], "node")],
    ["missing request", undefined],
  ])("rejects target creation from a %s", async (_label, scope) => {
    const harness = createHarness();
    const invoke = () =>
      scope
        ? withPluginRuntimeGatewayRequestScope(scope, () =>
            harness.runtime.ensureTarget({ sessionKey: "agent:main:workspace-drive-setup" }),
          )
        : harness.runtime.ensureTarget({ sessionKey: "agent:main:workspace-drive-setup" });

    await expect(invoke()).rejects.toThrow(
      "session input target creation is not authorized for this caller",
    );
    expect(harness.ensureTarget).not.toHaveBeenCalled();
  });

  it("passes a cancellation query through without mutation", async () => {
    const harness = createHarness();
    const params = {
      sessionKey: "agent:main:voice-chat",
      idempotencyKey: "voice-message-1",
    };

    await expect(harness.runtime.cancel(params)).resolves.toEqual({
      cancelled: true,
      deliveryId: "ordinary-delivery",
    });
    expect(harness.cancel).toHaveBeenCalledWith(params);
  });

  it("passes an exact delivery status query through without mutation", async () => {
    const harness = createHarness();
    const params = {
      sessionKey: "agent:main:voice-chat",
      idempotencyKey: "voice-message-1",
    };

    await expect(harness.runtime.deliveryStatus(params)).resolves.toEqual({
      deliveryId: "ordinary-delivery",
      status: "queued",
      attempts: 0,
    });
    expect(harness.deliveryStatus).toHaveBeenCalledWith(params);
    expect(harness.deliver).not.toHaveBeenCalled();
    expect(harness.deliverWithRunAuthority).not.toHaveBeenCalled();
  });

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

  it("stamps an admin-authorised session model override before durable enqueue", async () => {
    const harness = createHarness();
    const params: DeliverSessionInputParams = {
      sessionKey: "agent:main:new-chat",
      idempotencyKey: "voice-message-1",
      input: {
        kind: "user",
        text: "Voice transcript",
        sessionOverrides: { model: "openai/gpt-5.2", thinkingLevel: "high" },
      },
      steerMode: "defer",
    };

    await withPluginRuntimeGatewayRequestScope(requestScope([ADMIN_SCOPE]), () =>
      harness.runtime.deliver(params),
    );

    expect(harness.deliverWithModelOverrideAuthorization).toHaveBeenCalledWith(params);
    expect(harness.deliver).not.toHaveBeenCalled();
  });

  it("rejects a session model override from a write-only request", async () => {
    const harness = createHarness();
    const params: DeliverSessionInputParams = {
      sessionKey: "agent:main:new-chat",
      idempotencyKey: "voice-message-2",
      input: {
        kind: "user",
        text: "Voice transcript",
        sessionOverrides: { model: "openai/gpt-5.2" },
      },
      steerMode: "defer",
    };

    await expect(
      withPluginRuntimeGatewayRequestScope(requestScope([WRITE_SCOPE]), () =>
        harness.runtime.deliver(params),
      ),
    ).rejects.toThrow("provider/model overrides are not authorized for this caller");
    expect(harness.deliver).not.toHaveBeenCalled();
    expect(harness.deliverWithModelOverrideAuthorization).not.toHaveBeenCalled();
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
