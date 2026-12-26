import { beforeEach, describe, expect, it, vi } from "vitest";
import { getAppCredentialStore } from "../../apps/app-credential.js";
import type { PlayerOnePluginApi } from "../../plugins/types.js";
import { ADMIN_SCOPE, APPROVALS_SCOPE, PAIRING_SCOPE, READ_SCOPE, WRITE_SCOPE } from "../method-scopes.js";
import { appConnectionMark } from "../server/ws-connection/app-credential-connect.js";
import { flowRunStarterOrigin, gatewayRuntimeParams } from "./flow-run-starter.js";

const startArtifactRun = vi.hoisted(() =>
  vi.fn(async () => ({
    id: "run-1",
    workspaceId: "ws",
    flowName: "demo",
    status: "running",
    createdAt: new Date(0).toISOString(),
  })),
);

vi.mock("../../flowdown/runtime/artifact-runner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../flowdown/runtime/artifact-runner.js")>()),
  startArtifactRun,
}));

vi.mock("../../flowdown/ingress/channel-provider-reconciler.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../flowdown/ingress/channel-provider-reconciler.js")>()),
  startChannelProviderReconciler: vi.fn(),
}));

const { registerFlowRuntimeGateway } = await import("./flowRuntimeGateway.js");
const { registerFlowTriggerGateway } = await import("./flowTriggerRuntime.js");
const { registerFlowProviderGateway } = await import("./flowProviderRuntime.js");

type RegisteredHandler = (opts: {
  params: Record<string, unknown>;
  respond: (ok: boolean, payload?: unknown) => void;
  client?: unknown;
}) => Promise<void>;

function createFlowStartHandler(): RegisteredHandler {
  const registered = new Map<string, RegisteredHandler>();
  const api = {
    registerGatewayMethod: (method: string, handler: RegisteredHandler) => {
      registered.set(method, handler);
    },
    runtime: {},
  } as unknown as PlayerOnePluginApi;
  registerFlowRuntimeGateway(api);
  const handler = registered.get("flow.runs.start");
  if (!handler) {
    throw new Error("flow.runs.start handler not registered");
  }
  return handler;
}

async function callFlowStart(handler: RegisteredHandler, client: unknown) {
  let result: { ok: boolean; payload?: unknown } | undefined;
  await handler({
    params: {
      workspaceId: "ws",
      flowName: "demo",
      artifact: { command: "node", args: ["-e", "console.log('ok')"] },
    },
    client,
    respond: (ok, payload) => {
      result = { ok, payload };
    },
  });
  return result;
}

