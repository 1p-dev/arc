import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getDefaultConfig,
  isSafeRelativeBootstrapPath,
  resolveWorkspaceCustomBootstrapPath,
  writePromptConfig,
} from "../agents/prompt-config/config.js";
import { promptConfigHandlers } from "../agents/prompt-config/rpc.js";
import { buildBootstrapBlock } from "../agents/prompt/bootstrap-section.js";
import { agentManagementHandlers } from "../agents/registry/management-rpc.js";
import { registerAgentToolsRpc } from "../agents/tools/rpc.js";
import { registerJobRpcs } from "../jobs/rpc-job.js";
import type { PlayerOnePluginApi } from "../plugins/types.js";
import { ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE } from "./method-scopes.js";
import { registerRuntimeMethod } from "./player-one-registrations/runtime/registerRuntimeMethod.js";
import { AGENT_TOOL_CLIENT_DISPLAY_NAME, GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES } from "./protocol/client-info.js";
import { operatorHandlers } from "./server-methods/operator.js";
import type { GatewayClient } from "./server-methods/types.js";
import { workspaceHandlers } from "./server-methods/workspace.js";

const workspaceGetMock = vi.hoisted(() => vi.fn());

vi.mock("../workspaces/manager.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../workspaces/manager.js")>()),
  workspaceGet: workspaceGetMock,
}));

vi.mock("../flowdown/ingress/channel-provider-reconciler.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../flowdown/ingress/channel-provider-reconciler.js")>()),
  startChannelProviderReconciler: vi.fn(),
  reconcileChannelProvidersOnce: vi.fn(),
}));

const { registerFlowProviderGateway } = await import("./player-one-registrations/flowProviderRuntime.js");
const { registerFlowRuntimeGateway } = await import("./player-one-registrations/flowRuntimeGateway.js");
const { registerFlowTriggerGateway } = await import("./player-one-registrations/flowTriggerRuntime.js");

type RpcHandler = (args: {
  params?: Record<string, unknown>;
  respond: (ok: boolean, payload?: unknown) => void;
  client?: GatewayClient | null;
}) => Promise<void> | void;

const WRITE_ONLY_DEVICE = {
  connect: {
    minProtocol: 3,
    maxProtocol: 3,
    role: "operator",
    scopes: [READ_SCOPE, WRITE_SCOPE],
    client: { id: "player-one-control-ui", mode: "ui", version: "1.0.0", platform: "web" },
  },
} as GatewayClient;

const OWNER_DEVICE = {
  connect: {
    minProtocol: 3,
    maxProtocol: 3,
    role: "operator",
    scopes: [ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE],
    client: { id: "player-one-control-ui", mode: "ui", version: "1.0.0", platform: "web" },
  },
} as GatewayClient;

