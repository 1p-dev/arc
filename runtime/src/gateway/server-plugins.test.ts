import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import {
  createProjectPoolFixture,
  DEFAULT_POOL_ACCOUNT,
  LOCAL_POOL_ACCOUNT,
} from "../../test/helpers/project-pools.js";
import type { PluginRegistry } from "../plugins/registry.js";
import type { PluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import type { PluginRuntime } from "../plugins/runtime/types.js";
import type { PluginDiagnostic } from "../plugins/types.js";
import { setSessionProjectId } from "../projects/store.js";
import type { GatewayRequestContext, GatewayRequestOptions } from "./server-methods/types.js";

const loadPlayerOnePlugins = vi.hoisted(() => vi.fn());
const resolveGatewayStartupPluginIds = vi.hoisted(() => vi.fn(() => ["discord", "telegram"]));
const primeConfiguredBindingRegistry = vi.hoisted(() => vi.fn(() => ({ bindingCount: 0, channelCount: 0 })));
type HandleGatewayRequestOptions = GatewayRequestOptions & {
  extraHandlers?: Record<string, unknown>;
};
const handleGatewayRequest = vi.hoisted(() => vi.fn(async (_opts: HandleGatewayRequestOptions) => {}));
const spawnSubagentDirect = vi.hoisted(() =>
  vi.fn(async (params: { sessionKey?: string }) => ({
    status: "accepted" as const,
    runId: "spawn-run-1",
    childSessionKey: params.sessionKey ?? "agent:worker:subagent:generated",
  })),
);
const executeAgentChat = vi.hoisted(() => vi.fn());
const createAgentChatRuntime = vi.hoisted(() => vi.fn(() => executeAgentChat));

vi.mock("../plugins/loader.js", () => ({
  loadPlayerOnePlugins,
}));

vi.mock("../plugins/channel-plugin-ids.js", () => ({
  resolveGatewayStartupPluginIds,
}));

vi.mock("../channels/plugins/binding-registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../channels/plugins/binding-registry.js")>();
  return {
    ...actual,
    primeConfiguredBindingRegistry,
  };
});

vi.mock("./server-methods.js", () => ({
  handleGatewayRequest,
}));

vi.mock("../agents/subagent-spawn.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/subagent-spawn.js")>();
  return { ...actual, spawnSubagentDirect };
});

vi.mock("../agents/team-chat/runtime.js", () => ({
  createAgentChatRuntime,
}));

vi.mock("../channels/registry.js", () => ({
  CHAT_CHANNEL_ORDER: [],
  CHANNEL_IDS: [],
  listChatChannels: () => [],
  listChatChannelAliases: () => [],
  getChatChannelMeta: () => null,
  normalizeChatChannelId: () => null,
  normalizeChannelId: () => null,
  normalizeAnyChannelId: () => null,
  formatChannelPrimerLine: () => "",
  formatChannelSelectionLine: () => "",
}));

const createRegistry = (diagnostics: PluginDiagnostic[]): PluginRegistry => ({
  plugins: [],
  tools: [],
  hooks: [],
  typedHooks: [],
  channels: [],
  channelSetups: [],
  commands: [],
  providers: [],
  speechProviders: [],
  mediaUnderstandingProviders: [],
  imageGenerationProviders: [],
  webSearchProviders: [],
  gatewayHandlers: {},
  httpRoutes: [],
  cliRegistrars: [],
  services: [],
  conversationBindingResolvedHandlers: [],
  diagnostics,
});

type ServerPluginsModule = typeof import("./server-plugins.js");
type PluginRuntimeModule = typeof import("../plugins/runtime/index.js");
type GatewayRequestScopeModule = typeof import("../plugins/runtime/gateway-request-scope.js");
type MethodScopesModule = typeof import("./method-scopes.js");

let serverPluginsModule: ServerPluginsModule;
let runtimeModule: PluginRuntimeModule;
let gatewayRequestScopeModule: GatewayRequestScopeModule;
let methodScopesModule: MethodScopesModule;

function createTestContext(label: string): GatewayRequestContext {
  return { label } as unknown as GatewayRequestContext;
}

function getLastDispatchedContext(): GatewayRequestContext | undefined {
  const call = handleGatewayRequest.mock.calls.at(-1)?.[0];
  return call?.context;
}

function getLastDispatchedParams(): Record<string, unknown> | undefined {
  const call = handleGatewayRequest.mock.calls.at(-1)?.[0];
  return call?.req?.params as Record<string, unknown> | undefined;
}

function getLastDispatchedClientScopes(): string[] {
  const call = handleGatewayRequest.mock.calls.at(-1)?.[0];
  const scopes = call?.client?.connect?.scopes;
  return Array.isArray(scopes) ? scopes : [];
}

function getLastDispatchedClientInternal(): Record<string, unknown> | undefined {
  const call = handleGatewayRequest.mock.calls.at(-1)?.[0];
  return call?.client?.internal;
}

async function loadTestModules() {
  serverPluginsModule = await import("./server-plugins.js");
  runtimeModule = await import("../plugins/runtime/index.js");
  gatewayRequestScopeModule = await import("../plugins/runtime/gateway-request-scope.js");
  methodScopesModule = await import("./method-scopes.js");
}

async function createSubagentRuntime(
  serverPlugins: ServerPluginsModule,
  cfg: Record<string, unknown> = {},
): Promise<PluginRuntime["subagent"]> {
  const log = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
  loadPlayerOnePlugins.mockReturnValue(createRegistry([]));
  serverPlugins.loadGatewayPlugins({
    cfg,
    workspaceDir: "/tmp",
    log,
    coreGatewayHandlers: {},
    baseMethods: [],
  });
  const call = loadPlayerOnePlugins.mock.calls.at(-1)?.[0] as
    | { runtimeOptions?: { allowGatewaySubagentBinding?: boolean } }
    | undefined;
  if (call?.runtimeOptions?.allowGatewaySubagentBinding !== true) {
    throw new Error("Expected loadGatewayPlugins to opt into gateway subagent binding");
  }
  return runtimeModule.createPluginRuntime({ allowGatewaySubagentBinding: true }).subagent;
}

async function reloadServerPluginsModule(): Promise<ServerPluginsModule> {
  vi.resetModules();
  await loadTestModules();
  return serverPluginsModule;
}

beforeAll(async () => {
  await loadTestModules();
});

beforeEach(() => {
  loadPlayerOnePlugins.mockReset();
  resolveGatewayStartupPluginIds.mockReset().mockReturnValue(["discord", "telegram"]);
  primeConfiguredBindingRegistry.mockClear().mockReturnValue({ bindingCount: 0, channelCount: 0 });
  handleGatewayRequest.mockReset();
  spawnSubagentDirect.mockClear();
  createAgentChatRuntime.mockClear();
  executeAgentChat.mockReset().mockImplementation(async (args: Record<string, unknown>) => {
    if (args.action === "post") {
      return {
        details: {
          status: "posted",
          postId: "post-1",
          sessionKey: "agent:worker:subagent:job-1-task-1",
          thread: { threadId: "thread-post" },
          teamChatMessages: [{ message: "For later", teamChat: { direction: "outgoing" } }],
        },
      };
    }
    return {
      details: {
        status: "accepted",
        runId: "team-run-1",
        replyId: "reply-1",
        deliveryId: "delivery-1",
        sessionKey: "agent:worker:subagent:job-1-task-1",
        thread: { threadId: "thread-send" },
        teamChatMessages: [{ message: "Act now", teamChat: { direction: "outgoing" } }],
      },
    };
  });
  runtimeModule.clearGatewaySubagentRuntime();
  handleGatewayRequest.mockImplementation(async (opts: HandleGatewayRequestOptions) => {
    switch (opts.req.method) {
      case "agent":
        opts.respond(true, { runId: "run-1" });
        return;
      case "agent.wait":
        opts.respond(true, { status: "ok" });
        return;
      case "sessions.get":
        opts.respond(true, { messages: [] });
        return;
      case "sessions.delete":
        opts.respond(true, {});
        return;
      default:
        opts.respond(true, {});
    }
  });
});

