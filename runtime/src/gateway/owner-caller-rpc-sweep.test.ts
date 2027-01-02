import { describe, expect, it, vi } from "vitest";
import { registerHarnessAgentRpcs } from "../agents/agent-harness/rpc.js";
import { promptConfigHandlers } from "../agents/prompt-config/rpc.js";
import { agentManagementHandlers } from "../agents/registry/management-rpc.js";
import { buildSkillsHandlers } from "../agents/skills/rpc.js";
import { createAppsHandlers } from "../apps/rpc.js";
import { recordsCallerOf } from "../arc-live/records/caller.js";
import { createArcLiveHandlers } from "../arc-live/rpc.js";
import { registerFlowdownUiRpcs } from "../flowdown/rpc.js";
import type { PlayerOnePluginApi } from "../plugins/types.js";
import { createTeamsHandlers } from "../teams/rpc.js";
import { ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE } from "./method-scopes.js";
import { registerFlowRuntimeGateway } from "./player-one-registrations/flowRuntimeGateway.js";
import { AGENT_TOOL_CLIENT_DISPLAY_NAME, GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES } from "./protocol/client-info.js";
import { accountTestHandlers } from "./server-methods/account-test.js";
import { agentTagsHandlers } from "./server-methods/agent-tags.js";
import { browserHandlers } from "./server-methods/browser.js";
import { chatMutationHandlers } from "./server-methods/chat-mutations.js";
import { contextConnectionsHandlers } from "./server-methods/context-connections.js";
import { cooldownsHandlers } from "./server-methods/cooldowns.js";
import { cronHandlers } from "./server-methods/cron.js";
import { debugHandlers } from "./server-methods/debug.js";
import { embeddingProbeHandlers } from "./server-methods/embedding-probe.js";
import { engramHandlers } from "./server-methods/engram.js";
import { foldSourcesHandlers } from "./server-methods/fold-sources.js";
import { foldHandlers } from "./server-methods/fold.js";
import { judgeProbeHandlers } from "./server-methods/judge-probe.js";
import { createMachinesHandlers } from "./server-methods/machines.js";
import { memoryAccountsHandlers } from "./server-methods/memory-accounts.js";
import { memorySpaceTitleHandlers } from "./server-methods/memory-space-title.js";
import { memorySystemsHandlers } from "./server-methods/memory-systems.js";
import { nodePendingHandlers } from "./server-methods/nodes-pending.js";
import { nodeHandlers } from "./server-methods/nodes.js";
import { onboardHandlers } from "./server-methods/onboard.js";
import { operatorHandlers } from "./server-methods/operator.js";
import { platformStatusHandlers } from "./server-methods/platform-status.js";
import { projectAvatarHandlers } from "./server-methods/project-avatars.js";
import { projectSetupHandlers } from "./server-methods/project-setup.js";
import { projectsHandlers } from "./server-methods/projects.js";
import { providerHealthHandlers } from "./server-methods/provider-health.js";
import { providersHandlers } from "./server-methods/providers.js";
import { pushHandlers } from "./server-methods/push.js";
import { searchEventsHandlers } from "./server-methods/search-events.js";
import { sendHandlers } from "./server-methods/send.js";
import { sessionIndexHandlers } from "./server-methods/session-index.js";
import { sessionsHandlers } from "./server-methods/sessions.js";
import { siteSettingsHandlers } from "./server-methods/site-settings.js";
import { systemHandlers } from "./server-methods/system.js";
import { trashHandlers } from "./server-methods/trash.js";
import { ttsHandlers } from "./server-methods/tts.js";
import type { GatewayClient } from "./server-methods/types.js";
import { voiceHandlers } from "./server-methods/voice.js";
import { voicewakeHandlers } from "./server-methods/voicewake.js";
import { webhookHandlers } from "./server-methods/webhooks.js";
import { workspaceMountActionHandlers } from "./server-methods/workspace-mount-actions.js";
import { workspaceHandlers } from "./server-methods/workspace.js";

const workspaceGetMock = vi.hoisted(() => vi.fn());

vi.mock("../workspaces/manager.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../workspaces/manager.js")>()),
  workspaceGet: workspaceGetMock,
}));