describe("flow.runs.start caller check for caller-supplied artifacts", () => {
  beforeEach(() => {
    startArtifactRun.mockClear();
  });

  it("refuses a write-only device connection without operator.admin", async () => {
    const handler = createFlowStartHandler();
    const res = await callFlowStart(handler, {
      connect: {
        role: "operator",
        scopes: [READ_SCOPE, WRITE_SCOPE],
        client: { id: "player-one-control-ui", mode: "webchat", version: "1.0.0", platform: "web" },
      },
    });
    expect(res?.ok).toBe(false);
    expect((res?.payload as { message?: string } | undefined)?.message).toContain("artifact_requires_owner");
    expect(startArtifactRun).not.toHaveBeenCalled();
  });

  it("allows owner web, phone, CLI, and owner-minted app connections", async () => {
    const handler = createFlowStartHandler();
    const fullScopes = [ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE, APPROVALS_SCOPE, PAIRING_SCOPE];
    const ownerAppRecord = getAppCredentialStore().mint({
      ref: { source: "arc", name: "arc-live" },
      title: "Live arc",
      mintedByOwner: true,
    });
    const allowedClients = [
      {
        connect: {
          role: "operator",
          scopes: fullScopes,
          client: { id: "player-one-control-ui", mode: "webchat", version: "1.0.0", platform: "web" },
        },
      },
      {
        connect: {
          role: "operator",
          scopes: fullScopes,
          client: { id: "player-one-ios", mode: "ui", version: "1.0.0", platform: "ios" },
        },
        internal: { platformToken: { subject: "u1", deviceId: "d1", end: () => {} } },
      },
      {
        connect: {
          role: "operator",
          scopes: [ADMIN_SCOPE],
          client: { id: "cli", mode: "cli", version: "1.0.0", platform: "linux" },
        },
      },
      {
        connect: {
          role: "operator",
          scopes: [READ_SCOPE, WRITE_SCOPE],
          client: { id: "player-one-app", mode: "app", version: "1.0.0", platform: "web" },
        },
        internal: { app: appConnectionMark(ownerAppRecord) },
      },
    ];
    for (const client of allowedClients) {
      startArtifactRun.mockClear();
      const res = await callFlowStart(handler, client);
      expect(res?.ok).toBe(true);
      expect(startArtifactRun).toHaveBeenCalledTimes(1);
    }
  });

  it("caps flow run starter origin to api for a write-only device connection, leaving owner connections uncapped", () => {
    const writeOnlyDevice = {
      connect: {
        role: "operator" as const,
        scopes: [READ_SCOPE, WRITE_SCOPE],
        client: { id: "player-one-control-ui", mode: "webchat", version: "1.0.0", platform: "web" },
      },
    };
    const writeOnlyParams = gatewayRuntimeParams({ workspaceId: "ws", flowName: "demo" }, writeOnlyDevice as never);
    expect(writeOnlyParams.__starterOrigin).toBe("api");
    expect(flowRunStarterOrigin(writeOnlyParams)).toBe("api");

    const ownerDevice = {
      connect: {
        role: "operator" as const,
        scopes: [ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE],
        client: { id: "player-one-control-ui", mode: "webchat", version: "1.0.0", platform: "web" },
      },
    };
    const ownerParams = gatewayRuntimeParams({ workspaceId: "ws", flowName: "demo" }, ownerDevice as never);
    expect(ownerParams.__starterOrigin).toBeUndefined();
    expect(flowRunStarterOrigin(ownerParams)).toBeNull();
  });

  it("refuses a write-only device connection on flowdown.dispatch_channel_event and flow.events.emit", async () => {
    const registered = new Map<string, RegisteredHandler>();
    const api = {
      config: {},
      logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
      on: vi.fn(),
      registerGatewayMethod: (method: string, handler: RegisteredHandler) => {
        registered.set(method, handler);
      },
      runtime: {},
    } as unknown as PlayerOnePluginApi;
    registerFlowTriggerGateway(api);
    registerFlowProviderGateway(api);

    const writeOnlyDevice = {
      connect: {
        role: "operator",
        scopes: [READ_SCOPE, WRITE_SCOPE],
        client: { id: "player-one-control-ui", mode: "webchat", version: "1.0.0", platform: "web" },
      },
    };

    let channelRes: { ok: boolean; payload?: unknown } | undefined;
    await registered.get("flowdown.dispatch_channel_event")!({
      params: { message: { channel: "telegram", text: "hi" } },
      client: writeOnlyDevice,
      respond: (ok, payload) => {
        channelRes = { ok, payload };
      },
    });
    expect(channelRes?.ok).toBe(false);
    expect((channelRes?.payload as { message?: string } | undefined)?.message).toContain("owner connection");

    let eventRes: { ok: boolean; payload?: unknown } | undefined;
    await registered.get("flow.events.emit")!({
      params: { providerId: "prov-1", type: "channel.message", payload: {} },
      client: writeOnlyDevice,
      respond: (ok, payload) => {
        eventRes = { ok, payload };
      },
    });
    expect(eventRes?.ok).toBe(false);
    expect((eventRes?.payload as { message?: string } | undefined)?.message).toContain("owner connection");
  });
});