afterEach(() => {
  runtimeModule.clearGatewaySubagentRuntime();
});

describe("loadGatewayPlugins", () => {
  test("logs plugin errors with details", async () => {
    const { loadGatewayPlugins } = serverPluginsModule;
    const diagnostics: PluginDiagnostic[] = [
      {
        level: "error",
        pluginId: "telegram",
        source: "/tmp/telegram/index.ts",
        message: "failed to load plugin: boom",
      },
    ];
    loadPlayerOnePlugins.mockReturnValue(createRegistry(diagnostics));

    const log = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    };

    loadGatewayPlugins({
      cfg: {},
      workspaceDir: "/tmp",
      log,
      coreGatewayHandlers: {},
      baseMethods: [],
    });

    expect(log.error).toHaveBeenCalledWith(
      "[plugins] failed to load plugin: boom (plugin=telegram, source=/tmp/telegram/index.ts)",
    );
    expect(log.warn).not.toHaveBeenCalled();
  });

  test("loads only gateway startup plugin ids", async () => {
    const { loadGatewayPlugins } = serverPluginsModule;
    loadPlayerOnePlugins.mockReturnValue(createRegistry([]));

    const log = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    };

    loadGatewayPlugins({
      cfg: {},
      workspaceDir: "/tmp",
      log,
      coreGatewayHandlers: {},
      baseMethods: [],
    });

    expect(resolveGatewayStartupPluginIds).toHaveBeenCalledWith({
      config: {},
      workspaceDir: "/tmp",
      env: process.env,
    });
    expect(loadPlayerOnePlugins).toHaveBeenCalledWith(
      expect.objectContaining({
        onlyPluginIds: ["discord", "telegram"],
      }),
    );
  });

  test("provides subagent runtime with sessions.get method aliases", async () => {
    const { loadGatewayPlugins } = serverPluginsModule;
    loadPlayerOnePlugins.mockReturnValue(createRegistry([]));

    const log = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    };

    loadGatewayPlugins({
      cfg: {},
      workspaceDir: "/tmp",
      log,
      coreGatewayHandlers: {},
      baseMethods: [],
    });

    const call = loadPlayerOnePlugins.mock.calls.at(-1)?.[0] as
      | { runtimeOptions?: { allowGatewaySubagentBinding?: boolean } }
      | undefined;
    expect(call?.runtimeOptions?.allowGatewaySubagentBinding).toBe(true);
    const subagent = runtimeModule.createPluginRuntime({
      allowGatewaySubagentBinding: true,
    }).subagent;
    expect(typeof subagent?.getSessionMessages).toBe("function");
    expect(typeof subagent?.getSession).toBe("function");
    expect(typeof subagent?.spawn).toBe("function");
    expect(typeof subagent?.send).toBe("function");
  });

  test("preserves whether an agent.wait timeout is a nonterminal wait expiry", async () => {
    handleGatewayRequest.mockImplementationOnce(async (opts: HandleGatewayRequestOptions) => {
      expect(opts.req.method).toBe("agent.wait");
      opts.respond(true, { status: "timeout", waitExpired: true });
    });
    const runtime = await createSubagentRuntime(serverPluginsModule);
    const scope = {
      context: createTestContext("agent-wait-expiry"),
      client: {
        connect: { scopes: ["operator.admin"] },
      } as GatewayRequestOptions["client"],
      isWebchatConnect: () => false,
    } satisfies PluginRuntimeGatewayRequestScope;

    await expect(
      gatewayRequestScopeModule.withPluginRuntimeGatewayRequestScope(scope, () =>
        runtime.waitForRun({ runId: "run-wait-expired", timeoutMs: 50 }),
      ),
    ).resolves.toEqual({ status: "timeout", waitExpired: true });
  });

  test("passes on where a run still waits when agent.wait times out on it", async () => {
    const queued = { lane: "main", queuedAhead: 3, activeCount: 4, queuedAt: 1234 };
    handleGatewayRequest.mockImplementationOnce(async (opts: HandleGatewayRequestOptions) => {
      opts.respond(true, { status: "timeout", waitExpired: true, queued });
    });
    const runtime = await createSubagentRuntime(serverPluginsModule);
    const scope = {
      context: createTestContext("agent-wait-queued"),
      client: {
        connect: { scopes: ["operator.admin"] },
      } as GatewayRequestOptions["client"],
      isWebchatConnect: () => false,
    } satisfies PluginRuntimeGatewayRequestScope;

    await expect(
      gatewayRequestScopeModule.withPluginRuntimeGatewayRequestScope(scope, () =>
        runtime.waitForRun({ runId: "run-queued", timeoutMs: 50 }),
      ),
    ).resolves.toEqual({ status: "timeout", waitExpired: true, queued });
  });

  test("spawns registry-backed plugin workers with typed context", async () => {
    const runtime = await createSubagentRuntime(serverPluginsModule);
    const result = await runtime.spawn({
      requesterSessionKey: "agent:coordinator:subagent:job-1",
      task: "Do the job",
      // The job task's own name and description: the binding must carry both,
      // or the worker chat is named by the task's first line (0.3.239 tenant
      // shakedown, abnormality 2).
      title: "Write alpha.txt",
      description: "The first of two files the job writes.",
      agentId: "worker",
      sessionKey: "agent:worker:subagent:job-1-task-1",
      label: "Task 1",
      routeRole: "coding",
      cleanup: "keep",
      expectsCompletionMessage: false,
      suppressCompletionAnnounce: true,
      inputProvenance: {
        kind: "inter_session",
        sourceSessionKey: "agent:coordinator:subagent:job-1",
        sourceTool: "task_spawn_worker",
      },
      teamChat: {
        record: {
          threadId: "job:job-1:task:task-1",
          fromAgentId: "coordinator",
          fromSessionKey: "agent:coordinator:subagent:job-1",
          toAgentId: "worker",
          toSessionKey: "agent:worker:subagent:job-1-task-1",
          deliveryMode: "wake",
          direction: "incoming",
          jobId: "job-1",
          taskId: "task-1",
        },
        captureReply: false,
      },
    });

    expect(result).toEqual({
      runId: "spawn-run-1",
      childSessionKey: "agent:worker:subagent:job-1-task-1",
    });
    expect(spawnSubagentDirect).toHaveBeenCalledWith(
      expect.objectContaining({
        task: "Do the job",
        title: "Write alpha.txt",
        description: "The first of two files the job writes.",
        agentId: "worker",
        sessionKey: "agent:worker:subagent:job-1-task-1",
        routeRole: "coding",
        mode: "run",
        cleanup: "keep",
        expectsCompletionMessage: false,
        suppressCompletionAnnounce: true,
        teamChat: expect.objectContaining({
          record: expect.objectContaining({ jobId: "job-1", taskId: "task-1" }),
        }),
      }),
      { agentSessionKey: "agent:coordinator:subagent:job-1" },
    );
  });

  test("carries the model and effort a spawner named through to the spawn", async () => {
    // The seam that made an agent-chosen model impossible for job workers:
    // SubagentSpawnParams carried routeRole but neither model nor thinking, so
    // the binding dropped both two frames above a call that accepts them
    // (private-repo/1p/plans/agent-model-choice/details/model-selection-inventory.md).
    const runtime = await createSubagentRuntime(serverPluginsModule);
    await runtime.spawn({
      requesterSessionKey: "agent:coordinator:subagent:job-1",
      task: "Do the job",
      agentId: "worker",
      sessionKey: "agent:worker:subagent:job-1-task-1",
      model: "anthropic/claude-opus-4-8",
      thinking: "xhigh",
      routeRole: "coding",
    });

    expect(spawnSubagentDirect).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "anthropic/claude-opus-4-8",
        thinking: "xhigh",
        // The route stays underneath the named model rather than replacing it.
        routeRole: "coding",
      }),
      { agentSessionKey: "agent:coordinator:subagent:job-1" },
    );
  });

  test("carries the compaction settings a spawner named through to the spawn", async () => {
    // A job's long-lived worker can be created with idle on (session
    // compaction strategies, task 5.3); the spawn writes them before its first
    // turn (agents/subagent-spawn.compaction.test.ts).
    const runtime = await createSubagentRuntime(serverPluginsModule);
    await runtime.spawn({
      requesterSessionKey: "agent:coordinator:subagent:job-1",
      task: "Do the job",
      agentId: "worker",
      sessionKey: "agent:worker:subagent:job-1-task-1",
      compaction: { idle: { enabled: true } },
    });

    expect(spawnSubagentDirect).toHaveBeenCalledWith(
      expect.objectContaining({ compaction: { idle: { enabled: true } } }),
      { agentSessionKey: "agent:coordinator:subagent:job-1" },
    );
  });

  test("hands the spawning turn to the spawn, an origin it states narrowed by the requester's, never widened", async () => {
    const { holdRunTurnOrigin, resetRunTurnOriginsForTest } = await import("../agents/turn-origin.js");
    const runtime = await createSubagentRuntime(serverPluginsModule);
    const spawnAs = async (requesterHolds: "operator" | "contact", stated: "operator" | "contact") => {
      resetRunTurnOriginsForTest();
      holdRunTurnOrigin("run-requester", { origin: requesterHolds, passedOn: false }, "agent:main:whatsapp:group:1");
      vi.mocked(spawnSubagentDirect).mockClear();
      await runtime.spawn({
        requesterSessionKey: "agent:main:whatsapp:group:1",
        task: "Do the job",
        agentId: "worker",
        sessionKey: "agent:worker:subagent:job-1-task-1",
        requesterDeviceTurn: { sessionKey: "agent:main:whatsapp:group:1", origin: { origin: stated, passedOn: false } },
      });
      const call = vi.mocked(spawnSubagentDirect).mock.calls[0] as unknown[] | undefined;
      return call?.[1] as { operatorDeviceTurn?: { origin?: { origin?: string } } } | undefined;
    };

    // A contact's origin the plugin states is kept.
    expect(await spawnAs("operator", "contact")).toEqual({
      agentSessionKey: "agent:main:whatsapp:group:1",
      operatorDeviceTurn: { sessionKey: "agent:main:whatsapp:group:1", origin: { origin: "contact", passedOn: true } },
    });
    // The operator's, stated for a session whose turn is a contact's, is not.
    expect((await spawnAs("contact", "operator"))?.operatorDeviceTurn?.origin?.origin).toBe("contact");
    resetRunTurnOriginsForTest();
  });

  // The review of lane G, G3: the narrowing copied the requester's origin alone, so a plugin's spawn for a
  // scheduled job's turn lost the job a coding harness's door judges.
  test("keeps the requester's scheduled jobs on the spawning turn a plugin states", async () => {
    const { holdRunTurnOrigin, resetRunTurnOriginsForTest } = await import("../agents/turn-origin.js");
    const runtime = await createSubagentRuntime(serverPluginsModule);
    resetRunTurnOriginsForTest();
    holdRunTurnOrigin(
      "run-requester",
      { origin: "operator", passedOn: false, scheduledJobs: ["job-w"] },
      "agent:main:whatsapp:group:1",
    );
    await runtime.spawn({
      requesterSessionKey: "agent:main:whatsapp:group:1",
      task: "Do the job",
      agentId: "worker",
      sessionKey: "agent:worker:subagent:job-1-task-1",
      requesterDeviceTurn: {
        sessionKey: "agent:main:whatsapp:group:1",
        origin: { origin: "operator", passedOn: false },
      },
    });
    const call = vi.mocked(spawnSubagentDirect).mock.calls.at(-1) as unknown[] | undefined;
    expect((call?.[1] as { operatorDeviceTurn?: { origin?: unknown } })?.operatorDeviceTurn?.origin).toMatchObject({
      origin: "operator",
      scheduledJobs: ["job-w"],
    });
    resetRunTurnOriginsForTest();
  });

  test("leaves model and effort absent when the spawner named neither", async () => {
    const runtime = await createSubagentRuntime(serverPluginsModule);
    await runtime.spawn({
      requesterSessionKey: "agent:coordinator:subagent:job-1",
      task: "Do the job",
      agentId: "worker",
      sessionKey: "agent:worker:subagent:job-1-task-1",
      routeRole: "coding",
    });

    const passed = spawnSubagentDirect.mock.calls.at(-1)?.[0] as { model?: string; thinking?: string };
    expect(passed.model).toBeUndefined();
    expect(passed.thinking).toBeUndefined();
  });

  test("maps plugin direct messages onto canonical non-blocking team-chat send", async () => {
    const runtime = await createSubagentRuntime(serverPluginsModule);
    const result = await runtime.send({
      fromSessionKey: "agent:coordinator:subagent:job-1",
      targetSessionKey: "agent:worker:subagent:job-1-task-1",
      message: "Act now",
      jobId: "job-1",
      taskId: "task-1",
      replyTo: ["reply-parent-a", "reply-parent-b"],
      idempotencyKey: "legacy-message-1",
      channel: "telegram",
      accountId: "ops",
      to: "telegram:operator-chat",
      threadId: 42,
      groupId: "group-1",
      groupChannel: "telegram",
      groupSpace: "space-1",
      teamChatChain: { id: "chain-1", hop: 6 },
    });

    expect(createAgentChatRuntime).toHaveBeenCalledWith({
      agentSessionKey: "agent:coordinator:subagent:job-1",
      agentChannel: "telegram",
      agentAccountId: "ops",
      agentTo: "telegram:operator-chat",
      agentThreadId: 42,
      agentGroupId: "group-1",
      agentGroupChannel: "telegram",
      agentGroupSpace: "space-1",
      teamChatChain: { id: "chain-1", hop: 6 },
    });
    expect(executeAgentChat).toHaveBeenCalledWith({
      action: "send",
      sessionKey: "agent:worker:subagent:job-1-task-1",
      message: "Act now",
      jobId: "job-1",
      taskId: "task-1",
      replyTo: ["reply-parent-a", "reply-parent-b"],
      idempotencyKey: "legacy-message-1",
    });
    expect(result).toMatchObject({
      status: "accepted",
      runId: "team-run-1",
      replyId: "reply-1",
      deliveryId: "delivery-1",
      threadId: "thread-send",
      sessionKey: "agent:worker:subagent:job-1-task-1",
      teamChatMessages: [{ message: "Act now" }],
    });
  });

  test("preserves typed outgoing descriptors from canonical non-waking posts", async () => {
    const runtime = await createSubagentRuntime(serverPluginsModule);
    const result = await runtime.post({
      fromSessionKey: "agent:coordinator:subagent:job-1",
      targetSessionKey: "agent:worker:subagent:job-1-task-1",
      message: "For later",
      jobId: "job-1",
      taskId: "task-1",
      idempotencyKey: "mailbox:broadcast-1:worker",
      teamChatChain: { id: "chain-2", hop: 9 },
    });

    expect(createAgentChatRuntime).toHaveBeenCalledWith({
      agentSessionKey: "agent:coordinator:subagent:job-1",
      teamChatChain: { id: "chain-2", hop: 9 },
    });

    expect(executeAgentChat).toHaveBeenCalledWith({
      action: "post",
      sessionKey: "agent:worker:subagent:job-1-task-1",
      message: "For later",
      jobId: "job-1",
      taskId: "task-1",
      idempotencyKey: "mailbox:broadcast-1:worker",
    });
    expect(result).toMatchObject({
      postId: "post-1",
      threadId: "thread-post",
      sessionKey: "agent:worker:subagent:job-1-task-1",
      teamChatMessages: [{ message: "For later" }],
    });
  });

  test("forwards provider and model overrides when the request scope is authorized", async () => {
    const serverPlugins = serverPluginsModule;
    const runtime = await createSubagentRuntime(serverPlugins);
    const scope = {
      context: createTestContext("request-scope-forward-overrides"),
      client: {
        connect: {
          scopes: ["operator.admin"],
        },
      } as GatewayRequestOptions["client"],
      isWebchatConnect: () => false,
    } satisfies PluginRuntimeGatewayRequestScope;

    await gatewayRequestScopeModule.withPluginRuntimeGatewayRequestScope(scope, () =>
      runtime.run({
        sessionKey: "s-override",
        message: "use the override",
        provider: "anthropic",
        model: "claude-haiku-4-5",
        deliver: false,
      }),
    );

    expect(getLastDispatchedParams()).toMatchObject({
      sessionKey: "s-override",
      message: "use the override",
      provider: "anthropic",
      model: "claude-haiku-4-5",
      deliver: false,
    });
  });

  test("files a run on a new key under the calling session's project before the turn is dispatched", async () => {
    const pools = createProjectPoolFixture();
    pools.setUp();
    try {
      setSessionProjectId("agent:main:caller-g1", pools.pooledProjectId);
      setSessionProjectId("agent:main:caller-one-p", pools.playerOneProjectId);
      const runtime = await createSubagentRuntime(serverPluginsModule);
      serverPluginsModule.setFallbackGatewayContext(createTestContext("plugin-run-project"));
      const accountsAtDispatch: Record<string, string[]> = {};
      const recordPoolAtDispatch = async (opts: HandleGatewayRequestOptions) => {
        const key = (opts.req.params as { sessionKey: string }).sessionKey;
        accountsAtDispatch[key] = pools.accountsFor(key);
        opts.respond(true, { runId: "run-1" });
      };
      handleGatewayRequest.mockImplementationOnce(recordPoolAtDispatch);
      handleGatewayRequest.mockImplementationOnce(recordPoolAtDispatch);
      await runtime.run({
        sessionKey: "agent:main:plugin-new-g1",
        message: "go",
        inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:main:caller-g1" },
      });
      await runtime.run({
        sessionKey: "agent:main:plugin-new-one-p",
        message: "go",
        inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:main:caller-one-p" },
      });
      expect(accountsAtDispatch["agent:main:plugin-new-g1"]).toContain(LOCAL_POOL_ACCOUNT);
      expect(accountsAtDispatch["agent:main:plugin-new-g1"]).not.toContain(DEFAULT_POOL_ACCOUNT);
      expect(accountsAtDispatch["agent:main:plugin-new-one-p"]).toContain(DEFAULT_POOL_ACCOUNT);
    } finally {
      pools.tearDown();
    }
  });

  test("forwards typed team-chat context and provenance", async () => {
    const runtime = await createSubagentRuntime(serverPluginsModule);
    serverPluginsModule.setFallbackGatewayContext(createTestContext("team-chat-forwarding"));
    await runtime.run({
      sessionKey: "agent:researcher:subagent:a2a-thread-1",
      message: "Inspect this",
      inputProvenance: {
        kind: "inter_session",
        sourceSessionKey: "agent:main:main",
        sourceTool: "oc_agent_chat",
      },
      teamChat: {
        record: {
          threadId: "thread-1",
          fromAgentId: "main",
          fromSessionKey: "agent:main:main",
          toAgentId: "researcher",
          toSessionKey: "agent:researcher:subagent:a2a-thread-1",
          deliveryMode: "wake",
          direction: "incoming",
        },
        captureReply: true,
      },
    });

    expect(getLastDispatchedParams()).toMatchObject({
      inputProvenance: {
        kind: "inter_session",
        sourceSessionKey: "agent:main:main",
        sourceTool: "oc_agent_chat",
      },
      teamChat: {
        record: { threadId: "thread-1", direction: "incoming" },
        captureReply: true,
      },
    });
  });

  // The review of lane G, G3: a run a plugin starts with a stated origin keeps the target session's jobs
  // beside it, and the jobs it names itself; it can add jobs to judge, never take one away.
  test("narrows a stated origin by the target's report, keeping the jobs of both", async () => {
    const { holdRunTurnOrigin, resetRunTurnOriginsForTest } = await import("../agents/turn-origin.js");
    const runtime = await createSubagentRuntime(serverPluginsModule);
    serverPluginsModule.setFallbackGatewayContext(createTestContext("provenance-jobs"));
    resetRunTurnOriginsForTest();
    const target = "agent:researcher:subagent:a2a-thread-1";
    holdRunTurnOrigin("run-target", { origin: "contact", passedOn: false, scheduledJobs: ["job-w"] }, target);
    await runtime.run({
      sessionKey: target,
      message: "Inspect this",
      inputProvenance: {
        kind: "inter_session",
        sourceSessionKey: "agent:main:main",
        origin: "operator",
        scheduledJobs: ["job-named"],
      },
    });
    expect(getLastDispatchedParams()).toMatchObject({
      inputProvenance: { origin: "contact", scheduledJobs: ["job-named", "job-w"] },
    });
    resetRunTurnOriginsForTest();
  });

  test("forwards the originating destination for a delivered same-session continuation", async () => {
    const runtime = await createSubagentRuntime(serverPluginsModule);
    serverPluginsModule.setFallbackGatewayContext(createTestContext("continuation-delivery"));

    await runtime.run({
      sessionKey: "agent:main:main",
      message: "continue",
      deliver: true,
      channel: "telegram",
      accountId: "primary",
      to: "telegram:42",
      threadId: 7,
    });

    expect(getLastDispatchedParams()).toMatchObject({
      sessionKey: "agent:main:main",
      message: "continue",
      deliver: true,
      channel: "telegram",
      accountId: "primary",
      to: "telegram:42",
      threadId: "7",
    });
  });

  test("forwards explicit Model Router context for a trusted subagent run", async () => {
    const runtime = await createSubagentRuntime(serverPluginsModule);
    serverPluginsModule.setFallbackGatewayContext(createTestContext("voice-routing"));

    await runtime.run({
      sessionKey: "agent:main:voice:call-1",
      message: "prepare voice",
      deliver: false,
      routing: { surface: "voice", voiceMode: true },
    });

    expect(getLastDispatchedParams()).toMatchObject({
      sessionKey: "agent:main:voice:call-1",
      routing: { surface: "voice", voiceMode: true },
    });
  });

  test("routes a run under the scope it declares, ahead of the one its route role gives it", async () => {
    // Flowdown's semantic lint runs on the passthrough agent, whose prepared tasks carry the passthrough route role.
    // Its own scope must reach the agent RPC: a role-derived "passthrough" is answered by the router's capability tier.
    const runtime = await createSubagentRuntime(serverPluginsModule);
    serverPluginsModule.setFallbackGatewayContext(createTestContext("declared-routing-scope"));

    await runtime.run({
      sessionKey: "agent:passthrough:prepared-task:lint-1",
      agentId: "passthrough",
      routeRole: "passthrough",
      routingScope: "flowdown-lint",
      message: ".",
      deliver: false,
    });
    expect(getLastDispatchedParams()).toMatchObject({ routingScope: "flowdown-lint" });

    // A run that declares none still takes the role's scope.
    await runtime.run({
      sessionKey: "agent:passthrough:prepared-task:other-1",
      agentId: "passthrough",
      routeRole: "passthrough",
      message: ".",
      deliver: false,
    });
    expect(getLastDispatchedParams()).toMatchObject({ routingScope: "passthrough" });
  });

  test("marks typed system-entry turns as trusted internal gateway work", async () => {
    const runtime = await createSubagentRuntime(serverPluginsModule);
    serverPluginsModule.setFallbackGatewayContext(createTestContext("voice-system-entry"));

    await runtime.run({
      sessionKey: "agent:main:voice:call-1",
      message: "prepare voice",
      deliver: false,
      inputSystemEntry: {
        type: "mode-change",
        text: "Voice call started.",
        idempotencyKey: "voice-start:attempt-1",
      },
      suppressAssistantDisplay: true,
      clientMessageId: "delivery:voice-start:attempt-1",
    });

    expect(getLastDispatchedParams()).toMatchObject({
      inputSystemEntry: { idempotencyKey: "voice-start:attempt-1" },
      suppressAssistantDisplay: true,
      clientMessageId: "delivery:voice-start:attempt-1",
    });
    expect(getLastDispatchedClientInternal()).toMatchObject({
      allowInternalSystemEntry: true,
    });
    expect(getLastDispatchedClientInternal()).not.toHaveProperty("trustedRunAuthority");
  });

  test("forwards a prepared system-entry batch as one trusted internal run", async () => {
    const runtime = await createSubagentRuntime(serverPluginsModule);
    serverPluginsModule.setFallbackGatewayContext(createTestContext("prepared-system-entries"));

    await runtime.run({
      sessionKey: "agent:passthrough:prepared-task:test-1",
      agentId: "passthrough",
      message: ".",
      deliver: false,
      inputSystemEntries: [
        {
          type: "prepared-agent-attachment",
          text: "FLOW.md source",
          idempotencyKey: "prepared:test-1:attachment:0",
        },
        {
          type: "prepared-agent-task",
          text: "Review the source.",
          idempotencyKey: "prepared:test-1:task",
        },
      ],
      suppressAssistantDisplay: true,
    });

    expect(getLastDispatchedParams()).toMatchObject({
      sessionKey: "agent:passthrough:prepared-task:test-1",
      inputSystemEntries: [{ type: "prepared-agent-attachment" }, { type: "prepared-agent-task" }],
      suppressAssistantDisplay: true,
    });
    expect(getLastDispatchedClientInternal()).toMatchObject({
      allowInternalSystemEntry: true,
    });
  });

  test("does not let ambient admin authority elevate an ordinary queued row", async () => {
    const scope = {
      context: createTestContext("ambient-admin-session-input"),
      client: {
        connect: {
          scopes: ["operator.admin"],
        },
      } as GatewayRequestOptions["client"],
      isWebchatConnect: () => false,
    } satisfies PluginRuntimeGatewayRequestScope;

    await gatewayRequestScopeModule.withPluginRuntimeGatewayRequestScope(scope, () =>
      serverPluginsModule.runGatewaySubagentFromSessionInput({
        sessionKey: "agent:main:main",
        message: "Ordinary queued input",
        deliver: false,
        inputSystemEntry: {
          type: "connection-status",
          text: "Ordinary queued input",
          idempotencyKey: "ordinary-status:attempt-1",
        },
        clientMessageId: "ordinary-status:attempt-1",
      }),
    );

    expect(getLastDispatchedClientScopes()).toEqual(["operator.write"]);
    expect(getLastDispatchedClientInternal()).toMatchObject({
      allowInternalSystemEntry: true,
    });
    expect(getLastDispatchedClientInternal()).not.toHaveProperty("trustedRunAuthority");
  });

  test("forwards only a model override authorised on the durable session-input row", async () => {
    const scope = {
      context: createTestContext("durable-model-override"),
      client: {
        connect: {
          scopes: ["operator.write"],
        },
      } as GatewayRequestOptions["client"],
      isWebchatConnect: () => false,
    } satisfies PluginRuntimeGatewayRequestScope;

    await gatewayRequestScopeModule.withPluginRuntimeGatewayRequestScope(scope, () =>
      serverPluginsModule.runGatewaySubagentFromSessionInput(
        {
          sessionKey: "agent:main:new-chat",
          message: "Voice transcript",
          deliver: false,
          sessionOverrides: {
            model: "openai/gpt-5.2",
            thinkingLevel: "high",
            fastMode: true,
          },
          clientMessageId: "voice-message-1",
        },
        undefined,
        true,
      ),
    );

    expect(getLastDispatchedParams()).toMatchObject({
      sessionKey: "agent:main:new-chat",
      sessionOverrides: {
        model: "openai/gpt-5.2",
        thinkingLevel: "high",
        fastMode: true,
      },
    });
    expect(getLastDispatchedClientScopes()).toEqual(["operator.write"]);
    expect(getLastDispatchedClientInternal()).toMatchObject({
      allowModelOverride: true,
      allowInternalSystemEntry: true,
    });
  });

  test("forwards a pool override only for a durable row the gateway stamped (poolOverrideAuthorized)", async () => {
    const scope = {
      context: createTestContext("durable-pool-override"),
      client: { connect: { scopes: ["operator.write"] } } as GatewayRequestOptions["client"],
      isWebchatConnect: () => false,
    } satisfies PluginRuntimeGatewayRequestScope;
    const voiceNote = {
      sessionKey: "agent:main:new-chat",
      message: "Voice transcript",
      deliver: false,
      sessionOverrides: { poolId: "g1", poolCoversChildren: true },
      clientMessageId: "voice-pool-1",
    };

    await gatewayRequestScopeModule.withPluginRuntimeGatewayRequestScope(scope, () =>
      serverPluginsModule.runGatewaySubagentFromSessionInput(
        voiceNote,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        true,
      ),
    );
    expect(getLastDispatchedParams()).toMatchObject({ sessionOverrides: { poolId: "g1", poolCoversChildren: true } });
    expect(getLastDispatchedClientScopes()).toEqual(["operator.write"]);
    expect(getLastDispatchedClientInternal()).toMatchObject({ allowPoolOverride: true });
    expect(getLastDispatchedClientInternal()).not.toHaveProperty("allowModelOverride", true);

    // The same row with no stamp: no permission, so the `agent` RPC refuses the pool.
    await gatewayRequestScopeModule.withPluginRuntimeGatewayRequestScope(scope, () =>
      serverPluginsModule.runGatewaySubagentFromSessionInput({ ...voiceNote, clientMessageId: "voice-pool-2" }),
    );
    expect(getLastDispatchedClientInternal()).not.toHaveProperty("allowPoolOverride");

    // A stamp on a row that asks for no pool grants nothing.
    await gatewayRequestScopeModule.withPluginRuntimeGatewayRequestScope(scope, () =>
      serverPluginsModule.runGatewaySubagentFromSessionInput(
        { ...voiceNote, sessionOverrides: { thinkingLevel: "high" }, clientMessageId: "voice-pool-3" },
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        true,
      ),
    );
    expect(getLastDispatchedClientInternal()).not.toHaveProperty("allowPoolOverride");
  });

  test("a queued card answer's dispatch names its card and key, and only when the row was accepted", async () => {
    const scope = {
      context: createTestContext("queued-card-press"),
      client: { connect: { scopes: ["operator.write"] } } as GatewayRequestOptions["client"],
      isWebchatConnect: () => false,
    } satisfies PluginRuntimeGatewayRequestScope;
    const row = { sessionKey: "agent:main:main", message: "Pick: yes", deliver: false, clientMessageId: "press-1" };
    const uiResponse = { uiId: "ui_abcdefghijklmnopqrst", round: 1, revision: 1, action: "yes" };
    const queuedCardPress = { uiId: uiResponse.uiId, pressKey: "press-1" };
    const send = (accepted?: typeof queuedCardPress) =>
      gatewayRequestScopeModule.withPluginRuntimeGatewayRequestScope(scope, () =>
        serverPluginsModule.runGatewaySubagentFromSessionInput(
          row,
          undefined,
          undefined,
          undefined,
          undefined,
          uiResponse,
          undefined,
          undefined,
          undefined,
          undefined,
          accepted,
        ),
      );

    await send(queuedCardPress);
    expect(getLastDispatchedParams()).toMatchObject({ uiResponse, clientMessageId: "press-1" });
    expect(getLastDispatchedClientInternal()).toMatchObject({ queuedCardPress });
    await send();
    expect(getLastDispatchedClientInternal()).not.toHaveProperty("queuedCardPress");
  });

  const queuedRowOnlyFields = {
    inboundReadGrants: [
      {
        workspaceId: "ws-1",
        workspaceRoot: "/ws",
        relativePath: "attachments/a.pdf",
        realPath: "/ws/attachments/a.pdf",
      },
    ],
    harnessReplyNote: "[Inbox Entry req-1]",
    queuedCardPress: { uiId: "ui_abcdefghijklmnopqrst", pressKey: "press-1" },
  };

  test("a queued row's read grants, Inbox note and card answer each reach its own request, together and alone", async () => {
    const scope = {
      context: createTestContext("queued-row-fields"),
      client: { connect: { scopes: ["operator.write"] } } as GatewayRequestOptions["client"],
      isWebchatConnect: () => false,
    } satisfies PluginRuntimeGatewayRequestScope;
    const send = (fields: Partial<typeof queuedRowOnlyFields>) =>
      gatewayRequestScopeModule.withPluginRuntimeGatewayRequestScope(scope, () =>
        serverPluginsModule.runGatewaySubagentFromSessionInput(
          { sessionKey: "agent:main:main", message: "Queued", deliver: false, clientMessageId: "queued-1" },
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          fields.inboundReadGrants,
          fields.harnessReplyNote,
          fields.queuedCardPress,
        ),
      );

    await send(queuedRowOnlyFields);
    expect(getLastDispatchedClientInternal()).toMatchObject(queuedRowOnlyFields);
    for (const [name, value] of Object.entries(queuedRowOnlyFields)) {
      await send({ [name]: value } as Partial<typeof queuedRowOnlyFields>);
      const internal = getLastDispatchedClientInternal();
      expect(internal).toMatchObject({ [name]: value });
      for (const other of Object.keys(queuedRowOnlyFields).filter((key) => key !== name)) {
        expect(internal).not.toHaveProperty(other);
      }
    }
  });

  // One field at a time: the check that lets a client through unchanged names each of them, and a missing one would leak.
  test.each(Object.entries(queuedRowOnlyFields))(
    "a nested run inside a queued row's turn does not inherit its %s",
    async (name, value) => {
      const runtime = await createSubagentRuntime(serverPluginsModule);
      const scope = {
        context: createTestContext(`ambient-${name}`),
        client: {
          connect: { role: "operator", scopes: ["operator.write"] },
          internal: { [name]: value },
        } as unknown as GatewayRequestOptions["client"],
        isWebchatConnect: () => false,
      } satisfies PluginRuntimeGatewayRequestScope;

      await gatewayRequestScopeModule.withPluginRuntimeGatewayRequestScope(scope, () =>
        runtime.run({ sessionKey: "agent:main:other", message: "Nested run", deliver: false }),
      );

      expect(getLastDispatchedClientInternal() ?? {}).not.toHaveProperty(name);
    },
  );

  test("a nested run inside a stamped row's turn inherits neither its pool permission nor its operator's origin", async () => {
    const runtime = await createSubagentRuntime(serverPluginsModule);
    const scope = {
      context: createTestContext("ambient-pool-override"),
      client: {
        connect: { role: "operator", scopes: ["operator.write"] },
        internal: {
          allowPoolOverride: true,
          operatorQueuedMessage: true,
          primaryOperatorQueued: true,
          queuedCardPress: { uiId: "ui_abcdefghijklmnopqrst", pressKey: "press-1" },
          allowInternalSystemEntry: true,
        },
      } as GatewayRequestOptions["client"],
      isWebchatConnect: () => false,
    } satisfies PluginRuntimeGatewayRequestScope;

    await gatewayRequestScopeModule.withPluginRuntimeGatewayRequestScope(scope, () =>
      runtime.run({
        sessionKey: "agent:main:other",
        message: "Nested callback",
        deliver: false,
        inputSystemEntry: {
          type: "connection-status",
          text: "Nested callback",
          idempotencyKey: "nested-pool-status:attempt-1",
        },
        clientMessageId: "nested-pool-status:attempt-1",
      }),
    );

    expect(getLastDispatchedClientInternal()).not.toHaveProperty("allowPoolOverride");
    expect(getLastDispatchedClientInternal()).not.toHaveProperty("operatorQueuedMessage");
    expect(getLastDispatchedClientInternal()).not.toHaveProperty("primaryOperatorQueued");
    expect(getLastDispatchedClientInternal()).not.toHaveProperty("queuedCardPress");
  });

  test("a queued row's queuedAt reaches the agent request, so its harness turn cuts only an older turn", async () => {
    const scope = {
      context: createTestContext("queued-at-session-input"),
      client: { connect: { scopes: ["operator.write"] } } as GatewayRequestOptions["client"],
      isWebchatConnect: () => false,
    } satisfies PluginRuntimeGatewayRequestScope;

    await gatewayRequestScopeModule.withPluginRuntimeGatewayRequestScope(scope, () =>
      serverPluginsModule.runGatewaySubagentFromSessionInput(
        {
          sessionKey: "agent:main:main",
          message: "Queued while the harness worked",
          deliver: false,
          clientMessageId: "queued-message-1",
        },
        undefined,
        undefined,
        undefined,
        1_700_000_000_000,
      ),
    );

    expect(getLastDispatchedParams()).toMatchObject({ queuedAt: 1_700_000_000_000 });
  });

  test("a row with no queuedAt sends none", async () => {
    const scope = {
      context: createTestContext("no-queued-at-session-input"),
      client: { connect: { scopes: ["operator.write"] } } as GatewayRequestOptions["client"],
      isWebchatConnect: () => false,
    } satisfies PluginRuntimeGatewayRequestScope;

    await gatewayRequestScopeModule.withPluginRuntimeGatewayRequestScope(scope, () =>
      serverPluginsModule.runGatewaySubagentFromSessionInput({
        sessionKey: "agent:main:main",
        message: "Ordinary queued input",
        deliver: false,
        clientMessageId: "queued-message-2",
      }),
    );

    expect(getLastDispatchedParams()).not.toHaveProperty("queuedAt");
  });

  test("does not borrow ambient admin authority for an unmarked durable model override", async () => {
    const scope = {
      context: createTestContext("unmarked-durable-model-override"),
      client: {
        connect: {
          scopes: ["operator.admin"],
        },
      } as GatewayRequestOptions["client"],
      isWebchatConnect: () => false,
    } satisfies PluginRuntimeGatewayRequestScope;

    await expect(
      gatewayRequestScopeModule.withPluginRuntimeGatewayRequestScope(scope, () =>
        serverPluginsModule.runGatewaySubagentFromSessionInput({
          sessionKey: "agent:main:new-chat",
          message: "Voice transcript",
          deliver: false,
          sessionOverrides: { model: "openai/gpt-5.2" },
          clientMessageId: "voice-message-2",
        }),
      ),
    ).rejects.toThrow("provider/model override is not authorized");
  });

  test("does not transitively forward ambient owner authority through ordinary subagent runs", async () => {
    const runtime = await createSubagentRuntime(serverPluginsModule);
    const engramAdmission = {};
    const scope = {
      context: createTestContext("ambient-owner-subagent"),
      client: {
        connect: {
          role: "operator",
          scopes: ["operator.write"],
        },
        internal: {
          allowInternalSystemEntry: true,
          trustedRunAuthority: "owner",
          engramAdmission,
        },
      } as GatewayRequestOptions["client"],
      isWebchatConnect: () => false,
    } satisfies PluginRuntimeGatewayRequestScope;

    await gatewayRequestScopeModule.withPluginRuntimeGatewayRequestScope(scope, () =>
      runtime.run({
        sessionKey: "agent:main:main",
        message: "Nested ordinary callback",
        deliver: false,
        inputSystemEntry: {
          type: "connection-status",
          text: "Nested ordinary callback",
          idempotencyKey: "nested-ordinary-status:attempt-1",
        },
        clientMessageId: "nested-ordinary-status:attempt-1",
      }),
    );

    expect(getLastDispatchedClientInternal()).not.toHaveProperty("trustedRunAuthority");
    expect(getLastDispatchedClientInternal()).toMatchObject({
      allowInternalSystemEntry: true,
      engramAdmission,
    });
  });

  test("preserves a trusted owner row despite an ambient write-only scope", async () => {
    const scope = {
      context: createTestContext("trusted-connection-system-entry"),
      client: {
        connect: {
          scopes: ["operator.write"],
        },
      } as GatewayRequestOptions["client"],
      isWebchatConnect: () => false,
    } satisfies PluginRuntimeGatewayRequestScope;

    await gatewayRequestScopeModule.withPluginRuntimeGatewayRequestScope(scope, () =>
      serverPluginsModule.runGatewaySubagentFromSessionInput(
        {
          sessionKey: "agent:main:main",
          message: "Connection ready",
          deliver: false,
          inputSystemEntry: {
            type: "connection-status",
            text: "Connection ready",
            idempotencyKey: "connection-status:attempt-1",
          },
          clientMessageId: "connection-status:attempt-1",
        },
        "owner",
      ),
    );

    expect(getLastDispatchedClientScopes()).toEqual(["operator.write"]);
    expect(getLastDispatchedClientInternal()).toMatchObject({
      allowInternalSystemEntry: true,
      trustedRunAuthority: "owner",
    });
  });

  test("rejects provider/model overrides for fallback runs without explicit authorization", async () => {
    const serverPlugins = serverPluginsModule;
    const runtime = await createSubagentRuntime(serverPlugins);
    serverPlugins.setFallbackGatewayContext(createTestContext("fallback-deny-overrides"));

    await expect(
      runtime.run({
        sessionKey: "s-fallback-override",
        message: "use the override",
        provider: "anthropic",
        model: "claude-haiku-4-5",
        deliver: false,
      }),
    ).rejects.toThrow("provider/model override requires plugin identity in fallback subagent runs.");
  });

  test("allows trusted fallback provider/model overrides when plugin config is explicit", async () => {
    const serverPlugins = serverPluginsModule;
    const runtime = await createSubagentRuntime(serverPlugins, {
      plugins: {
        entries: {
          "voice-call": {
            subagent: {
              allowModelOverride: true,
              allowedModels: ["anthropic/claude-haiku-4-5"],
            },
          },
        },
      },
    });
    serverPlugins.setFallbackGatewayContext(createTestContext("fallback-trusted-overrides"));
    await gatewayRequestScopeModule.withPluginRuntimePluginIdScope("voice-call", () =>
      runtime.run({
        sessionKey: "s-trusted-override",
        message: "use trusted override",
        provider: "anthropic",
        model: "claude-haiku-4-5",
        deliver: false,
      }),
    );

    expect(getLastDispatchedParams()).toMatchObject({
      sessionKey: "s-trusted-override",
      provider: "anthropic",
      model: "claude-haiku-4-5",
    });
  });

  test("includes docs guidance when a plugin fallback override is not trusted", async () => {
    const serverPlugins = serverPluginsModule;
    const runtime = await createSubagentRuntime(serverPlugins);
    serverPlugins.setFallbackGatewayContext(createTestContext("fallback-untrusted-plugin"));

    await expect(
      gatewayRequestScopeModule.withPluginRuntimePluginIdScope("voice-call", () =>
        runtime.run({
          sessionKey: "s-untrusted-override",
          message: "use untrusted override",
          provider: "anthropic",
          model: "claude-haiku-4-5",
          deliver: false,
        }),
      ),
    ).rejects.toThrow(
      'plugin "voice-call" is not trusted for fallback provider/model override requests. Set plugins.entries.<id>.subagent.allowModelOverride to trust it.',
    );
  });

  test("allows trusted fallback model-only overrides when the model ref is canonical", async () => {
    const serverPlugins = serverPluginsModule;
    const runtime = await createSubagentRuntime(serverPlugins, {
      plugins: {
        entries: {
          "voice-call": {
            subagent: {
              allowModelOverride: true,
              allowedModels: ["anthropic/claude-haiku-4-5"],
            },
          },
        },
      },
    });
    serverPlugins.setFallbackGatewayContext(createTestContext("fallback-model-only-override"));
    await gatewayRequestScopeModule.withPluginRuntimePluginIdScope("voice-call", () =>
      runtime.run({
        sessionKey: "s-model-only-override",
        message: "use trusted model-only override",
        model: "anthropic/claude-haiku-4-5",
        deliver: false,
      }),
    );

    expect(getLastDispatchedParams()).toMatchObject({
      sessionKey: "s-model-only-override",
      model: "anthropic/claude-haiku-4-5",
    });
    expect(getLastDispatchedParams()).not.toHaveProperty("provider");
  });

  test("rejects trusted fallback overrides when the configured allowlist normalizes to empty", async () => {
    const serverPlugins = serverPluginsModule;
    const runtime = await createSubagentRuntime(serverPlugins, {
      plugins: {
        entries: {
          "voice-call": {
            subagent: {
              allowModelOverride: true,
              allowedModels: ["anthropic"],
            },
          },
        },
      },
    });
    serverPlugins.setFallbackGatewayContext(createTestContext("fallback-invalid-allowlist"));
    await expect(
      gatewayRequestScopeModule.withPluginRuntimePluginIdScope("voice-call", () =>
        runtime.run({
          sessionKey: "s-invalid-allowlist",
          message: "use trusted override",
          provider: "anthropic",
          model: "claude-haiku-4-5",
          deliver: false,
        }),
      ),
    ).rejects.toThrow(
      'plugin "voice-call" configured subagent.allowedModels, but none of the entries normalized to a valid provider/model target.',
    );
  });

  test("uses least-privilege synthetic fallback scopes without admin", async () => {
    const serverPlugins = serverPluginsModule;
    const runtime = await createSubagentRuntime(serverPlugins);
    serverPlugins.setFallbackGatewayContext(createTestContext("synthetic-least-privilege"));

    await runtime.run({
      sessionKey: "s-synthetic",
      message: "run synthetic",
      deliver: false,
    });

    expect(getLastDispatchedClientScopes()).toEqual(["operator.write"]);
    expect(getLastDispatchedClientScopes()).not.toContain("operator.admin");
  });

  test("allows fallback session reads with synthetic write scope", async () => {
    const serverPlugins = serverPluginsModule;
    const runtime = await createSubagentRuntime(serverPlugins);
    serverPlugins.setFallbackGatewayContext(createTestContext("synthetic-session-read"));

    handleGatewayRequest.mockImplementationOnce(async (opts: HandleGatewayRequestOptions) => {
      const scopes = Array.isArray(opts.client?.connect?.scopes) ? opts.client.connect.scopes : [];
      const auth = methodScopesModule.authorizeOperatorScopesForMethod("sessions.get", scopes);
      if (!auth.allowed) {
        opts.respond(false, undefined, {
          code: "INVALID_REQUEST",
          message: `missing scope: ${auth.missingScope}`,
        });
        return;
      }
      opts.respond(true, { messages: [{ id: "m-1" }] });
    });

    await expect(
      runtime.getSessionMessages({
        sessionKey: "s-read",
      }),
    ).resolves.toEqual({
      messages: [{ id: "m-1" }],
    });

    expect(getLastDispatchedClientScopes()).toEqual(["operator.write"]);
    expect(getLastDispatchedClientScopes()).not.toContain("operator.admin");
  });

  test("keeps admin scope for fallback session deletion", async () => {
    const serverPlugins = serverPluginsModule;
    const runtime = await createSubagentRuntime(serverPlugins);
    serverPlugins.setFallbackGatewayContext(createTestContext("synthetic-delete-session"));

    await runtime.deleteSession({
      sessionKey: "s-delete",
      deleteTranscript: true,
    });

    expect(getLastDispatchedParams()).toMatchObject({
      key: "s-delete",
      internalDeleteKind: "ephemeral",
      deleteTranscript: true,
    });
    expect(getLastDispatchedClientScopes()).toEqual(["operator.admin"]);
  });

  test("can prefer setup-runtime channel plugins during startup loads", async () => {
    const { loadGatewayPlugins } = serverPluginsModule;
    loadPlayerOnePlugins.mockReturnValue(createRegistry([]));

    const log = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    };

    loadGatewayPlugins({
      cfg: {},
      workspaceDir: "/tmp",
      log,
      coreGatewayHandlers: {},
      baseMethods: [],
      preferSetupRuntimeForChannelPlugins: true,
    });

    expect(loadPlayerOnePlugins).toHaveBeenCalledWith(
      expect.objectContaining({
        preferSetupRuntimeForChannelPlugins: true,
      }),
    );
  });

  test("primes configured bindings during gateway startup", async () => {
    const { loadGatewayPlugins } = serverPluginsModule;
    loadPlayerOnePlugins.mockReturnValue(createRegistry([]));

    const log = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    };

    const cfg = {};
    loadGatewayPlugins({
      cfg,
      workspaceDir: "/tmp",
      log,
      coreGatewayHandlers: {},
      baseMethods: [],
    });

    expect(primeConfiguredBindingRegistry).toHaveBeenCalledWith({ cfg });
  });

  test("can suppress duplicate diagnostics when reloading full runtime plugins", async () => {
    const { loadGatewayPlugins } = serverPluginsModule;
    const diagnostics: PluginDiagnostic[] = [
      {
        level: "error",
        pluginId: "telegram",
        source: "/tmp/telegram/index.ts",
        message: "failed to load plugin: boom",
      },
    ];
    loadPlayerOnePlugins.mockReturnValue(createRegistry(diagnostics));

    const log = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    };

    loadGatewayPlugins({
      cfg: {},
      workspaceDir: "/tmp",
      log,
      coreGatewayHandlers: {},
      baseMethods: [],
      logDiagnostics: false,
    });

    expect(log.error).not.toHaveBeenCalled();
    expect(log.info).not.toHaveBeenCalled();
  });
  test("shares fallback context across module reloads for existing runtimes", async () => {
    const first = serverPluginsModule;
    const runtime = await createSubagentRuntime(first);

    const staleContext = createTestContext("stale");
    first.setFallbackGatewayContext(staleContext);
    await runtime.run({ sessionKey: "s-1", message: "hello" });
    expect(getLastDispatchedContext()).toBe(staleContext);

    const reloaded = await reloadServerPluginsModule();
    const freshContext = createTestContext("fresh");
    reloaded.setFallbackGatewayContext(freshContext);

    await runtime.run({ sessionKey: "s-1", message: "hello again" });
    expect(getLastDispatchedContext()).toBe(freshContext);
  });

  test("uses updated fallback context after context replacement", async () => {
    const serverPlugins = serverPluginsModule;
    const runtime = await createSubagentRuntime(serverPlugins);
    const firstContext = createTestContext("before-restart");
    const secondContext = createTestContext("after-restart");

    serverPlugins.setFallbackGatewayContext(firstContext);
    await runtime.run({ sessionKey: "s-2", message: "before restart" });
    expect(getLastDispatchedContext()).toBe(firstContext);

    serverPlugins.setFallbackGatewayContext(secondContext);
    await runtime.run({ sessionKey: "s-2", message: "after restart" });
    expect(getLastDispatchedContext()).toBe(secondContext);
  });

  test("reflects fallback context object mutation at dispatch time", async () => {
    const serverPlugins = serverPluginsModule;
    const runtime = await createSubagentRuntime(serverPlugins);
    const context = { marker: "before-mutation" } as GatewayRequestContext & {
      marker: string;
    };

    serverPlugins.setFallbackGatewayContext(context);
    context.marker = "after-mutation";

    await runtime.run({ sessionKey: "s-3", message: "mutated context" });
    const dispatched = getLastDispatchedContext() as (GatewayRequestContext & { marker: string }) | undefined;
    expect(dispatched?.marker).toBe("after-mutation");
  });

  test("resolves fallback context lazily when a resolver is registered", async () => {
    const serverPlugins = serverPluginsModule;
    const runtime = await createSubagentRuntime(serverPlugins);
    let currentContext = createTestContext("before-resolver-update");

    serverPlugins.setFallbackGatewayContextResolver(() => currentContext);
    await runtime.run({ sessionKey: "s-4", message: "before resolver update" });
    expect(getLastDispatchedContext()).toBe(currentContext);

    currentContext = createTestContext("after-resolver-update");
    await runtime.run({ sessionKey: "s-4", message: "after resolver update" });
    expect(getLastDispatchedContext()).toBe(currentContext);
  });

  test("prefers resolver output over an older fallback context snapshot", async () => {
    const serverPlugins = serverPluginsModule;
    const runtime = await createSubagentRuntime(serverPlugins);
    const staleContext = createTestContext("stale-snapshot");
    const freshContext = createTestContext("fresh-resolver");

    serverPlugins.setFallbackGatewayContext(staleContext);
    serverPlugins.setFallbackGatewayContextResolver(() => freshContext);

    await runtime.run({ sessionKey: "s-5", message: "prefer resolver" });
    expect(getLastDispatchedContext()).toBe(freshContext);
  });
});