async function invoke(handler: RpcHandler, params: Record<string, unknown>, client: GatewayClient) {
  let result: { ok: boolean; payload?: unknown } | undefined;
  await handler({
    params,
    client,
    respond: (ok, payload) => {
      result = { ok, payload };
    },
  });
  return result!;
}

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("owner caller checks on sibling gateway RPCs", () => {
  it("refuses write-only devices on flow provider lifecycle RPCs", async () => {
    const registered = new Map<string, RpcHandler>();
    const api = {
      config: {},
      logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
      registerGatewayMethod: (name: string, handler: RpcHandler) => {
        registered.set(name, handler);
      },
    } as unknown as PlayerOnePluginApi;
    registerFlowProviderGateway(api);

    for (const [method, params] of [
      ["flow.providers.register", {}],
      ["flow.providers.sample", { providerId: "prov-1" }],
      ["flow.providers.start", { providerId: "prov-1" }],
      ["flow.providers.stop", { providerId: "prov-1" }],
      ["flow.providers.restart", { providerId: "prov-1" }],
      ["flow.providers.setState", { providerId: "prov-1", state: "active" }],
      ["flow.providers.killAll", {}],
      ["flow.providerState.set", { providerId: "prov-1", key: "cursor", value: "1" }],
      ["flow.providerState.delete", { providerId: "prov-1", key: "cursor" }],
    ] as const) {
      const res = await invoke(registered.get(method)!, { ...params }, WRITE_ONLY_DEVICE);
      expect(res.ok, method).toBe(false);
      expect((res.payload as { message?: string } | undefined)?.message).toContain("owner connection");
    }

    const triggerRegistered = new Map<string, RpcHandler>();
    registerFlowTriggerGateway({
      config: {},
      logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
      on: vi.fn(),
      registerGatewayMethod: (name: string, handler: RpcHandler) => {
        triggerRegistered.set(name, handler);
      },
    } as unknown as PlayerOnePluginApi);
    for (const [method, params] of [
      ["flowdown.triggers.setState", { id: "sub-1", state: "disabled" }],
      ["flowdown.triggers.killAll", {}],
      ["flowdown.triggers.reregisterFlow", { workspaceId: "ws", flowName: "demo" }],
      ["flowdown.triggers.unregisterFlow", { flowName: "demo" }],
    ] as const) {
      const res = await invoke(triggerRegistered.get(method)!, { ...params }, WRITE_ONLY_DEVICE);
      expect(res.ok, method).toBe(false);
      expect((res.payload as { message?: string } | undefined)?.message).toContain("owner connection");
    }
  });

  it("refuses grantless gateway RPC calls across all run-scoped flow.runtime.* verbs", async () => {
    const registered = new Map<string, RpcHandler>();
    const api = {
      config: {},
      logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
      registerGatewayMethod: (name: string, handler: RpcHandler) => {
        registered.set(name, handler);
      },
      runtime: {},
    } as unknown as PlayerOnePluginApi;
    registerFlowRuntimeGateway(api);

    for (const [method, params] of [
      ["flow.runtime.log", { runId: "run-1", level: "error", message: "boom" }],
      ["flow.runtime.updateStatus", { runId: "run-1", status: "failed" }],
      ["flow.runtime.setProgress", { runId: "run-1", progress: 50 }],
      ["flow.runtime.emitEvent", { runId: "run-1", type: "done", payload: {} }],
      ["flow.runtime.saveResult", { runId: "run-1", result: {} }],
      ["flow.runtime.heartbeat", { runId: "run-1" }],
      ["flow.runtime.callAgent", { runId: "run-1", prompt: "hi" }],
      ["flow.runtime.injectIntoSession", { runId: "run-1", sessionKey: "agent:main:main", text: "hi" }],
      [
        "flow.runtime.credentials.request",
        { runId: "run-1", binding: "mail", request: { url: "https://example.com" }, __grantValidated: true },
      ],
      ["flow.runtime.credentials.use", { runId: "run-1", binding: "mail", request: { url: "https://example.com" } }],
      ["flow.runtime.credentials.release", { runId: "run-1", binding: "mail" }],
      ["flow.runtime.tools.call", { runId: "run-1", name: "job_list", input: {} }],
      ["flow.runtime.tools.probe", { runId: "run-1", name: "operator_notify", live: true }],
    ] as const) {
      const res = await invoke(registered.get(method)!, { ...params }, WRITE_ONLY_DEVICE);
      expect(res.ok, method).toBe(false);
      expect((res.payload as { message?: string } | undefined)?.message).toContain("capabilityGrant");
    }

    const dryProbe = await invoke(
      registered.get("flow.runtime.tools.probe")!,
      { name: "operator_notify", live: false },
      OWNER_DEVICE,
    );
    expect(dryProbe.ok).toBe(true);

    const v4Registered = new Map<string, RpcHandler>();
    const v4Api = {
      registerGatewayMethod: (name: string, handler: RpcHandler) => {
        v4Registered.set(name, handler);
      },
    } as unknown as PlayerOnePluginApi;
    registerRuntimeMethod(v4Api, "flow.runtime.askFlow", async () => ({ ok: true }));
    registerRuntimeMethod(v4Api, "flow.runtime.state.set", async () => ({ ok: true }));
    registerRuntimeMethod(v4Api, "flow.runtime.asks.list", async () => ({ asks: [] }));

    for (const method of ["flow.runtime.askFlow", "flow.runtime.state.set"] as const) {
      const res = await invoke(
        v4Registered.get(method)!,
        { runId: "run-1", __grantValidated: true },
        WRITE_ONLY_DEVICE,
      );
      expect(res.ok, method).toBe(false);
      expect((res.payload as { message?: string } | undefined)?.message).toContain("capabilityGrant");
    }
    const writeOnlyAsks = await invoke(v4Registered.get("flow.runtime.asks.list")!, {}, WRITE_ONLY_DEVICE);
    expect(writeOnlyAsks.ok).toBe(false);
    expect((writeOnlyAsks.payload as { message?: string } | undefined)?.message).toContain("owner connection");

    const ownerAsks = await invoke(v4Registered.get("flow.runtime.asks.list")!, {}, OWNER_DEVICE);
    expect(ownerAsks.ok).toBe(true);

    registerRuntimeMethod(v4Api, "webhook.list", async () => ({ endpoints: [] }));
    registerRuntimeMethod(v4Api, "webhook.endpoint.revoke", async () => ({ revoked: true }));

    const agentToolClient = {
      connect: {
        minProtocol: 3,
        maxProtocol: 3,
        role: "operator",
        scopes: [WRITE_SCOPE],
        client: {
          id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT,
          displayName: AGENT_TOOL_CLIENT_DISPLAY_NAME,
          mode: GATEWAY_CLIENT_MODES.BACKEND,
          version: "1.0.0",
          platform: "linux",
        },
      },
      internal: { allowMessageOrigin: true },
    } as GatewayClient;

    const loopbackClient = {
      connect: {
        minProtocol: 3,
        maxProtocol: 3,
        role: "operator",
        scopes: [ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE],
        client: {
          id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT,
          mode: GATEWAY_CLIENT_MODES.BACKEND,
          version: "1.0.0",
          platform: "linux",
        },
      },
    } as GatewayClient;

    const spoofedWriteOnlyBackend = {
      connect: {
        minProtocol: 3,
        maxProtocol: 3,
        role: "operator",
        scopes: [WRITE_SCOPE],
        client: {
          id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT,
          displayName: AGENT_TOOL_CLIENT_DISPLAY_NAME,
          mode: GATEWAY_CLIENT_MODES.BACKEND,
          version: "1.0.0",
          platform: "linux",
        },
      },
    } as GatewayClient;

    for (const method of ["webhook.list", "webhook.endpoint.revoke"] as const) {
      expect((await invoke(v4Registered.get(method)!, {}, agentToolClient)).ok, `${method} agent tool`).toBe(true);
      expect((await invoke(v4Registered.get(method)!, {}, loopbackClient)).ok, `${method} loopback`).toBe(true);
      expect((await invoke(v4Registered.get(method)!, {}, OWNER_DEVICE)).ok, `${method} owner`).toBe(true);
      expect((await invoke(v4Registered.get(method)!, {}, WRITE_ONLY_DEVICE)).ok, `${method} write-only`).toBe(false);
      expect((await invoke(v4Registered.get(method)!, {}, spoofedWriteOnlyBackend)).ok, `${method} spoofed`).toBe(
        false,
      );
    }
  });

  it("refuses write-only devices on prompt-config mutations and inspect, and keeps custom bootstrap paths inside workspace", async () => {
    for (const [method, params] of [
      ["prompt-config.set", { agentId: "main", config: getDefaultConfig("main") }],
      ["prompt-config.update-skills", { agentId: "main", skills: { forceLoaded: [], hinted: [] } }],
      ["prompt-config.copy", { fromAgentId: "main", toAgentId: "other" }],
      ["prompt-config.inspect", { agentId: "main" }],
    ] as const) {
      const handler = promptConfigHandlers[method] as unknown as RpcHandler;
      const res = await invoke(handler, { ...params }, WRITE_ONLY_DEVICE);
      expect(res.ok, method).toBe(false);
      expect(res.payload).toMatchObject({ error: "owner_only" });
    }

    const root = await fs.mkdtemp(path.join(os.tmpdir(), "prompt-config-path-"));
    tempDirs.push(root);
    const workspaceDir = path.join(root, "workspace");
    await fs.mkdir(workspaceDir, { recursive: true });
    const insideFile = path.join(workspaceDir, "NOTES.md");
    const outsideFile = path.join(root, "outside.txt");
    await fs.writeFile(insideFile, "inside", "utf-8");
    await fs.writeFile(outsideFile, "outside", "utf-8");
    await fs.symlink(outsideFile, path.join(workspaceDir, "escape-link.md"));

    expect(isSafeRelativeBootstrapPath("NOTES.md")).toBe(true);
    expect(isSafeRelativeBootstrapPath("../outside.txt")).toBe(false);
    expect(isSafeRelativeBootstrapPath("/etc/hosts")).toBe(false);

    expect(await resolveWorkspaceCustomBootstrapPath(workspaceDir, "NOTES.md")).toBe(await fs.realpath(insideFile));
    expect(await resolveWorkspaceCustomBootstrapPath(workspaceDir, "../outside.txt")).toBeNull();
    expect(await resolveWorkspaceCustomBootstrapPath(workspaceDir, "escape-link.md")).toBeNull();

    const cfg = getDefaultConfig("main");
    cfg.bootstrap.custom = [{ path: "../outside.txt", enabled: true }];
    await expect(writePromptConfig(workspaceDir, cfg)).rejects.toThrow("invalid_custom_bootstrap_path");

    const promptBlock = await buildBootstrapBlock({
      promptConfig: {
        ...getDefaultConfig("main"),
        bootstrap: {
          standard: {},
          custom: [
            { path: "NOTES.md", enabled: true },
            { path: "../outside.txt", enabled: true },
            { path: "escape-link.md", enabled: true },
          ],
        },
      },
      workspaceDir,
      rendersHierarchy: true,
    });
    expect(promptBlock).toContain("inside");
    expect(promptBlock).not.toContain("outside");
  });

  it("refuses write-only devices mutating agent workspaces, deleting workspaces, or adding mounts", async () => {
    workspaceGetMock.mockResolvedValue({
      id: "ws-main",
      kind: "agent",
      agentId: "main",
      localPath: "/tmp/ws-main",
    });

    for (const [method, params] of [
      ["workspace.files.upload", { workspaceId: "ws-main", path: "AGENTS.md", contentBase64: "aGk=" }],
      ["workspace.files.mkdir", { workspaceId: "ws-main", path: "sub" }],
      ["workspace.files.delete", { workspaceId: "ws-main", path: "notes.md" }],
      ["workspace.files.rename", { workspaceId: "ws-main", path: "notes.md", newName: "notes2.md" }],
      ["workspace.files.move", { workspaceId: "ws-main", path: "notes.md", destPath: "sub/notes.md" }],
      ["workspace.delete", { workspaceId: "ws-main" }],
      ["workspace.mount.add", { workspaceId: "ws-main", remoteId: "r1", remotePath: "/", direction: "pull" }],
    ] as const) {
      const handler = workspaceHandlers[method] as unknown as RpcHandler;
      const res = await invoke(handler, { ...params }, WRITE_ONLY_DEVICE);
      expect(res.ok, method).toBe(false);
      expect(res.payload).toMatchObject({ error: "owner_only" });
    }
  });

  it("refuses write-only devices on mutating job RPCs", async () => {
    const registered = new Map<string, RpcHandler>();
    const api = {
      config: {},
      logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
      registerGatewayMethod: (name: string, handler: RpcHandler) => {
        registered.set(name, handler);
      },
      runtime: { subagent: { run: vi.fn() } },
    } as unknown as PlayerOnePluginApi;
    registerJobRpcs(api);

    for (const [method, params] of [
      ["job.taskAdd", { jobId: "j1", title: "t", description: "d" }],
      ["job.resume", { jobId: "j1" }],
      ["job.run", { jobId: "j1", task: "do work" }],
      ["job.runStart", { jobId: "j1", runId: "r1" }],
      ["job.approvePlan", { jobId: "j1", taskId: "t1" }],
      ["job.rejectPlan", { jobId: "j1", taskId: "t1", reason: "no" }],
      ["job.retryTask", { jobId: "j1", taskId: "t1" }],
      ["job.workspaces.update", { jobId: "j1", workspaces: [] }],
      ["job.workspace.upload", { jobId: "j1", path: "a.txt", contentBase64: "YQ==" }],
      ["job.delete", { jobId: "j1", reason: "cleanup" }],
      ["job.runDelete", { jobId: "j1", runId: "r1" }],
      ["job.close", { jobId: "j1" }],
      ["job.cancel", { jobId: "j1" }],
      ["job.clear", {}],
      ["job.operatorInbox", {}],
      ["job.operatorMarkRead", { jobId: "j1" }],
    ] as const) {
      const res = await invoke(registered.get(method)!, { ...params }, WRITE_ONLY_DEVICE);
      expect(res.ok, method).toBe(false);
      expect(res.payload).toMatchObject({ error: "owner_only" });
    }
  });

  it("refuses write-only devices on agent tool policy and agent management RPCs", async () => {
    const toolsRegistered = new Map<string, RpcHandler>();
    registerAgentToolsRpc({
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      registerGatewayMethod: (name, handler) => {
        toolsRegistered.set(name, handler as unknown as RpcHandler);
      },
    });

    for (const [method, params] of [
      ["agent.tools.set", { agentId: "main", group: "coding" }],
      ["agent.tools.staleName.remove", { name: "old_tool" }],
    ] as const) {
      const res = await invoke(toolsRegistered.get(method)!, { ...params }, WRITE_ONLY_DEVICE);
      expect(res.ok, method).toBe(false);
      expect(res.payload).toMatchObject({ error: "owner_only" });
    }

    for (const [method, params] of [
      ["agent.profile.update", { agentId: "main", role: "worker" }],
      ["agent.avatar.upload", { agentId: "main", dataUrl: "data:image/png;base64,AA==" }],
      ["agent.forge.commit", { draft: { title: "t", description: "d", roleBody: "r" } }],
      ["agent.delete", { agentId: "helper" }],
    ] as const) {
      const handler = agentManagementHandlers[method] as unknown as RpcHandler;
      const res = await invoke(handler, { ...params }, WRITE_ONLY_DEVICE);
      expect(res.ok, method).toBe(false);
      expect(res.payload).toMatchObject({ error: "owner_only" });
    }
  });

  it("refuses write-only devices on sibling operator.* request and action RPCs", async () => {
    for (const [method, params] of [
      ["operator.listRequests", {}],
      ["operator.getRequest", { requestId: "req-1" }],
      ["operator.cancelRequest", { requestId: "req-1" }],
      ["operator.explainRequest", { requestId: "req-1" }],
      ["operator.claimAction", { requestId: "req-1" }],
      ["operator.finaliseAction", { requestId: "req-1", claimToken: "tok" }],
      ["operator.releaseAction", { requestId: "req-1", claimToken: "tok" }],
    ] as const) {
      const handler = operatorHandlers[method] as unknown as RpcHandler;
      const res = await invoke(handler, { ...params }, WRITE_ONLY_DEVICE);
      expect(res.ok, method).toBe(false);
      expect(res.payload).toMatchObject({ error: "operator_only" });
    }
  });
});
