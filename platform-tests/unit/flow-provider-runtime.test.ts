import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { setOrchestrationDbPathForTests as setDbPathForTests, closeOrchestrationDb as closeDb, getOrchestrationDb as getDb } from "../../runtime/src/player-one-db/orchestration-store.js";
import { setFlowArtifactRuntimeDependenciesForTests } from "../../runtime/src/flowdown/runtime/artifact-runner.js";
import { localLinuxFlowRuntimeOverrides } from "../helpers/flow-runtime-linux.js";
import { createFlowBuild } from "../../runtime/src/flowdown/builds/registry.js";
import { getRun, listRuns } from "../../runtime/src/flowdown/store/runs.js";
import { registerFlowProviderGateway } from "../../runtime/src/gateway/player-one-registrations/flowProviderRuntime.js";
import {
  setFlowProviderSupervisorRuntimeForTests,
  type FlowProviderSupervisorRuntimeDependencies,
} from "../../runtime/src/flowdown/runtime/provider-supervisor.js";
import { FLOW_PROVIDER_ALLOWED_METHODS } from "../../runtime/src/flowdown/runtime/provider-grants.js";
import {
  registerFlowRuntimeGateway,
  setFlowRuntimeCredentialExecutor,
} from "../../runtime/src/gateway/player-one-registrations/flowRuntimeGateway.js";
import {
  clearFlowProviderVaultInvocationsForTests,
  setFlowProviderVaultDependenciesForTests,
} from "../../runtime/src/flowdown/runtime/provider-vault.js";
import { DEFAULT_PROJECT_ID } from "player-one/plugin-sdk/projects";
import {
  getAllFlowTriggerSubscriptions,
  registerFlowTriggerGateway,
} from "../../runtime/src/gateway/player-one-registrations/flowTriggerRuntime.js";
import { setFlowTriggerState } from "../../runtime/src/flowdown/store/trigger-registry.js";

let tmpDir: string;
let workspaceDir: string;
let preparedProviderLaunches: Parameters<
  FlowProviderSupervisorRuntimeDependencies["prepareLaunch"]
>[0][];
let issuedProviderCapabilities: Parameters<
  FlowProviderSupervisorRuntimeDependencies["issueGatewayCapability"]