type RpcHandler = (args: {
  params?: Record<string, unknown>;
  respond: (ok: boolean, payload?: unknown, error?: unknown) => void;
  client?: GatewayClient | null;
  context?: unknown;
  req?: unknown;
  isWebchatConnect?: () => boolean;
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

const NON_OWNER_MINTED_APP = {
  connect: {
    minProtocol: 3,
    maxProtocol: 3,
    role: "operator",
    scopes: [READ_SCOPE, WRITE_SCOPE],
    client: { id: "player-one-app", mode: "app", version: "1.0.0", platform: "web" },
  },
  internal: {
    app: {
      source: "arc" as const,
      name: "arc-live",
      title: "Live arc",
      mintedByOwner: false,
      credential: `appcred_${"b".repeat(32)}`, // secret-scan-ok -- synthetic fixture
    },
  },
} as unknown as GatewayClient;

const INTERNAL_TOOL_CALLER = {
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
  let result: { ok: boolean; payload?: unknown; error?: unknown } | undefined;
  await handler({
    params,
    client,
    context: { cron: { wake: vi.fn(() => ({ ok: true })) } },
    req: { id: "req-1" },
    isWebchatConnect: () => false,
    respond: (ok, payload, error) => {
      result = { ok, payload, error };
    },
  });
  return result!;
}

describe("gateway RPC owner-caller access rules", () => {
  it("requires an owner caller for operator inbox, config, notify, ask, and arc.needs RPCs", async () => {
    for (const caller of [WRITE_ONLY_DEVICE, NON_OWNER_MINTED_APP]) {
      for (const [method, params] of [
        ["operator.respondToRequest", { requestId: "req-1", answer: "yes" }],
        ["operator.explainRequest", { requestId: "req-1" }],
        ["operator.cancelRequest", { requestId: "req-1" }],
        ["operator.ask", { question: "approve?" }],
        ["operator.notify", { message: "spoof" }],
        ["operator.getConfig", {}],
        ["operator.testChannel", { channel: "telegram" }],
      ] as const) {
        const res = await invoke(operatorHandlers[method] as unknown as RpcHandler, { ...params }, caller);
        expect(res.ok, method).toBe(false);
        expect(["operator_only", "owner_only"]).toContain((res.payload as { error?: string } | undefined)?.error);
      }
    }

    const arcHandlers = createArcLiveHandlers();
    for (const caller of [WRITE_ONLY_DEVICE, NON_OWNER_MINTED_APP]) {
      const needs = await invoke(
        arcHandlers["arc.needs"] as unknown as RpcHandler,
        { sessionKey: "agent:main:main" },
        caller,
      );
      expect(needs.ok).toBe(false);
      expect((needs.error as { details?: { reason?: string } } | undefined)?.details?.reason).toBe("operator_only");

      const target = await invoke(arcHandlers["arc.target"] as unknown as RpcHandler, { projectId: "default" }, caller);
      expect(target.ok).toBe(false);

      expect(recordsCallerOf(caller)).toBeNull();
    }
    expect(recordsCallerOf(OWNER_DEVICE)).toEqual({ kind: "operator" });
  });

  it("requires an owner caller for Flowdown lifecycle, provider.test, and webhook.create RPCs", async () => {
    const flowdownRegistered = new Map<string, RpcHandler>();
    registerFlowdownUiRpcs({
      registerGatewayMethod: (name, handler) => {
        flowdownRegistered.set(name, handler as unknown as RpcHandler);
      },
    });
    for (const [method, params] of [
      ["flowdown.deleteFlow", { workspaceId: "ws-1", flowName: "demo" }],
      ["flowdown.cancelRun", { runId: "run-1" }],
      ["provider.test", { url: "http://127.0.0.1:8080/health" }],
      ["flowdown.invalidateFlowIndex", { workspaceId: "ws-1" }],
    ] as const) {
      const res = await invoke(flowdownRegistered.get(method)!, { ...params }, WRITE_ONLY_DEVICE);
      expect(res.ok, method).toBe(false);
      expect(res.payload).toMatchObject({ error: "owner_only" });
    }

    const runtimeRegistered = new Map<string, RpcHandler>();
    registerFlowRuntimeGateway({
      config: {},
      logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
      registerGatewayMethod: (name: string, handler: RpcHandler) => {
        runtimeRegistered.set(name, handler);
      },
      runtime: {},
    } as unknown as PlayerOnePluginApi);
    for (const [method, params] of [
      ["flow.builds.cleanup", {}],
      ["flow.runs.stop", { runId: "run-1" }],
      ["flow.runs.clear", { all: true }],
      ["flow.conversation-locks.clear", {}],
    ] as const) {
      const res = await invoke(runtimeRegistered.get(method)!, { ...params }, WRITE_ONLY_DEVICE);
      expect(res.ok, method).toBe(false);
      expect((res.payload as { message?: string } | undefined)?.message).toContain("owner connection");
    }

    const webhookDenied = await invoke(
      webhookHandlers["webhook.create"] as unknown as RpcHandler,
      { kind: "notify", target: {} },
      WRITE_ONLY_DEVICE,
    );
    expect(webhookDenied.ok).toBe(false);
  });

  it("requires an owner caller for wake, send, poll, voice, tts, voicewake, push.test, queue.pause, chat, and session_index RPCs", async () => {
    const wakeDenied = await invoke(
      cronHandlers.wake as unknown as RpcHandler,
      { mode: "now", text: "run owner task" },
      WRITE_ONLY_DEVICE,
    );
    expect(wakeDenied.ok).toBe(false);
    const wakeToolAllowed = await invoke(
      cronHandlers.wake as unknown as RpcHandler,
      { mode: "now", text: "internal wake" },
      INTERNAL_TOOL_CALLER,
    );
    expect(wakeToolAllowed.ok).toBe(true);

    for (const [method, handler, params] of [
      ["send", sendHandlers.send, { to: "123", message: "hi", idempotencyKey: "k1" }],
      ["poll", sendHandlers.poll, { to: "123", question: "q", options: ["a", "b"], idempotencyKey: "k2" }],
      ["voice.bot.start", voiceHandlers["voice.bot.start"], { sessionKey: "agent:main:main" }],
      ["voice.bot.end", voiceHandlers["voice.bot.end"], { sessionKey: "agent:main:main" }],
      ["voice.bot.call", voiceHandlers["voice.bot.call"], { callId: "c1" }],
      ["voice.event", voiceHandlers["voice.event"], { sessionKey: "agent:main:main", event: "error" }],
      ["voice.tunnel.ping", voiceHandlers["voice.tunnel.ping"], {}],
      ["voice.config.set", voiceHandlers["voice.config.set"], { agentId: "main", config: {} }],
      ["tts.enable", ttsHandlers["tts.enable"], {}],
      ["tts.disable", ttsHandlers["tts.disable"], {}],
      ["tts.setProvider", ttsHandlers["tts.setProvider"], { provider: "openai" }],
      ["voicewake.set", voicewakeHandlers["voicewake.set"], { triggers: ["hey"] }],
      ["push.test", pushHandlers["push.test"], { nodeId: "ios-1" }],
      ["queue.pause", sessionsHandlers["queue.pause"], { paused: true }],
      ["chat.fork", chatMutationHandlers["chat.fork"], { sourceSessionKey: "agent:main:main" }],
      [
        "chat.deleteMessage",
        chatMutationHandlers["chat.deleteMessage"],
        { sessionKey: "agent:main:main", transcriptSeqs: [1] },
      ],
      ["chat.redactCredentials", chatMutationHandlers["chat.redactCredentials"], { sessionKey: "agent:main:main" }],
      ["chat.rewind", chatMutationHandlers["chat.rewind"], { sessionKey: "agent:main:main", transcriptSeq: 0 }],
      ["session_index.pin", sessionIndexHandlers["session_index.pin"], { sessionKey: "agent:main:main" }],
      ["session_index.archive", sessionIndexHandlers["session_index.archive"], { sessionKey: "agent:main:main" }],
      [
        "session_index.archiveMany",
        sessionIndexHandlers["session_index.archiveMany"],
        { sessionKeys: ["agent:main:main"] },
      ],
      [
        "session_index.setProject",
        sessionIndexHandlers["session_index.setProject"],
        { sessionKey: "agent:main:main", projectId: "p1" },
      ],
      ["session_index.delete", sessionIndexHandlers["session_index.delete"], { sessionKey: "agent:main:main" }],
      ["session_index.restore", sessionIndexHandlers["session_index.restore"], { sessionKey: "agent:main:main" }],
      ["session_index.purge", sessionIndexHandlers["session_index.purge"], { sessionKey: "agent:main:main" }],
      ["session_index.reindex", sessionIndexHandlers["session_index.reindex"], {}],
      ["session_index.reconcile", sessionIndexHandlers["session_index.reconcile"], {}],
    ] as const) {
      const res = await invoke(handler as unknown as RpcHandler, { ...params }, WRITE_ONLY_DEVICE);
      expect(res.ok, method).toBe(false);
    }
  });

  it("requires an owner caller for project.skills.*, forge/flowEditor activation, apps.*, and workspace RPCs", async () => {
    const skillsHandlers = buildSkillsHandlers();
    for (const [method, params] of [
      ["project.skills.create", { projectId: "default", library: "skills", name: "x", files: [] }],
      ["project.skills.update", { projectId: "default", library: "skills", name: "x", files: [] }],
      ["project.skills.visibility", { projectId: "default", name: "x", visibility: "force" }],
      ["project.skills.trash", { projectId: "default", library: "skills", name: "x" }],
      ["project.skills.copy", { source: {}, destination: {} }],
      ["project.skills.move", { source: {}, destination: {} }],
      ["project.skills.restore", { trashId: "t1" }],
      ["project.skills.delete_permanently", { projectId: "default", library: "skills", name: "x" }],
      ["skills.refresh", {}],
    ] as const) {
      const res = await invoke(skillsHandlers[method] as unknown as RpcHandler, { ...params }, WRITE_ONLY_DEVICE);
      expect(res.ok, method).toBe(false);
      expect(res.payload).toMatchObject({ error: "owner_only" });
    }

    for (const [method, params] of [
      ["forge.session.activate", { sessionKey: "agent:main:main" }],
      ["forge.session.deactivate", { sessionKey: "agent:main:main" }],
      ["flowEditor.session.activate", { sessionKey: "agent:main:main", workspaceId: "ws-1", flowPath: "f.md" }],
    ] as const) {
      const res = await invoke(
        agentManagementHandlers[method] as unknown as RpcHandler,
        { ...params },
        WRITE_ONLY_DEVICE,
      );
      expect(res.ok, method).toBe(false);
      expect(res.payload).toMatchObject({ error: "owner_only" });
    }

    const appsHandlers = createAppsHandlers({ service: () => ({ listPages: async () => [] }) as never });
    for (const [method, params] of [
      ["apps.add", { projectId: "default", name: "x", files: [] }],
      ["apps.copy", { from: { source: "arc", name: "a" }, projectId: "default" }],
      ["apps.remove", { ref: { source: "project", projectId: "default", name: "x" } }],
      ["apps.place", { ref: { source: "project", projectId: "default", name: "x" }, place: "dashboard" }],
      ["apps.unplace", { ref: { source: "project", projectId: "default", name: "x" } }],
      ["apps.pages.create", { title: "Hijack", items: [] }],
      ["apps.pages.update", { id: "dashboard", title: "Hijack", items: [] }],
      ["apps.pages.delete", { id: "custom" }],
      ["apps.pages.reset", { id: "dashboard" }],
    ] as const) {
      const res = await invoke(appsHandlers[method] as unknown as RpcHandler, { ...params }, WRITE_ONLY_DEVICE);
      expect((res.payload as { ok?: boolean; code?: string } | undefined)?.ok, method).toBe(false);
      expect(["owner_only", "site_scope_needs_operator"]).toContain(
        (res.payload as { code?: string } | undefined)?.code,
      );
    }

    workspaceGetMock.mockResolvedValue({
      id: "ws-default",
      kind: "workspace",
      agentId: null,
      localPath: "/tmp/ws-default",
    });
    for (const [method, params] of [
      ["workspace.files.upload", { workspaceId: "ws-default", path: "apps/evil/index.html", contentBase64: "aGk=" }],
      ["workspace.files.mkdir", { workspaceId: "ws-default", path: "apps/evil" }],
      ["workspace.files.delete", { workspaceId: "ws-default", path: "notes.md" }],
      ["workspace.mount.remove", { workspaceId: "ws-default", mountId: "m1" }],
      ["workspace.mount.preflight", { workspaceId: "ws-default", remoteId: "r1", remotePaths: ["/"] }],
      ["workspace.remotes.list", {}],
      ["workspace.remotes.disconnect", { remoteId: "r1" }],
      ["workspace.sharepoint.sites.list", { remoteId: "r1" }],
      ["workspace.sharepoint.attach", { remoteId: "r1", siteId: "s1" }],
      ["workspace.setDefault", { id: "ws-default" }],
      ["workspace.create", { name: "x" }],
      ["workspace.pin", { id: "ws-default", pinned: true }],
      ["workspace.sync", { jobId: "j1", remoteId: "r1", direction: "pull" }],
      ["workspace.syncAll", { workspaceId: "ws-default" }],
      ["workspace.remote.listDir", { remoteId: "r1", path: "/" }],
      ["workspace.remote.mkdir", { remoteId: "r1", path: "/x" }],
      ["workspace.cloudDrive.connect", { provider: "google", projectId: "default" }],
    ] as const) {
      const res = await invoke(workspaceHandlers[method] as unknown as RpcHandler, { ...params }, WRITE_ONLY_DEVICE);
      expect(res.ok, method).toBe(false);
      expect(res.payload).toMatchObject({ error: "owner_only" });
    }

    const resyncRes = await invoke(
      workspaceMountActionHandlers["workspace.mount.resync"] as unknown as RpcHandler,
      { workspaceId: "ws-default", mountId: "m1" },
      WRITE_ONLY_DEVICE,
    );
    expect(resyncRes.ok).toBe(false);
    expect(resyncRes.payload).toMatchObject({ error: "owner_only" });

    workspaceGetMock.mockResolvedValue({
      id: "ws-agent",
      kind: "agent",
      agentId: "main",
      localPath: "/tmp/ws-agent",
    });
    for (const [method, params] of [
      ["workspace.files.list", { workspaceId: "ws-agent" }],
      ["workspace.files.search", { workspaceId: "ws-agent", query: "secret" }],
      ["workspace.files.download", { workspaceId: "ws-agent", path: "MEMORY.md" }],
      ["workspace.files.downloadDir", { workspaceId: "ws-agent" }],
      ["workspace.files.dirSummary", { workspaceId: "ws-agent" }],
    ] as const) {
      const res = await invoke(workspaceHandlers[method] as unknown as RpcHandler, { ...params }, WRITE_ONLY_DEVICE);
      expect(res.ok, method).toBe(false);
      expect(res.payload).toMatchObject({ error: "owner_only" });
    }
  });

  it("requires an owner caller for prompt-config, node, browser, system, memory, OAuth, probe, trash, and management RPCs", async () => {
    const teamsHandlers = createTeamsHandlers();
    const machinesHandlers = createMachinesHandlers();
    const harnessRegistered = new Map<string, RpcHandler>();
    registerHarnessAgentRpcs({
      registerGatewayMethod: (name, handler) => {
        harnessRegistered.set(name, handler as unknown as RpcHandler);
      },
    });

    for (const [method, handler, params] of [
      ["prompt-config.get", promptConfigHandlers["prompt-config.get"], { agentId: "main" }],
      ["prompt-config.assemble", promptConfigHandlers["prompt-config.assemble"], { agentId: "main" }],
      ["prompt-config.system-prompt", promptConfigHandlers["prompt-config.system-prompt"], { agentId: "main" }],
      ["node.invoke", nodeHandlers["node.invoke"], { nodeId: "n1", command: "fs.read", idempotencyKey: "k1" }],
      ["node.pending.enqueue", nodePendingHandlers["node.pending.enqueue"], { nodeId: "n1", type: "status.request" }],
      ["browser.request", browserHandlers["browser.request"], { method: "GET", path: "/tabs" }],
      ["gateway.restart", systemHandlers["gateway.restart"], {}],
      ["machines.list", machinesHandlers["machines.list"], {}],
      ["machines.get", machinesHandlers["machines.get"], { name: "box-1" }],
      ["memory_spaces.set_title", memorySpaceTitleHandlers["memory_spaces.set_title"], { space: "s1", title: "X" }],
      ["memory_accounts.add", memoryAccountsHandlers["memory_accounts.add"], { provider: "fold-cloud" }],
      [
        "memory_accounts.set_place",
        memoryAccountsHandlers["memory_accounts.set_place"],
        { id: "a1", place: "automatic", confirm: true },
      ],
      ["memory_accounts.remove", memoryAccountsHandlers["memory_accounts.remove"], { id: "a1" }],
      ["memory_accounts.spaces", memoryAccountsHandlers["memory_accounts.spaces"], { id: "a1" }],
      ["memory_accounts.connect", memoryAccountsHandlers["memory_accounts.connect"], { account: "a1", space: "s1" }],
      [
        "memory_accounts.update_connection",
        memoryAccountsHandlers["memory_accounts.update_connection"],
        { source: "s1" },
      ],
      ["memory_accounts.disconnect", memoryAccountsHandlers["memory_accounts.disconnect"], { source: "s1" }],
      ["memory_accounts.copy_start", memoryAccountsHandlers["memory_accounts.copy_start"], { space: "s1" }],
      [
        "onboard.oauth.callback",
        onboardHandlers["onboard.oauth.callback"],
        { sessionId: "s1", callbackUrl: "http://x" },
      ],
      ["onboard.oauth.refresh", onboardHandlers["onboard.oauth.refresh"], { provider: "openai" }],
      ["onboard.oauth.start", onboardHandlers["onboard.oauth.start"], { provider: "openai" }],
      ["providers.migrateFromEnv", providersHandlers["providers.migrateFromEnv"], { provider: "openai" }],
      ["providers.probe", providerHealthHandlers["providers.probe"], { provider: "openai", model: "openai/gpt-4o" }],
      ["providers.testAccount", accountTestHandlers["providers.testAccount"], { provider: "openai" }],
      ["judge.probe", judgeProbeHandlers["judge.probe"], { provider: "openai", model: "gpt-4o-mini" }],
      [
        "embedding.probe",
        embeddingProbeHandlers["embedding.probe"],
        { provider: "openai", model: "text-embedding-3-small" },
      ],
      ["cooldowns.clear", cooldownsHandlers["cooldowns.clear"], { provider: "openai" }],
      ["memory_systems.scan", memorySystemsHandlers["memory_systems.scan"], { workspace_paths: ["/tmp"] }],
      ["memory_systems.delete", memorySystemsHandlers["memory_systems.delete"], { slug: "m1" }],
      [
        "memory_systems.trash_purge",
        memorySystemsHandlers["memory_systems.trash_purge"],
        { workspace_path: "/tmp", dir_name: "x" },
      ],
      ["memory_systems.register", memorySystemsHandlers["memory_systems.register"], { slug: "m1" }],
      [
        "memory_systems.update_access",
        memorySystemsHandlers["memory_systems.update_access"],
        { slug: "m1", access: {} },
      ],
      ["memory_systems.global_access_set", memorySystemsHandlers["memory_systems.global_access_set"], { slug: "m1" }],
      [
        "memory_systems.settings_set",
        memorySystemsHandlers["memory_systems.settings_set"],
        { slug: "m1", settings: {} },
      ],
      ["memory_systems.set_fold_project", memorySystemsHandlers["memory_systems.set_fold_project"], { slug: "m1" }],
      ["memory_systems.attach_fold", memorySystemsHandlers["memory_systems.attach_fold"], { slug: "m1" }],
      ["memory_systems.fold_pause", memorySystemsHandlers["memory_systems.fold_pause"], { slug: "m1" }],
      ["memory_systems.fold_resume", memorySystemsHandlers["memory_systems.fold_resume"], { slug: "m1" }],
      ["memory_systems.fold_reindex", memorySystemsHandlers["memory_systems.fold_reindex"], { slug: "m1" }],
      ["memory_systems.sleep_trigger", memorySystemsHandlers["memory_systems.sleep_trigger"], { slug: "m1" }],
      ["fold.attach", foldHandlers["fold.attach"], { workspaceId: "w1" }],
      ["fold.detach", foldHandlers["fold.detach"], { workspaceId: "w1" }],
      ["fold.reindex", foldHandlers["fold.reindex"], { workspaceId: "w1" }],
      ["fold.runtime.pause", foldHandlers["fold.runtime.pause"], { all: true }],
      ["fold.runtime.resume", foldHandlers["fold.runtime.resume"], { all: true }],
      ["fold.runtime.reindex", foldHandlers["fold.runtime.reindex"], { runtime_id: "r1" }],
      ["fold.runtime.retry_unindexed", foldHandlers["fold.runtime.retry_unindexed"], { runtime_id: "r1" }],
      ["fold_sources.create", foldSourcesHandlers["fold_sources.create"], {}],
      ["fold_sources.update", foldSourcesHandlers["fold_sources.update"], {}],
      ["fold_sources.delete", foldSourcesHandlers["fold_sources.delete"], {}],
      ["context_connections.bulk_update", contextConnectionsHandlers["context_connections.bulk_update"], {}],
      [
        "context_connections.inheritance_update",
        contextConnectionsHandlers["context_connections.inheritance_update"],
        {},
      ],
      ["engram.memory.settings.update", engramHandlers["engram.memory.settings.update"], { slug: "m1", patch: {} }],
      ["engram.queue.cancel", engramHandlers["engram.queue.cancel"], { id: "q1" }],
      ["engram.trigger", engramHandlers["engram.trigger"], { slug: "m1" }],
      ["trash.move", trashHandlers["trash.move"], { type: "chat", key: "agent:main:main" }],
      ["trash.restore", trashHandlers["trash.restore"], { type: "chat", key: "agent:main:main" }],
      ["trash.purge", trashHandlers["trash.purge"], { type: "chat", key: "agent:main:main" }],
      ["trash.cleanupAbsent", trashHandlers["trash.cleanupAbsent"], { type: "chat", key: "agent:main:main" }],
      ["site.settings.set", siteSettingsHandlers["site.settings.set"], { settings: { name: "x" } }],
      ["debug.profile.start", debugHandlers["debug.profile.start"], {}],
      ["debug.profile.stop", debugHandlers["debug.profile.stop"], { captureId: "c1" }],
      ["project.create", projectsHandlers["project.create"], { name: "x" }],
      ["project.update", projectsHandlers["project.update"], { projectId: "p1", name: "x" }],
      ["project.delete", projectsHandlers["project.delete"], { projectId: "p1" }],
      ["project.link", projectsHandlers["project.link"], { projectId: "p1", entityType: "agent", entityId: "main" }],
      [
        "project.unlink",
        projectsHandlers["project.unlink"],
        { projectId: "p1", entityType: "agent", entityId: "main" },
      ],
      ["project.pin.set", projectsHandlers["project.pin.set"], { projectId: "p1", pinned: true }],
      ["project.chatProjects.get", projectsHandlers["project.chatProjects.get"], { agentId: "main" }],
      ["project.entity.created", projectsHandlers["project.entity.created"], { entityType: "agent", entityId: "main" }],
      ["project.entity.deleted", projectsHandlers["project.entity.deleted"], { entityType: "agent", entityId: "main" }],
      [
        "project.entities.reconcile",
        projectsHandlers["project.entities.reconcile"],
        { entityType: "agent", entityIds: [] },
      ],
      [
        "project.avatar.set",
        projectAvatarHandlers["project.avatar.set"],
        { projectId: "p1", avatar: { kind: "icon", value: "a" } },
      ],
      ["project.setup.create", projectSetupHandlers["project.setup.create"], { name: "x" }],
      ["agent-tags.set", agentTagsHandlers["agent-tags.set"], { agentId: "main", tags: [] }],
      ["agent-tags.reorder", agentTagsHandlers["agent-tags.reorder"], { tags: [] }],
      ["search.index.reindexFull", searchEventsHandlers["search.index.reindexFull"], {}],
      ["onboarding.kickoff", platformStatusHandlers["onboarding.kickoff"], {}],
      ["onboarding.ownAccount", platformStatusHandlers["onboarding.ownAccount"], { sessionKey: "agent:main:main" }],
      ["agent.harness.get", harnessRegistered.get("agent.harness.get")!, { agentId: "main" }],
      ["agent.harness.models", harnessRegistered.get("agent.harness.models")!, { sessionKey: "agent:main:main" }],
      ["agent.harness.set", harnessRegistered.get("agent.harness.set")!, { agentId: "main", harness: {} }],
    ] as const) {
      const res = await invoke(handler as unknown as RpcHandler, { ...params }, WRITE_ONLY_DEVICE);
      expect(res.ok, method).toBe(false);
    }

    for (const [method, params] of [
      ["teams.create", { name: "t" }],
      ["teams.duplicate", { id: "t1" }],
      ["teams.update", { id: "t1", name: "t2" }],
      ["teams.delete", { id: "t1" }],
      ["teams.member.set", { id: "t1", agentId: "main", role: "worker" }],
      ["teams.member.remove", { id: "t1", agentId: "main" }],
    ] as const) {
      const res = await invoke(teamsHandlers[method] as unknown as RpcHandler, { ...params }, WRITE_ONLY_DEVICE);
      expect((res.payload as { ok?: boolean; code?: string } | undefined)?.ok, method).toBe(false);
      expect((res.payload as { code?: string } | undefined)?.code, method).toBe("owner_only");
    }
  });
});
