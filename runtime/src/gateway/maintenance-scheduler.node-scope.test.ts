import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayRequestScope,
  type PluginRuntimeGatewayRequestScope,
} from "../plugins/runtime/gateway-request-scope.js";
import {
  registerMaintenanceJob,
  startMaintenanceScheduler,
  type MaintenanceScheduler,
} from "./maintenance-scheduler.js";
import type { GatewayRequestContext, GatewayRequestOptions } from "./server-methods/types.js";
import {
  __testing as serverPluginsTesting,
  setFallbackGatewayContext,
  setFallbackGatewayContextResolver,
} from "./server-plugins.js";

function createFallbackContext(idempotencyKey: string): GatewayRequestContext {
  const dedupe = new Map<
    string,
    { ts: number; ok: boolean; payload?: unknown; error?: { code: string; message: string } }
  >();
  dedupe.set(`agent:${idempotencyKey}`, {
    ts: Date.now(),
    ok: true,
    payload: { runId: idempotencyKey, status: "accepted" },
  });
  return {
    chatAbortControllers: new Map(),
    dedupe,
    logGateway: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    },
  } as unknown as GatewayRequestContext;
}

function createNodeScope(context: GatewayRequestContext): PluginRuntimeGatewayRequestScope {
  return {
    context,
    client: {
      connect: {
        role: "node",
        scopes: [],
      },
    } as unknown as GatewayRequestOptions["client"],
    isWebchatConnect: () => false,
  };
}

const cleanups: Array<() => void> = [];
const schedulers: MaintenanceScheduler[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
  for (const scheduler of schedulers.splice(0)) {
    await scheduler.stop({ timeoutMs: 1_000 });
  }
  setFallbackGatewayContextResolver(() => undefined);
});

describe("maintenance scheduler request-scope isolation (T-1211)", () => {
  it("does not leak a role: node scope from a registered job into a later job dispatching agent", async () => {
    const context = createFallbackContext("engram-agent-run-1");
    setFallbackGatewayContext(context);
    const nodeScope = createNodeScope(context);

    // Negative control: direct agent dispatch inside role: node is still refused.
    await expect(
      withPluginRuntimeGatewayRequestScope(nodeScope, () =>
        serverPluginsTesting.dispatchGatewayMethod("agent", {
          message: "sleep",
          idempotencyKey: "engram-agent-run-1",
        }),
      ),
    ).rejects.toThrow("unauthorized role: node");

    const scheduler = startMaintenanceScheduler({
      jobs: [],
      acceptRegistrations: true,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    schedulers.push(scheduler);

    let resolveTargetJob!: (value: {
      scope: PluginRuntimeGatewayRequestScope | undefined;
      payload?: unknown;
      error?: unknown;
    }) => void;
    const targetJobDone = new Promise<{
      scope: PluginRuntimeGatewayRequestScope | undefined;
      payload?: unknown;
      error?: unknown;
    }>((resolve) => {
      resolveTargetJob = resolve;
    });

    // Simulate a job already scheduled before the node-scoped registration
    // (like engram-memory-scan registered at boot).
    cleanups.push(
      registerMaintenanceJob({
        name: "later-agent-job",
        label: "Later agent job",
        description: "Dispatches agent through the gateway.",
        intervalMs: 40,
        run: async () => {
          const scope = getPluginRuntimeGatewayRequestScope();
          try {
            const payload = await serverPluginsTesting.dispatchGatewayMethod("agent", {
              message: "sleep",
              idempotencyKey: "engram-agent-run-1",
            });
            resolveTargetJob({ scope, payload });
          } catch (error) {
            resolveTargetJob({ scope, error });
          }
        },
      }),
    );

    // Simulate the live mai trigger: a lazy job (like served-file-cleanup)
    // first registers inside a role: "node" WS request, calling arm() and
    // replacing the scheduler's sole shared setTimeout.
    cleanups.push(
      withPluginRuntimeGatewayRequestScope(nodeScope, () =>
        registerMaintenanceJob({
          name: "node-registered-job",
          label: "Node-registered job",
          description: "Registered inside a Sidekick node request scope.",
          intervalMs: 15,
          run: () => {},
        }),
      ),
    );

    const outcome = await targetJobDone;
    expect(outcome.error).toBeUndefined();
    expect(outcome.scope).toBeUndefined();
    expect(outcome.payload).toMatchObject({ runId: "engram-agent-run-1", status: "accepted" });
  });
});