>[0][];
let revokedProviderCapabilities: string[];
let preparedProviderEnvironments: Record<string, string>[];
let vaultOpenCalls: Array<{ context: Record<string, unknown>; bindingId: string }>;
let vaultReleaseCalls: Array<{ context: Record<string, unknown>; sessionId: string }>;
let vaultBrokerRegistrations: Array<{ opened: Record<string, unknown>; context: Record<string, unknown> }>;
let vaultBrokerRevocations: Array<{ scope: string; id: string }>;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-provider-runtime-"));
  workspaceDir = nodePath.join(tmpDir, "workspace");
  nodeFs.mkdirSync(workspaceDir, { recursive: true });
  setDbPathForTests(nodePath.join(tmpDir, "test.db"));
  insertWorkspace("ws_test", workspaceDir);
  // Provider dispatch is what these assert, not process isolation, which the
  // gateway-level Linux tests own.
  setFlowArtifactRuntimeDependenciesForTests(localLinuxFlowRuntimeOverrides());
  preparedProviderLaunches = [];
  issuedProviderCapabilities = [];
  revokedProviderCapabilities = [];
  preparedProviderEnvironments = [];
  vaultOpenCalls = [];
  vaultReleaseCalls = [];
  vaultBrokerRegistrations = [];
  vaultBrokerRevocations = [];
  vi.stubEnv("PLAYER_ONE_GATEWAY_TOKEN", "broad-gateway-secret");
  vi.stubEnv("OPENAI_API_KEY", "provider-secret");
  const vaultService = {
    async openUseSession(context: Record<string, unknown>, input: { bindingId: string }) {
      vaultOpenCalls.push({ context: { ...context }, bindingId: input.bindingId });
      const now = Date.now();
      const expiresAt = now + 60_000;
      const binding = {
        id: input.bindingId,
        itemId: "vault-item-test",
        createdItemVersion: 1,
        policyEpoch: 1,
        revision: 1,
        projectId: context.projectId,
        principalType: "agent",
        principalId: context.principalId,
        consumer: context.consumer,
        purpose: context.purpose,
        policy: {
          protocol: "http",
          transport: "structured",
          scheme: "https",
          host: "api.example.com",
          port: 443,
          methods: ["GET"],
          pathPrefixes: ["/v1/"],
          injection: { type: "bearer" },
          envAliases: [],
          allowPrivateNetwork: false,
          allowSameOriginRedirects: false,
          maxRequestBytes: 1_048_576,
          maxResponseBytes: 1_048_576,
          responseMode: "body",
        },
        limits: { maxConcurrentRequests: 1 },
        idleTimeoutMs: 30_000,
        absoluteTimeoutMs: 60_000,
        createdAt: now,
      };
      return {
        capability: "evuc_test_provider_capability_0123456789",
        binding,
        session: {
          id: `vault-session-${vaultOpenCalls.length}`,
          bindingId: binding.id,
          itemId: binding.itemId,
          itemVersion: 1,
          policyEpoch: 1,
          bindingRevision: 1,
          principalId: String(context.principalId),
          runtimeIdentity: String(context.runtimeIdentity),
          agentId: String(context.agentId),
          projectId: String(context.projectId),
          consumer: String(context.consumer),
          purpose: String(context.purpose),
          createdAt: now,
          lastUsedAt: now,
          idleExpiresAt: now + 30_000,
          expiresAt,
        },
      };
    },
    releaseUseSession(context: Record<string, unknown>, sessionId: string) {
      vaultReleaseCalls.push({ context: { ...context }, sessionId });
      return true;
    },
  };
  const vaultBroker = {
    async register(opened: Record<string, unknown>, context: Record<string, unknown>) {
      vaultBrokerRegistrations.push({ opened, context: { ...context } });
    },
    async revoke(scope: string, id: string) {
      vaultBrokerRevocations.push({ scope, id });
      return 1;
    },
  };
  setFlowProviderVaultDependenciesForTests({
    getService: async () => vaultService as any,
    broker: vaultBroker as any,
  });
  setFlowProviderSupervisorRuntimeForTests({
    prepareLaunch: async (input) => {
      preparedProviderLaunches.push(input);
      // The gateway's own identity, pinned so the recorded values are stable.
      const env = input.augmentEnvironment
        ? await input.augmentEnvironment({
            env: input.env,
            runtimeIdentity: "uid:24001",
            runtimeUid: 24001,
          })
        : input.env;
      preparedProviderEnvironments.push(env);
      const [command, ...args] = input.argv;
      if (!command) throw new Error("provider test argv is empty");
      return {
        command,
        args,
        cwd: input.cwd,
        env,
        runtimeIdentity: "uid:24001",
        runtimeUid: 24001,
      };
    },
    issueGatewayCapability: (
      input: Parameters<
        FlowProviderSupervisorRuntimeDependencies["issueGatewayCapability"]
      >[0],
    ) => {
      issuedProviderCapabilities.push(input);
      const capabilityId = `provider-capability-${issuedProviderCapabilities.length}`;
      return {
        token: `elrc_test_${issuedProviderCapabilities.length}`,
        capability: {
          capabilityId,
          agentId: input.agentId,
          projectId: input.projectId,
          sessionKey: input.sessionKey,
          allowedMethods: input.allowedMethods ?? [],
          allowedHttpOperations: input.allowedHttpOperations ?? [],
          issuedAtMs: Date.now(),
          expiresAtMs: Date.now() + (input.ttlMs ?? 0),
          runtimeIdentity: input.runtimeIdentity,
          runtimeUid: input.runtimeUid,
        },
      };
    },
    revokeGatewayCapability: (
      capabilityId: Parameters<
        FlowProviderSupervisorRuntimeDependencies["revokeGatewayCapability"]
      >[0],
    ) => {
      revokedProviderCapabilities.push(capabilityId);
      return true;
    },
  });
});

afterEach(async () => {
  await clearFlowProviderVaultInvocationsForTests();
  setFlowProviderVaultDependenciesForTests(null);
  setFlowRuntimeCredentialExecutor(undefined);
  setFlowProviderSupervisorRuntimeForTests(null);
  setFlowArtifactRuntimeDependenciesForTests(null);
  vi.unstubAllEnvs();
  closeDb();
  setDbPathForTests(null);
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

function makeApi() {
  const handlers = new Map<string, any>();
  const api = {
    registerGatewayMethod(name: string, handler: any) {
      handlers.set(name, handler);
    },
    on() {
      // Provider runtime tests do not exercise Player One channel hooks.
    },
    runtime: {
      subagent: {
        run: async () => ({ runId: "agent_run_1" }),
        waitForRun: async () => ({ status: "ok" }),
        getSessionMessages: async () => ({ messages: [] }),
      },
    },
  };
  registerFlowRuntimeGateway(api as any);
  registerFlowTriggerGateway(api as any);
  registerFlowProviderGateway(api as any);
  return {
    async call(method: string, params: Record<string, unknown> = {}) {
      const handler = handlers.get(method);
      if (!handler) throw new Error(`missing handler: ${method}`);
      type CallResponse = { ok: boolean; payload?: any };
      let response: CallResponse | null = null;
      await handler({
        params,
        respond(ok: boolean, payload?: unknown) {
          response = { ok, payload };
        },
      });
      if (!response) throw new Error("handler did not respond");
      // `respond` is called from inside the handler, which TS's control flow
      // cannot see, so it still believes `response` is null here and narrows
      // the post-guard type to `never`. Every property read on the result then
      // errored -- 87 of them across these four files. The cast restores the
      // shape the guard has already proved.
      return response as CallResponse;
    },
  };
}

describe("flow provider runtime", () => {
  it("discovers provider manifests from trigger-providers", async () => {
    writeProvider("imap-inbox", "draft");

    const api = makeApi();
    const listed = await api.call("flow.providers.list", { workspaceId: "ws_test" });

    expect(listed).toMatchObject({
      ok: true,
      payload: {
        providers: [
          {
            workspaceId: "ws_test",
            name: "imap-inbox",
            description: "Watches the support inbox for unread email and emits one event for each new message.",
            kind: "poller",
            state: "draft",
            manifest: {
              eventTypes: ["email.received"],
            },
          },
        ],
      },
    });
  });

  it("uses the first provider prose paragraph as a legacy description fallback", async () => {
    writeProvider("legacy-inbox", "draft", {
      description: null,
      body: "Checks the old support mailbox and reports new customer messages.",
    });

    const api = makeApi();
    const listed = await api.call("flow.providers.list", { workspaceId: "ws_test" });

    expect(listed.payload.providers[0]).toMatchObject({
      name: "legacy-inbox",
      description: "Checks the old support mailbox and reports new customer messages.",
    });
  });

  it("requires provider approval checks before activation", async () => {
    writeProvider("imap-inbox", "draft");

    const api = makeApi();
    const provider = (await api.call("flow.providers.list", { workspaceId: "ws_test" })).payload.providers[0];

    await expect(api.call("flow.providers.approval", { providerId: provider.id })).resolves.toMatchObject({
      ok: true,
      payload: {
        ready: false,
        checks: expect.arrayContaining([
          expect.objectContaining({
            id: "artifact",
            severity: "block",
          }),
        ]),
      },
    });

    await expect(api.call("flow.providers.setState", {
      providerId: provider.id,
      state: "active",
    })).resolves.toMatchObject({
      ok: false,
      payload: {
        message: expect.stringContaining("Provider is not ready to activate"),
      },
    });
  });

  it("records draft provider events without starting a flow", async () => {
    writeProvider("imap-inbox", "draft");
    writeSupportEmailFlow();
    createAcceptedBuild("support-email-review");

    const api = makeApi();
    const provider = (await api.call("flow.providers.list", { workspaceId: "ws_test" })).payload.providers[0];
    const emitted = await api.call("flow.events.emit", {
      providerId: provider.id,
      type: "email.received",
      payload: {
        mailbox: "support",
        messageId: "m1",
        subject: "Help",
        token: "secret-token",
      },
    });

    expect(emitted).toMatchObject({
      ok: true,
      payload: {
        event: {
          providerId: provider.id,
          eventType: "email.received",
          state: "draft",
          droppedReason: "provider_draft",
          payload: {
            token: "[redacted]",
          },
          startedRunIds: [],
        },
      },
    });
    await expect(api.call("flow.events.list", { providerId: provider.id })).resolves.toMatchObject({
      ok: true,
      payload: {
        events: [
          {
            providerId: provider.id,
            eventType: "email.received",
            droppedReason: "provider_draft",
          },
        ],
      },
    });
    expect(listRuns({ workspaceId: "ws_test", flowName: "support-email-review" })).toHaveLength(0);
  });

  it("dispatches active provider events into the accepted compiled flow build", async () => {
    writeProvider("imap-inbox", "draft");
    const flowPath = writeSupportEmailFlow();
    const build = createAcceptedBuild("support-email-review", flowPath);

    const api = makeApi();
    const provider = (await api.call("flow.providers.list", { workspaceId: "ws_test" })).payload.providers[0];
    await api.call("flow.providers.setState", {
      providerId: provider.id,
      state: "active",
      approvedBy: "operator-test",
      overrideApproval: true,
    });

    const emitted = await api.call("flow.events.emit", {
      providerId: provider.id,
      type: "email.received",
      payload: {
        mailbox: "support",
        messageId: "m1",
        subject: "Help",
      },
      dedupeKey: "support:m1",
    });

    expect(emitted.ok).toBe(true);
    expect(emitted.payload.event).toMatchObject({
      matchedFlowNames: ["support-email-review"],
      startedRunIds: [expect.any(String)],
      droppedReason: null,
    });

    const runId = emitted.payload.event.startedRunIds[0];
    const run = getRun(runId);
    expect(run).toMatchObject({
      flowName: "support-email-review",
      buildId: build.id,
      triggeredBy: {
        kind: "trigger",
      },
    });
    expect(run?.inputs).toMatchObject({
      payload: {
        mailbox: "support",
        messageId: "m1",
      },
    });
    await waitFor(() => getRun(runId)?.status === "completed");
  });

  it("uses compiled provider subscriptions instead of prose matching", async () => {
    writeProvider("imap-inbox", "draft", {
      eventTypes: ["email.received", "email.deleted"],
    });
    const flowPath = writeFlow("compiled-provider-route", [
      "# Flow: compiled-provider-route",
      "",
      "> Handle the connected source when the compiled trigger says it should run.",
      "",
      "## Trigger",
      "When something arrives from the connected source.",
      "",
      "## Healing",
      "### Safe to fix",
      "- Generated artifact bugs.",
      "### Warn operator",
      "- Business rule changes.",
      "### Notes",
      "- Keep the behaviour unchanged.",
      "",
      "## Steps",
      "### Handle",
      "Handle the message.",
      "",
      "## On Flow Error",
      "Warn the operator and stop.",
      "",
    ].join("\n"));
    const build = createAcceptedBuild("compiled-provider-route", flowPath, {
      triggerSubscriptions: [
        {
          kind: "event",
          provider: "imap-inbox",
          eventType: "email.received",
          delivery: { payloadPath: "payload" },
        },
      ],
    });

    const api = makeApi();
    const compiledSubscription = (await getAllFlowTriggerSubscriptions({
      workspaceId: "ws_test",
    })).find((subscription) => subscription.flowName === "compiled-provider-route");
    expect(compiledSubscription).toBeDefined();
    setFlowTriggerState({ subscription: compiledSubscription!, state: "active" });
    const provider = (await api.call("flow.providers.list", { workspaceId: "ws_test" })).payload.providers[0];
    await api.call("flow.providers.setState", {
      providerId: provider.id,
      state: "active",
      approvedBy: "operator-test",
      overrideApproval: true,
    });

    const ignored = await api.call("flow.events.emit", {
      providerId: provider.id,
      type: "email.deleted",
      payload: { mailbox: "support", messageId: "m-deleted" },
    });
    expect(ignored.payload.event).toMatchObject({
      matchedFlowNames: [],
      startedRunIds: [],
      droppedReason: "no_matching_flow_trigger",
    });

    const accepted = await api.call("flow.events.emit", {
      providerId: provider.id,
      type: "email.received",
      payload: { mailbox: "support", messageId: "m-received" },
    });
    expect(accepted.payload.event).toMatchObject({
      matchedFlowNames: ["compiled-provider-route"],
      startedRunIds: [expect.any(String)],
      droppedReason: null,
    });

    const run = getRun(accepted.payload.event.startedRunIds[0]);
    expect(run).toMatchObject({
      flowName: "compiled-provider-route",
      buildId: build.id,
    });
    await waitFor(() => getRun(accepted.payload.event.startedRunIds[0])?.status === "completed");
  });

  // An import can bring a flow whose provider's id belongs to a provider of another workspace here. The review says
  // the flow won't find its provider, so it must never be started by the other one.
  it("starts only flows of the provider's own workspace, also when another workspace's flow names its id", async () => {
    const otherDir = nodePath.join(tmpDir, "other-workspace");
    nodeFs.mkdirSync(otherDir, { recursive: true });
    insertWorkspace("ws_other", otherDir);
    writeProvider("imap-inbox", "draft");
    const api = makeApi();
    const provider = (await api.call("flow.providers.list", { workspaceId: "ws_test" })).payload.providers[0];
    await api.call("flow.providers.setState", { providerId: provider.id, state: "active", overrideApproval: true });
    createAcceptedBuild("names-the-provider", writeSupportEmailFlowNamed("names-the-provider"), {
      triggerSubscriptions: [{ kind: "event", providerId: provider.id, eventType: "email.received" }],
    });
    const [subscription] = await getAllFlowTriggerSubscriptions({ workspaceId: "ws_test" });
    setFlowTriggerState({ subscription: subscription!, state: "active" });
    const emit = async () =>
      (await api.call("flow.events.emit", { providerId: provider.id, type: "email.received", payload: {} })).payload
        .event;

    const own = await emit();
    expect(own.matchedFlowNames).toEqual(["names-the-provider"]);
    await waitFor(() => getRun(own.startedRunIds[0])?.status === "completed");

    getDb().prepare("UPDATE flow_providers SET workspaceId = 'ws_other' WHERE id = ?").run(provider.id);
    nodeFs.renameSync(
      nodePath.join(workspaceDir, "trigger-providers"),
      nodePath.join(otherDir, "trigger-providers"),
    );
    expect(await emit()).toMatchObject({ startedRunIds: [], droppedReason: "no_matching_flow_trigger" });
  });

  it("stores provider-owned state separately from flow run state", async () => {
    writeProvider("imap-inbox", "draft");
    const api = makeApi();
    const provider = (await api.call("flow.providers.list", { workspaceId: "ws_test" })).payload.providers[0];

    await expect(api.call("flow.providerState.set", {
      providerId: provider.id,
      key: "mailbox:support:lastUid",
      value: 42,
    })).resolves.toMatchObject({ ok: true });

    await expect(api.call("flow.providerState.get", {
      providerId: provider.id,
      key: "mailbox:support:lastUid",
    })).resolves.toMatchObject({
      ok: true,
      payload: { value: 42 },
    });

    await expect(api.call("flow.providerState.delete", {
      providerId: provider.id,
      key: "mailbox:support:lastUid",
    })).resolves.toMatchObject({
      ok: true,
      payload: { deleted: 1 },
    });

    await expect(api.call("flow.providerState.get", {
      providerId: provider.id,
      key: "mailbox:support:lastUid",
    })).resolves.toMatchObject({
      ok: true,
      payload: { value: null },
    });
  });

  it("can disable every provider with the provider kill switch", async () => {
    writeProvider("imap-inbox", "draft");
    writeProvider("stripe-webhook", "draft", { eventTypes: ["payment.received"] });

    const api = makeApi();
    const listed = await api.call("flow.providers.list", { workspaceId: "ws_test" });
    for (const provider of listed.payload.providers) {
      await api.call("flow.providers.setState", {
        providerId: provider.id,
        state: "active",
        overrideApproval: true,
      });
    }

    await expect(api.call("flow.providers.killAll")).resolves.toMatchObject({
      ok: true,
      payload: { disabled: 2 },
    });
    await expect(api.call("flow.providers.list", { workspaceId: "ws_test" })).resolves.toMatchObject({
      ok: true,
      payload: {
        providers: [
          { state: "disabled" },
          { state: "disabled" },
        ],
      },
    });
  });

  it("auto-disables active providers that exceed declared event rate limits", async () => {
    writeProvider("imap-inbox", "draft", {
      rateLimit: { maxEventsPerMinute: 1 },
    });

    const api = makeApi();
    const provider = (await api.call("flow.providers.list", { workspaceId: "ws_test" })).payload.providers[0];
    await api.call("flow.providers.setState", {
      providerId: provider.id,
      state: "active",
      overrideApproval: true,
    });

    const first = await api.call("flow.events.emit", {
      providerId: provider.id,
      type: "email.received",
      payload: { mailbox: "support", messageId: "m1" },
    });
    expect(first.payload.event.droppedReason).toBe("no_matching_flow_trigger");

    const second = await api.call("flow.events.emit", {
      providerId: provider.id,
      type: "email.received",
      payload: { mailbox: "support", messageId: "m2" },
    });
    expect(second.payload.event).toMatchObject({
      droppedReason: "provider_rate_limited",
      startedRunIds: [],
    });

    await expect(api.call("flow.providers.get", { providerId: provider.id })).resolves.toMatchObject({
      ok: true,
      payload: {
        provider: {
          state: "disabled",
          lastError: expect.stringContaining("maxEventsPerMinute"),
        },
      },
    });
  });

  it("samples draft provider artifacts in dry-run mode", async () => {
    writeProvider("imap-inbox", "draft");
    writeProviderScript("imap-inbox", [
      "console.log(JSON.stringify({",
      "  dryRun: process.argv.includes('--dry-run'),",
      "  providerId: process.env.FLOWDOWN_PROVIDER_ID,",
      "  providerGrant: Boolean(process.env.FLOWDOWN_PROVIDER_GRANT),",
      "  runtimeCapability: Boolean(process.env.PLAYER_ONE_RUNTIME_GATEWAY_CAPABILITY),",
      "  broadGatewayToken: Boolean(process.env.PLAYER_ONE_GATEWAY_TOKEN),",
      "  providerApiKey: Boolean(process.env.OPENAI_API_KEY)",
      "}));",
    ].join("\n"));

    const api = makeApi();
    const provider = (await api.call("flow.providers.list", { workspaceId: "ws_test" })).payload.providers[0];
    const sampled = await api.call("flow.providers.sample", { providerId: provider.id });
    expect(sampled).toMatchObject({
      ok: true,
      payload: {
        run: {
          providerId: provider.id,
          status: "running",
        },
      },
    });

    const run = await waitForProviderRun(api, sampled.payload.run.id, "completed");
    // The gateway's own provider key stays out of the provider's environment:
    // no credential name reaches a child on any installation profile since the
    // operator's local-ai #7 ruling of 2026-10-11 (27d5eea8fc,
    // `infra/agent-runtime-env.ts`). A provider that needs one binds it from the vault.
    expect(JSON.parse(run.stdout)).toMatchObject({
      dryRun: true,
      providerId: provider.id,
      providerGrant: true,
      runtimeCapability: true,
      broadGatewayToken: false,
      providerApiKey: false,
    });
    const prepared = preparedProviderLaunches.at(-1);
    expect(prepared).toMatchObject({
      argv: [process.execPath, expect.stringMatching(/provider\.mjs$/u), "--dry-run"],
    });
    expect(prepared?.env.PLAYER_ONE_GATEWAY_TOKEN).toBeUndefined();
    expect(prepared?.env.OPENAI_API_KEY).toBeUndefined();
    expect(issuedProviderCapabilities.at(-1)).toMatchObject({
      agentId: `flow-provider:ws_test:${provider.id}`,
      projectId: DEFAULT_PROJECT_ID,
      allowedMethods: FLOW_PROVIDER_ALLOWED_METHODS,
      ttlMs: 300_000,
      runtimeIdentity: "uid:24001",
      runtimeUid: 24001,
    });
    expect(revokedProviderCapabilities).toContain("provider-capability-1");
  });

  it("sets the names an older build gave a provider beside the new ones (rulings 45 and 46)", async () => {
    // Provider code is the agent's own, written against whichever names the
    // build of the day set, and it carries no build version to tell them apart.
    writeProvider("imap-inbox", "draft");
    writeProviderScript("imap-inbox", [
      "const env = process.env;",
      "const same = (legacy, current) => Boolean(env[legacy]) && env[legacy] === env[current];",
      "console.log(JSON.stringify({",
      "  workspace: same('EASY_WORKSPACE_ID', 'PLAYER_ONE_WORKSPACE_ID'),",
      "  url: same('EASY_RUNTIME_GATEWAY_URL', 'PLAYER_ONE_RUNTIME_GATEWAY_URL'),",
      "  capability: same('EASY_RUNTIME_GATEWAY_CAPABILITY', 'PLAYER_ONE_RUNTIME_GATEWAY_CAPABILITY'),",
      "}));",
    ].join("\n"));

    const api = makeApi();
    const provider = (await api.call("flow.providers.list", { workspaceId: "ws_test" })).payload.providers[0];
    const sampled = await api.call("flow.providers.sample", { providerId: provider.id });
    const run = await waitForProviderRun(api, sampled.payload.run.id, "completed");

    expect(JSON.parse(run.stdout)).toEqual({ workspace: true, url: true, capability: true });
    expect(preparedProviderEnvironments.at(-1)).toMatchObject({
      PLAYER_ONE_WORKSPACE_ID: "ws_test",
      EASY_WORKSPACE_ID: "ws_test",
      PLAYER_ONE_RUNTIME_GATEWAY_CAPABILITY: "elrc_test_1",
      EASY_RUNTIME_GATEWAY_CAPABILITY: "elrc_test_1",
    });
  });

  it("starts active provider artifacts and lets them emit events through the local bridge", async () => {
    writeProvider("imap-inbox", "draft");
    writeProviderScript("imap-inbox", [
      "import { spawnSync } from 'node:child_process';",
      "const payload = {",
      "  providerId: process.env.FLOWDOWN_PROVIDER_ID,",
      "  type: 'email.received',",
      "  payload: { mailbox: 'support', messageId: 'provider-run-1' },",
      "  dedupeKey: 'support:provider-run-1'",
      "};",
      "const result = spawnSync(process.execPath, [",
      "  process.env.FLOWDOWN_CLI_PATH,",
      "  'rpc',",
      "  'flow.events.emit',",
      "  '--json',",
      "  JSON.stringify(payload),",
      "], { encoding: 'utf8' });",
      "if (result.status !== 0) {",
      "  console.error(result.stderr || result.stdout);",
      "  process.exit(result.status || 1);",
      "}",
      "console.log(result.stdout.trim());",
    ].join("\n"));

    const api = makeApi();
    const provider = (await api.call("flow.providers.list", { workspaceId: "ws_test" })).payload.providers[0];
    await api.call("flow.providers.setState", {
      providerId: provider.id,
      state: "active",
      overrideApproval: true,
    });
    const started = await api.call("flow.providers.start", { providerId: provider.id });
    expect(started.ok).toBe(true);

    await waitForProviderRun(api, started.payload.run.id, "completed");
    await expect(api.call("flow.events.list", { providerId: provider.id })).resolves.toMatchObject({
      ok: true,
      payload: {
        events: [
          {
            providerId: provider.id,
            eventType: "email.received",
            droppedReason: "no_matching_flow_trigger",
          },
        ],
      },
    });
  });

  it("uses an approved provider binding without exposing its broker capability", async () => {
    const credentialRequests: any[] = [];
    setFlowRuntimeCredentialExecutor(async (input) => {
      credentialRequests.push(input);
      return { statusCode: 200, headers: [], text: "authenticated response" };
    });
    writeProvider("authenticated-poller", "draft", {
      credentialBindings: [
        {
          name: "source-api",
          bindingId: "binding-provider-test",
          consumer: "flow-provider:authenticated-poller",
          purpose: "poll source updates",
        },
      ],
    });
    writeProviderScript("authenticated-poller", [
      "import { spawnSync } from 'node:child_process';",
      "const common = {",
      "  providerId: process.env.FLOWDOWN_PROVIDER_ID,",
      "  providerRunId: process.env.FLOWDOWN_PROVIDER_RUN_ID,",
      "  binding: 'source-api'",
      "};",
      "const used = spawnSync(process.execPath, [",
      "  process.env.FLOWDOWN_CLI_PATH, 'rpc', 'flow.provider.credentials.use', '--json',",
      "  JSON.stringify({ ...common, request: { method: 'GET', url: 'https://api.example.com/v1/items' } }),",
      "], { encoding: 'utf8' });",
      "if (used.status !== 0) { console.error(used.stderr || used.stdout); process.exit(used.status || 1); }",
      "console.log(used.stdout.trim());",
      "const released = spawnSync(process.execPath, [",
      "  process.env.FLOWDOWN_CLI_PATH, 'rpc', 'flow.provider.credentials.release', '--json',",
      "  JSON.stringify(common),",
      "], { encoding: 'utf8' });",
      "if (released.status !== 0) { console.error(released.stderr || released.stdout); process.exit(released.status || 1); }",
    ].join("\n"));

    const api = makeApi();
    const provider = (await api.call("flow.providers.list", { workspaceId: "ws_test" })).payload.providers[0];
    await api.call("flow.providers.setState", {
      providerId: provider.id,
      state: "active",
      overrideApproval: true,
    });
    const started = await api.call("flow.providers.start", { providerId: provider.id });
    const run = await waitForProviderRun(api, started.payload.run.id, "completed");

    expect(run.stdout).toContain("authenticated response");
    expect(vaultOpenCalls).toHaveLength(1);
    expect(vaultOpenCalls[0]).toMatchObject({
      bindingId: "binding-provider-test",
      context: {
        principalId: `flow-provider:ws_test:${provider.id}`,
        runtimeIdentity: "uid:24001",
        projectId: DEFAULT_PROJECT_ID,
        consumer: "flow-provider:authenticated-poller",
        purpose: "poll source updates",
      },
    });
    expect(vaultBrokerRegistrations).toHaveLength(1);
    expect(credentialRequests).toMatchObject([
      {
        bindingName: "source-api",
        runtimeIdentity: "uid:24001",
        capability: "evuc_test_provider_capability_0123456789",
        request: { method: "GET", url: "https://api.example.com/v1/items" },
      },
    ]);
    expect(vaultBrokerRevocations).toContainEqual({
      scope: "session",
      id: "vault-session-1",
    });
    expect(vaultReleaseCalls).toHaveLength(1);

    const childEnv = preparedProviderEnvironments.at(-1) ?? {};
    expect(JSON.parse(childEnv.FLOWDOWN_VAULT_BINDINGS_JSON ?? "{}"))
      .toEqual({ "source-api": { expiresAt: expect.any(Number) } });
    expect(JSON.stringify(childEnv)).not.toContain("evuc_test_provider_capability");
    expect(JSON.stringify(childEnv)).not.toContain("provider-secret");
  });
});

function writeProvider(
  name: string,
  state: "draft" | "active" | "disabled",
  options: {
    eventTypes?: string[];
    rateLimit?: { maxEventsPerMinute?: number; maxRunsPerMinute?: number };
    description?: string | null;
    body?: string;
    credentialBindings?: Array<{
      name: string;
      bindingId: string;
      consumer: string;
      purpose: string;
    }>;
  } = {},
): string {
  const dir = nodePath.join(workspaceDir, "trigger-providers", name);
  nodeFs.mkdirSync(dir, { recursive: true });
  const providerPath = nodePath.join(dir, "PROVIDER.md");
  const eventTypes = options.eventTypes ?? ["email.received"];
  const description = options.description === undefined
    ? "Watches the support inbox for unread email and emits one event for each new message."
    : options.description;
  const lines = [
    "---",
    `name: ${name}`,
    "kind: poller",
    `state: ${state}`,
    ...(description ? [`description: ${description}`] : []),
    "eventTypes:",
    ...eventTypes.map((type) => `  - ${type}`),
    ...(options.credentialBindings
      ? [
          "credentialBindings:",
          ...options.credentialBindings.flatMap((binding) => [
            `  - name: ${binding.name}`,
            `    bindingId: ${binding.bindingId}`,
            `    consumer: ${binding.consumer}`,
            `    purpose: ${binding.purpose}`,
          ]),
        ]
      : [
          "requiredCredentials:",
          "  - name: imap-account",
          "    scope: imap-read-only",
          "    description: Read-only mailbox access.",
        ]),
    "allowedHosts:",
    "  - imap.example.com",
  ];
  if (options.rateLimit) {
    lines.push("rateLimit:");
    if (options.rateLimit.maxEventsPerMinute) {
      lines.push(`  maxEventsPerMinute: ${options.rateLimit.maxEventsPerMinute}`);
    }
    if (options.rateLimit.maxRunsPerMinute) {
      lines.push(`  maxRunsPerMinute: ${options.rateLimit.maxRunsPerMinute}`);
    }
  }
  nodeFs.writeFileSync(providerPath, [
    ...lines,
    "---",
    "",
    `# ${name}`,
    "",
    options.body ?? "Watches the support inbox.",
    "",
  ].join("\n"));
  return providerPath;
}

function writeSupportEmailFlow(): string {
  return writeSupportEmailFlowNamed("support-email-review");
}

function writeSupportEmailFlowNamed(name: string): string {
  return writeFlow(name, [
    `# Flow: ${name}`,
    "",
    "> Review support email.",
    "",
    "## Trigger",
    "When a new support email arrives in the support inbox.",
    "",
    "## Healing",
    "### Safe to fix",
    "- Generated artifact bugs.",
    "### Warn operator",
    "- Business rule changes.",
    "### Notes",
    "- Keep the behaviour unchanged.",
    "",
    "## Steps",
    "### Review",
    "Review the message.",
    "",
    "## On Flow Error",
    "Warn the operator and stop.",
    "",
  ].join("\n"));
}

function writeProviderScript(name: string, content: string): string {
  const providerDir = nodePath.join(workspaceDir, "trigger-providers", name);
  nodeFs.mkdirSync(providerDir, { recursive: true });
  const scriptPath = nodePath.join(providerDir, "provider.mjs");
  nodeFs.writeFileSync(scriptPath, `${content}\n`);
  return scriptPath;
}

function createAcceptedBuild(
  flowName: string,
  flowPath = nodePath.join(workspaceDir, "flows", flowName, "FLOW.md"),
  compileReport: Record<string, unknown> = {},
) {
  const artifactPath = nodePath.join(tmpDir, `${flowName}.mjs`);
  nodeFs.writeFileSync(artifactPath, "console.log('provider-triggered artifact ran');\n");
  return createFlowBuild({
    workspaceId: "ws_test",
    flowName,
    flowPath,
    sourceText: nodeFs.readFileSync(flowPath, "utf8"),
    artifact: {
      command: process.execPath,
      args: [artifactPath],
      cwd: tmpDir,
    },
    compileReport,
  });
}

function writeFlow(name: string, content: string): string {
  const dir = nodePath.join(workspaceDir, "flows", name);
  nodeFs.mkdirSync(dir, { recursive: true });
  const flowPath = nodePath.join(dir, "FLOW.md");
  nodeFs.writeFileSync(flowPath, content);
  return flowPath;
}

function insertWorkspace(id: string, localPath: string): void {
  const now = new Date().toISOString();
  getDb().prepare(
    `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, isManual, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, 0, 1, ?, ?)`,
  ).run(id, "ws-test", "Test Workspace", "Flow provider test workspace", localPath, now, now);
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timed out waiting for condition");
}

async function waitForProviderRun(
  api: ReturnType<typeof makeApi>,
  runId: string,
  status: "completed" | "failed" | "stopped",
  timeoutMs = 4000,
): Promise<any> {
  const start = Date.now();
  let last: any = null;
  while (Date.now() - start < timeoutMs) {
    const listed = await api.call("flow.providers.runs", {});
    last = listed.payload.runs.find((run: any) => run.id === runId);
    if (last?.status === status) return last;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for provider run ${runId}; last=${JSON.stringify(last)}`);
}
