import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { setOrchestrationDbPathForTests as setDbPathForTests, closeOrchestrationDb as closeDb, getOrchestrationDb as getDb } from "../../runtime/src/player-one-db/orchestration-store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { createProject, linkEntity } from "player-one/plugin-sdk/projects";
import { createRun, getRun, listEvents, listRuns } from "../../runtime/src/flowdown/store/runs.js";
import {
  clearFlowRuntimeHealingHostForTests,
  registerFlowRuntimeHealingHost,
} from "../../runtime/src/flowdown/runtime/healing-host.js";
import { createPluginSubagentBackend } from "../../runtime/src/gateway/loopback/subagent-backend.js";
import {
  collectFlowArtifactSecurityFindings,
  registerFlowRuntimeGateway,
  resolveAcceptedBuildTriggerState,
  setFlowRuntimeCredentialExecutor,
  validateJsonSchema,
} from "../../runtime/src/gateway/player-one-registrations/flowRuntimeGateway.js";
import { createFlowRuntimeGrant } from "../../runtime/src/flowdown/runtime/grants.js";
import { getFlowRuntimeLocalBridgeHandlerForTests } from "../../runtime/src/flowdown/runtime/local-bridge.js";
import { buildAcceptanceAgentFixtureEnvironment } from "../../runtime/src/flowdown/builds/acceptance.js";
import { registerCoreVerbs } from "../../runtime/src/gateway/player-one-registrations/runtime/verbs.js";
import { setFlowBuildArtifactRootForTests } from "../../runtime/src/flowdown/builds/artifacts.js";
import {
  clearFlowVaultInvocationsForTests,
  registerFlowVaultInvocationForTests,
} from "../../runtime/src/flowdown/runtime/artifact-runner.js";

describe("accepted build trigger staging", () => {
  const externalReport = {
    triggerSubscriptions: [
      { type: "event", eventType: "channel.message", channel: "email" },
    ],
  };

  it("defaults external subscriptions to disabled", () => {
    expect(resolveAcceptedBuildTriggerState(undefined, externalReport)).toBe("disabled");
    expect(resolveAcceptedBuildTriggerState(undefined, {
      ...externalReport,
      triggerState: "active",
    })).toBe("disabled");
  });

  it("rejects active and misspelt external trigger states", () => {
    expect(() => resolveAcceptedBuildTriggerState("active", externalReport))
      .toThrow(/must be registered disabled/i);
    expect(() => resolveAcceptedBuildTriggerState("disable", externalReport))
      .toThrow(/must be active, draft, or disabled/i);
  });

  it("keeps schedule-only builds backward compatible", () => {
    expect(resolveAcceptedBuildTriggerState(undefined, {
      triggerSubscriptions: [
        { providerName: "cron-default", eventType: "schedule.fired" },
      ],
    })).toBe("active");
  });
});

let tmpDb: string;
let tmpArtifactRoot: string;
let testProjectId: string;

beforeEach(() => {
  clearFlowRuntimeHealingHostForTests();
  const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-runtime-gateway-"));
  tmpArtifactRoot = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-build-artifacts-"));
  tmpDb = nodePath.join(dir, "test.db");
  setFlowBuildArtifactRootForTests(tmpArtifactRoot);
  setDbPathForTests(tmpDb);
  setPlayerOneDbPathForTests(nodePath.join(dir, "1p.db"));
  // A run always names a Project that exists: resolveRunProjectId validates it
  // against the store at run start. Create a real one so these fixtures match a
  // real tenant rather than a dangling id.
  testProjectId = createProject({ name: "Runtime Test" }).id;
});

afterEach(() => {
  clearFlowRuntimeHealingHostForTests();
  setFlowRuntimeCredentialExecutor(undefined);
  clearFlowVaultInvocationsForTests();
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  setFlowBuildArtifactRootForTests(null);
  try {
    nodeFs.rmSync(nodePath.dirname(tmpDb), { recursive: true, force: true });
    nodeFs.rmSync(tmpArtifactRoot, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

function createTestRun() {
  return createRun({
    flowName: "runtime-test",
    flowPath: "/tmp/runtime-test/FLOW.md",
    inputs: {},
    triggeredBy: { kind: "manual", ref: "test" },
    agentId: "main",
    sessionId: `sess_${Math.random().toString(36).slice(2, 10)}`,
    workspaceId: "ws_test",
    projectId: testProjectId,
  });
}

function makeApi(options: { assistantText?: string; gatewayOutbound?: boolean } = {}) {
  const handlers = new Map<string, any>();
  const subagentRuns: any[] = [];
  const sentMessages: any[] = [];
  const api = {
    registerGatewayMethod(name: string, handler: any) {
      handlers.set(name, handler);
    },
    runtime: {
      channel: {
        ...(options.gatewayOutbound
          ? {
              outbound: {
                sendMessage: async (params: Record<string, unknown>) => {
                  sentMessages.push(params);
                },
              },
            }
          : {}),
        telegram: {
          sendMessageTelegram: async (to: string, text: string, opts?: Record<string, unknown>) => {
            sentMessages.push({ channel: "telegram", to, text, opts });
          },
        },
      },
      subagent: {
        run: async (request: any) => {
          subagentRuns.push(request);
          return { runId: `agent_run_${subagentRuns.length}` };
        },
        waitForRun: async () => ({ status: "ok" }),
        getSessionMessages: async () => ({
          messages: options.assistantText
            ? [{ role: "assistant", content: [{ type: "text", text: options.assistantText }] }]
            : [],
        }),
      },
    },
  };
  registerFlowRuntimeGateway(api as any);
  // Boot registers the healing host alongside the runtime; healing reads the
  // slot rather than being handed the api, so a suite that skips this gets
  // `healing_unavailable` instead of a pass.
  registerFlowRuntimeHealingHost({
    createSubagentBackend: () => createPluginSubagentBackend(api as never),
    notifyOperator: async () => {},
    warn: () => {},
  });
  return {
    async call(method: string, params: Record<string, unknown>) {
      const handler = handlers.get(method);
      if (!handler) throw new Error(`missing handler: ${method}`);
      type CallResponse = { ok: boolean; payload?: unknown };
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
    subagentRuns,
    sentMessages,
  };
}

describe("flow runtime gateway", () => {
  it("executes a named credential request through the run grant without returning authority", async () => {
    const run = createTestRun();
    const grant = createFlowRuntimeGrant(run);
    registerFlowVaultInvocationForTests({
      runId: run.id,
      bindings: [
        {
          name: "billing",
          capability: "gateway-only-capability",
          runtimeIdentity: "flow-runtime-42",
        },
      ],
    });
    const calls: Array<Record<string, unknown>> = [];
    setFlowRuntimeCredentialExecutor(async (input) => {
      calls.push(input as unknown as Record<string, unknown>);
      expect(input.runtimeIdentity).toBe("flow-runtime-42");
      expect(input.capability).toBe("gateway-only-capability");
      return { statusCode: 201, text: '{"created":true}' };
    });
    const api = makeApi();

    const response = await api.call("flow.runtime.credentials.request", {
      runId: run.id,
      capabilityGrant: grant.id,
      binding: "billing",
      request: {
        method: "POST",
        url: "https://billing.example.test/v1/invoices",
        body: { total: 42 },
      },
    });

    expect(response).toEqual({ ok: true, payload: { statusCode: 201, text: '{"created":true}' } });
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(response)).not.toContain("gateway-only-capability");

    await expect(
      api.call("flow.runtime.credentials.release", {
        runId: run.id,
        capabilityGrant: grant.id,
        binding: "billing",
      }),
    ).resolves.toEqual({ ok: true, payload: { ok: true, binding: "billing", released: true } });
    await expect(
      api.call("flow.runtime.credentials.request", {
        runId: run.id,
        capabilityGrant: grant.id,
        binding: "billing",
        request: { url: "https://billing.example.test/v1/invoices" },
      }),
    ).resolves.toMatchObject({
      ok: false,
      payload: { message: expect.stringMatching(/missing|expired|released/iu) },
    });
  });

  it("fails closed for stale names, missing runs, and grants outside credential scope", async () => {
    const run = createTestRun();
    const requestOnly = createFlowRuntimeGrant(run, {
      allowedMethods: ["flow.runtime.credentials.request"],
    });
    registerFlowVaultInvocationForTests({
      runId: run.id,
      bindings: [{ name: "expired", expiresAt: Date.now() - 1 }],
    });
    const api = makeApi();

    await expect(
      api.call("flow.runtime.credentials.request", {
        runId: run.id,
        capabilityGrant: requestOnly.id,
        binding: "unknown",
        request: { url: "https://billing.example.test/v1/invoices" },
      }),
    ).resolves.toMatchObject({
      ok: false,
      payload: { message: expect.stringMatching(/missing|expired|released/iu) },
    });
    await expect(
      api.call("flow.runtime.credentials.request", {
        runId: run.id,
        capabilityGrant: requestOnly.id,
        binding: "expired",
        request: { url: "https://billing.example.test/v1/invoices" },
      }),
    ).resolves.toMatchObject({
      ok: false,
      payload: { message: expect.stringMatching(/missing|expired|released/iu) },
    });
    await expect(
      api.call("flow.runtime.credentials.use", {
        runId: run.id,
        capabilityGrant: requestOnly.id,
        binding: "expired",
        request: { url: "https://billing.example.test/v1/invoices" },
      }),
    ).resolves.toMatchObject({
      ok: false,
      payload: { message: expect.stringMatching(/does not allow/iu) },
    });
    await expect(
      api.call("flow.runtime.credentials.request", {
        runId: "run_missing",
        capabilityGrant: requestOnly.id,
        binding: "expired",
        request: { url: "https://billing.example.test/v1/invoices" },
      }),
    ).resolves.toMatchObject({
      ok: false,
      payload: { message: expect.stringMatching(/does not match run/iu) },
    });
  });

  it("reports deterministic agent-safe credential violations", () => {
    const flowDir = nodePath.join(nodePath.dirname(tmpDb), "unsafe-flow");
    nodeFs.mkdirSync(flowDir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(flowDir, "FLOW.md"), "# Unsafe flow\n");
    nodeFs.writeFileSync(
      nodePath.join(flowDir, "artifact.mjs"),
      [
        "const key = process.env.BILLING_API_KEY;",
        "const legacy = process.env.BILLING_CREDENTIALS_PATH;",
        "const child = spawn('tool', [], { env: { ...process.env } });",
        "await fetch(url, { headers: { Authorization: `Bearer ${key}` } });",
        "await vaultResolve('billing');",
      ].join("\n"),
    );

    const findings = collectFlowArtifactSecurityFindings({
      flowPath: nodePath.join(flowDir, "FLOW.md"),
      artifactCwd: flowDir,
    });

    expect(findings.map((finding) => finding.rule)).toEqual([
      "raw_secret_environment",
      "credential_file",
      "environment_inheritance",
      "credential_header",
      "vault_resolve",
    ]);
    expect(findings.map((finding) => `${finding.file}:${finding.line}`)).toEqual([
      "artifact.mjs:1",
      "artifact.mjs:2",
      "artifact.mjs:3",
      "artifact.mjs:4",
      "artifact.mjs:5",
    ]);
  });

  it("accepts structured broker requests through rt.vault", () => {
    const flowDir = nodePath.join(nodePath.dirname(tmpDb), "safe-flow");
    nodeFs.mkdirSync(flowDir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(flowDir, "FLOW.md"), "# Safe flow\n");
    nodeFs.writeFileSync(
      nodePath.join(flowDir, "artifact.mjs"),
      [
        "const response = await rt.vault.request('billing', {",
        "  method: 'POST',",
        "  url: 'https://billing.example.test/v1/invoices',",
        "  headers: { 'content-type': 'application/json' },",
        "  body: { total: 42 },",
        "});",
        "await rt.vault.release('billing');",
      ].join("\n"),
    );

    expect(
      collectFlowArtifactSecurityFindings({
        flowPath: nodePath.join(flowDir, "FLOW.md"),
        artifactCwd: flowDir,
      }),
    ).toEqual([]);
  });

  it("filters run pages and totals by project membership", async () => {
    const project = createProject({ name: "Launch" });
    const included = createTestRun();
    createRun({
      flowName: "other-flow",
      flowPath: "/tmp/other-flow/FLOW.md",
      inputs: {},
      triggeredBy: { kind: "manual", ref: "test" },
      agentId: "main",
      sessionId: "other-project-session",
      workspaceId: "other-workspace",
      projectId: "other-project",
    });
    linkEntity("flow", `${included.workspaceId}::${included.flowName}`, project.id);
    const api = makeApi();

    const response = await api.call("flow.runs.list", { projectId: project.id, limit: 1 });
    expect(response).toMatchObject({
      ok: true,
      payload: {
        runs: [{ id: included.id }],
        total: 1,
      },
    });
  });

  it("records logs, status, progress, and latest result", async () => {
    const run = createTestRun();
    const grant = createFlowRuntimeGrant(run);
    const api = makeApi();

    await expect(
      api.call("flow.runtime.log", {
        runId: run.id,
        capabilityGrant: grant.id,
        level: "info",
        message: "reading inbox",
        data: { inbox: "support" },
      }),
    ).resolves.toMatchObject({ ok: true });

    await expect(
      api.call("flow.runtime.updateStatus", {
        runId: run.id,
        capabilityGrant: grant.id,
        statusText: "Reviewing support emails",
      }),
    ).resolves.toMatchObject({ ok: true });

    await expect(
      api.call("flow.runtime.setProgress", {
        runId: run.id,
        capabilityGrant: grant.id,
        completed: 2,
        total: 5,
        label: "emails",
      }),
    ).resolves.toMatchObject({ ok: true });

    await expect(
      api.call("flow.runtime.saveResult", {
        runId: run.id,
        capabilityGrant: grant.id,
        result: { processed: 5, escalated: 1 },
      }),
    ).resolves.toMatchObject({ ok: true });

    const loaded = getRun(run.id);
    expect(loaded?.output).toEqual({ processed: 5, escalated: 1 });

    const events = listEvents({ runId: run.id });
    expect(events.map((e) => e.kind)).toEqual([
      "runtime_log",
      "runtime_status_updated",
      "runtime_progress_updated",
      "result_saved",
    ]);
  });

  it("persists the terminal result through the bridge surface", async () => {
    const run = createTestRun();
    // The merged handlers live in flowRuntimeGateway and seed the bridge
    // (#475), so the bridge saveResult is fetched after makeApi registers it.
    makeApi();
    const handler = getFlowRuntimeLocalBridgeHandlerForTests("flow.runtime.saveResult");
    expect(handler).toBeTypeOf("function");

    const payload = await handler!({
      runId: run.id,
      result: { ok: true, code: "quoted", total: 4052.16 },
    });

    expect(payload).toMatchObject({ run: { status: "completed" } });
    expect(getRun(run.id)).toMatchObject({
      status: "completed",
      output: { ok: true, code: "quoted", total: 4052.16 },
    });
    expect(listEvents({ runId: run.id }).filter((event) => event.kind === "result_saved"))
      .toHaveLength(1);
  });

  it("completes the run when a result is saved over the gateway surface (#475)", async () => {
    const run = createTestRun();
    const grant = createFlowRuntimeGrant(run);
    const api = makeApi();

    const response = await api.call("flow.runtime.saveResult", {
      runId: run.id,
      capabilityGrant: grant.id,
      result: { done: true },
    });

    expect(response).toMatchObject({ ok: true, payload: { run: { status: "completed" } } });
    expect(getRun(run.id)).toMatchObject({ status: "completed", output: { done: true } });
  });

  it("triggers healing from an error-level log on the artifact bridge surface (#475)", async () => {
    const run = createTestRun();
    makeApi();
    // Production order: the v4 verbs register after the v3 runtime
    // (plugin/index.ts), so a stale v4 bridge overwrite would surface here.
    registerCoreVerbs({ registerGatewayMethod() {} } as any);
    const log = getFlowRuntimeLocalBridgeHandlerForTests("flow.runtime.log");
    expect(log).toBeTypeOf("function");

    await log!({
      runId: run.id,
      level: "error",
      message: "artifact step failed validation",
      data: { step: 3 },
    });

    await waitFor(() =>
      listEvents({ runId: run.id }).some((event) => event.kind === "healing_requested"),
    );
  });

  it("does not re-register v3-owned flow.runtime methods on the gateway (#466, #475)", async () => {
    const run = createTestRun();
    const registered = new Map<string, number>();
    const collisions: string[] = [];
    const api = {
      registerGatewayMethod(name: string) {
        const count = (registered.get(name) ?? 0) + 1;
        registered.set(name, count);
        if (count > 1) collisions.push(name);
      },
      runtime: { channel: {}, subagent: {} },
    };

    // Same order as plugin/index.ts: v3 flowRuntimeGateway first, v4 verbs after.
    registerFlowRuntimeGateway(api as any);
    registerCoreVerbs(api as any);

    // The runtime registry is first-wins and warns on duplicates (#466): the
    // v4 copies of the six shared names must not reach it at all.
    expect(collisions).toEqual([]);

    // The artifact bridge must serve all six through the merged handlers
    // (#475): present, and saveResult carries the completion semantics.
    for (const name of [
      "flow.runtime.log",
      "flow.runtime.updateStatus",
      "flow.runtime.setProgress",
      "flow.runtime.emitEvent",
      "flow.runtime.saveResult",
      "flow.runtime.heartbeat",
    ]) {
      expect(getFlowRuntimeLocalBridgeHandlerForTests(name)).toBeTypeOf("function");
    }
    const saveResult = getFlowRuntimeLocalBridgeHandlerForTests("flow.runtime.saveResult")!;
    await saveResult({ runId: run.id, result: { done: 1 } });
    expect(getRun(run.id)).toMatchObject({ status: "completed", output: { done: 1 } });
  });

  it("reports no heartbeat stop request for running runs", async () => {
    const run = createTestRun();
    const grant = createFlowRuntimeGrant(run);
    const api = makeApi();

    const active = await api.call("flow.runtime.heartbeat", {
      runId: run.id,
      capabilityGrant: grant.id,
    });
    expect(active).toMatchObject({
      ok: true,
      payload: { stopRequested: false, status: "running" },
    });
  });

  // TODO: same v4 compilation-notes.md requirement as the flow.build tests.
  // The healing subagent dispatch depends on a registered run; the run
  // setup here calls v3-shaped pieces that need refresh.
  it.skip("requests healing analysis when a runtime error log is recorded", async () => {
    const run = createTestRun();
    const api = makeApi();

    await expect(
      api.call("flow.runtime.log", {
        runId: run.id,
        level: "error",
        message: "agent response failed validation",
        data: { phase: "classify-email" },
      }),
    ).resolves.toMatchObject({ ok: true });

    await waitFor(() => api.subagentRuns.length === 1);

    expect(api.subagentRuns[0]).toMatchObject({
      sessionKey: `flow-healing:${run.id}`,
      deliver: true,
    });
    expect(listEvents({ runId: run.id }).map((e) => e.kind)).toEqual([
      "runtime_log",
      "healing_requested",
    ]);
  });

  it("calls an agent and validates a schema-shaped response", async () => {
    const run = createTestRun();
    const grant = createFlowRuntimeGrant(run, { runtimeAgents: ["support-agent"] });
    const api = makeApi({
      assistantText: JSON.stringify({
        category: "support",
        shouldReply: true,
      }),
    });

    const response = await api.call("flow.runtime.callAgent", {
      runId: run.id,
      capabilityGrant: grant.id,
      agentId: "support-agent",
      prompt: "Classify this email.",
      responseFormat: {
        type: "json_schema",
        name: "EmailClassification",
        schema: {
          type: "object",
          required: ["category", "shouldReply"],
          properties: {
            category: { type: "string", enum: ["support", "sales", "spam"] },
            shouldReply: { type: "boolean" },
          },
          additionalProperties: false,
        },
      },
    });

    expect(response).toMatchObject({
      ok: true,
      payload: {
        status: "completed",
        data: {
          category: "support",
          shouldReply: true,
        },
        validation: {
          valid: true,
          attempts: 1,
        },
      },
    });

    expect(listEvents({ runId: run.id }).map((e) => e.kind)).toEqual([
      "agent_call_started",
      "agent_call_completed",
    ]);
  });

  it("uses a schema-checked acceptance fixture without starting a provider run", async () => {
    const marker = "call_agent:conversation=router:step=classify";
    const run = createRun({
      flowName: "runtime-test",
      flowPath: "/tmp/runtime-test/FLOW.md",
      inputs: {},
      triggeredBy: { kind: "validation", ref: "flow.build.acceptance_smoke" },
      agentId: "main",
      sessionId: `sess_${Math.random().toString(36).slice(2, 10)}`,
      workspaceId: "ws_test",
      projectId: testProjectId,
      artifactSnapshot: {
        command: "node",
        env: buildAcceptanceAgentFixtureEnvironment({
          required: true,
          tape: [{ for: marker, payload: { category: "support" } }],
        }),
      },
    });
    const grant = createFlowRuntimeGrant(run);
    const api = makeApi({ assistantText: "provider must not be called" });

    const response = await api.call("flow.runtime.callAgent", {
      runId: run.id,
      capabilityGrant: grant.id,
      prompt: "Classify this email.",
      metadata: {
        __rt: { smokeKey: marker },
        conversationId: "router",
        step: "classify",
      },
      responseFormat: {
        type: "json_schema",
        name: "Classification",
        schema: {
          type: "object",
          required: ["category"],
          properties: { category: { enum: ["support", "sales"] } },
          additionalProperties: false,
        },
      },
    });

    expect(response).toMatchObject({
      ok: true,
      payload: {
        status: "completed",
        data: { category: "support" },
        validation: { valid: true, attempts: 1 },
      },
    });
    expect(api.subagentRuns).toHaveLength(0);
    expect(listEvents({ runId: run.id }).at(-1)?.payload).toMatchObject({
      acceptanceFixture: marker,
    });
  });

  it("fails a modern acceptance call with no exact fixture before provider dispatch", async () => {
    const run = createRun({
      flowName: "runtime-test",
      flowPath: "/tmp/runtime-test/FLOW.md",
      inputs: {},
      triggeredBy: { kind: "validation", ref: "flow.build.acceptance_smoke" },
      agentId: "main",
      sessionId: `sess_${Math.random().toString(36).slice(2, 10)}`,
      workspaceId: "ws_test",
      projectId: testProjectId,
      artifactSnapshot: {
        command: "node",
        env: buildAcceptanceAgentFixtureEnvironment({ required: true, tape: [] }),
      },
    });
    const grant = createFlowRuntimeGrant(run);
    const api = makeApi({ assistantText: "provider must not be called" });
    const marker = "call_agent:conversation=router:step=classify";

    const response = await api.call("flow.runtime.callAgent", {
      runId: run.id,
      capabilityGrant: grant.id,
      prompt: "Classify this email.",
      metadata: { __rt: { smokeKey: marker } },
      responseFormat: {
        type: "json_schema",
        schema: { type: "object", required: ["category"], properties: { category: { type: "string" } } },
      },
    });

    expect(response).toMatchObject({
      ok: false,
      payload: {
        error: "flow_runtime_error",
        message: expect.stringContaining(`agent call "${marker}" with no exact case-local fixture`),
      },
    });
    expect(api.subagentRuns).toHaveLength(0);
    expect(listEvents({ runId: run.id }).at(-1)?.payload).toMatchObject({
      status: "acceptance_fixture_missing",
      marker,
    });
  });

  it("keeps the real provider fallback for legacy acceptance smoke", async () => {
    const run = createRun({
      flowName: "runtime-test",
      flowPath: "/tmp/runtime-test/FLOW.md",
      inputs: {},
      triggeredBy: { kind: "validation", ref: "flow.build.acceptance_smoke" },
      agentId: "main",
      sessionId: `sess_${Math.random().toString(36).slice(2, 10)}`,
      workspaceId: "ws_test",
      projectId: testProjectId,
      artifactSnapshot: {
        command: "node",
        env: buildAcceptanceAgentFixtureEnvironment({ required: false, tape: [] }),
      },
    });
    const grant = createFlowRuntimeGrant(run);
    const api = makeApi({ assistantText: "legacy provider reply" });

    const response = await api.call("flow.runtime.callAgent", {
      runId: run.id,
      capabilityGrant: grant.id,
      prompt: "Summarise this item.",
      responseFormat: "text",
    });

    expect(response).toMatchObject({
      ok: true,
      payload: { status: "completed", text: "legacy provider reply" },
    });
    expect(api.subagentRuns).toHaveLength(1);
  });

  it("defaults omitted agent calls to passthrough", async () => {
    const run = createTestRun();
    const grant = createFlowRuntimeGrant(run);
    const api = makeApi({
      assistantText: "raw LLM answer",
    });

    const response = await api.call("flow.runtime.callAgent", {
      runId: run.id,
      capabilityGrant: grant.id,
      prompt: "Summarise this item.",
      responseFormat: "text",
    });

    expect(response).toMatchObject({
      ok: true,
      payload: {
        status: "completed",
        text: "raw LLM answer",
      },
    });
    expect(api.subagentRuns[0]).toMatchObject({
      agentId: "passthrough",
      deliver: false,
    });
    expect(api.subagentRuns[0].sessionKey).toContain("agent:passthrough:flow-runtime:");

    const events = listEvents({ runId: run.id });
    expect(events.map((e) => e.kind)).toEqual(["agent_call_started", "agent_call_completed"]);
    expect(events[0].payload).toMatchObject({ agentId: "passthrough" });
  });

  it("allows explicit passthrough calls through the default runtime grant", async () => {
    const run = createTestRun();
    const grant = createFlowRuntimeGrant(run);
    const api = makeApi({
      assistantText: "raw LLM answer",
    });

    const response = await api.call("flow.runtime.callAgent", {
      runId: run.id,
      capabilityGrant: grant.id,
      agentId: "passthrough",
      prompt: "Summarise this item.",
      responseFormat: "text",
    });

    expect(response).toMatchObject({
      ok: true,
      payload: {
        status: "completed",
        text: "raw LLM answer",
      },
    });
    expect(api.subagentRuns[0]).toMatchObject({
      agentId: "passthrough",
    });
    expect(api.subagentRuns[0].sessionKey).toContain("agent:passthrough:flow-runtime:");
  });

  it("sends messages through configured channel runtime tools", async () => {
    const run = createTestRun();
    const grant = createFlowRuntimeGrant(run);
    const api = makeApi({ gatewayOutbound: true });

    const response = await api.call("flow.runtime.tools.call", {
      runId: run.id,
      capabilityGrant: grant.id,
      name: "channel_send",
      input: {
        channel: "telegram",
        to: "555000123",
        text: "SHA-256: abc123",
        accountId: "main",
      },
    });

    expect(response).toMatchObject({
      ok: true,
      payload: {
        tool: "channel_send",
        status: "sent",
        channel: "telegram",
        to: "555000123",
        accountId: "main",
      },
    });
    expect(api.sentMessages).toHaveLength(1);
    expect(api.sentMessages[0]).toMatchObject({
      channel: "telegram",
      to: "555000123",
      content: "SHA-256: abc123",
      accountId: "main",
    });
    expect(typeof api.sentMessages[0].idempotencyKey).toBe("string");
  });

  it("sends email through the gateway's registered channel adapter", async () => {
    const run = createTestRun();
    const grant = createFlowRuntimeGrant(run);
    const api = makeApi({ gatewayOutbound: true });

    const response = await api.call("flow.runtime.tools.call", {
      runId: run.id,
      capabilityGrant: grant.id,
      name: "channel_send",
      input: {
        channel: "email",
        to: "person@example.com",
        text: "Daily safety report\nEverything is healthy.",
        accountId: "mail",
      },
    });

    expect(response).toMatchObject({
      ok: true,
      payload: {
        tool: "channel_send",
        status: "sent",
        channel: "email",
        to: "person@example.com",
        accountId: "mail",
      },
    });
    expect(api.sentMessages[0]).toMatchObject({
      channel: "email",
      to: "person@example.com",
      content: "Daily safety report\nEverything is healthy.",
      subject: "Daily safety report",
      accountId: "mail",
    });
  });

  it("rejects raw flow.build calls without a verified compiler-job admission", async () => {
    const dir = nodePath.dirname(tmpDb);
    const flowPath = nodePath.join(dir, "FLOW.md");
    const artifactPath = nodePath.join(dir, "no-smoke-artifact.mjs");
    nodeFs.writeFileSync(flowPath, "# Flow: bad\n\n## Steps\n### Start\nRun.\n");
    nodeFs.writeFileSync(artifactPath, "process.exit(0);\n");
    const api = makeApi();

    const response = await api.call("flow.build", {
      workspaceId: "ws_test",
      flowName: "missing-smoke-input",
      flowPath,
      sourceText: nodeFs.readFileSync(flowPath, "utf8"),
      artifact: {
        command: process.execPath,
        args: [artifactPath],
        cwd: dir,
      },
      smokeRuns: [{ name: "raw-rpc", input: {}, tape: [] }],
    });

    expect(response).toMatchObject({
      ok: false,
      payload: {
        error: "flow_runtime_error",
        message: expect.stringContaining("flowdown_preflight_required"),
      },
    });
    const builds = getDb().prepare("SELECT COUNT(*) AS count FROM flow_builds").get() as {
      count: number;
    };
    expect(builds.count).toBe(0);
  });

  // Two tests covering the v3 manifest (top-level `smokeInput`) and the
  // legacy `compileReport.testMode.acceptanceSmokeInput` transition shape
  // were removed when v4 made `smokeTape` plus a written `compilation-notes.md`
  // mandatory on flow.build. The acceptance path no longer accepts the v3
  // shape, and "(during transition)" in the test name was the giveaway --
  // the transition is over. v4 acceptance is covered by the live compile
  // pipeline and the runtime smoke/scenarios pack, not by this unit file.
});

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timed out waiting for condition");
}

describe("validateJsonSchema", () => {
  const schema = {
    type: "object",
    required: ["category", "shouldReply"],
    properties: {
      category: { type: "string", enum: ["support", "sales", "spam"] },
      shouldReply: { type: "boolean" },
    },
    additionalProperties: false,
  };

  it("accepts values that match the schema", () => {
    expect(
      validateJsonSchema(
        {
          category: "support",
          shouldReply: true,
        },
        schema,
      ),
    ).toEqual({ valid: true, errors: [] });
  });

  it("reports missing, enum, and additional property errors", () => {
    const result = validateJsonSchema(
      {
        category: "billing",
        extra: true,
      },
      schema,
    );

    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.errors).toContain("$.shouldReply is required");
      expect(result.errors).toContain('$.category must be one of "support", "sales", "spam"');
      expect(result.errors).toContain("$.extra is not allowed");
    }
  });

  it("enforces nullable type arrays, composition and nested constraints", () => {
    const schema = {
      type: "object",
      required: ["label", "items", "choice"],
      additionalProperties: false,
      properties: {
        label: { type: ["string", "null"], minLength: 3, pattern: "^[A-Z]" },
        items: {
          type: "array",
          minItems: 1,
          uniqueItems: true,
          items: {
            type: "object",
            required: ["score"],
            additionalProperties: { type: "string", minLength: 2 },
            properties: { score: { type: "integer", minimum: 1, maximum: 5 } },
          },
        },
        choice: { oneOf: [{ const: "yes" }, { type: "integer", minimum: 10 }] },
      },
    };

    expect(validateJsonSchema({
      label: "Abc",
      items: [{ score: 3, note: "ok" }],
      choice: 10,
    }, schema)).toEqual({ valid: true, errors: [] });

    const invalid = validateJsonSchema({
      label: "",
      items: [{ score: 0, note: "x" }, { score: 0, note: "x" }],
      choice: 2,
    }, schema);
    expect(invalid.valid).toBe(false);
    expect(invalid.errors.join("\n")).toMatch(/at least 3 characters|pattern/iu);
    expect(invalid.errors.join("\n")).toMatch(/score must be at least 1/iu);
    expect(invalid.errors.join("\n")).toMatch(/note must contain at least 2/iu);
    expect(invalid.errors.join("\n")).toMatch(/exactly one oneOf/iu);

    expect(validateJsonSchema({ label: {}, items: [{ score: 3 }], choice: "yes" }, schema).valid)
      .toBe(false);
  });
});

// #548: flow.runs.clear is destructive, so it is strict about its arguments. A
// probe that passed `{ runId }` -- a key the method never understood -- had the
// key ignored and the call fall through to the unscoped default, which deleted
// 1,109 runs of history on mai. The RPC now refuses what it does not understand
// and never clears everything unless told to in so many words.
describe("flow.runs.clear argument contract (#548)", () => {
  function terminalRun(workspaceId = "ws_test"): ReturnType<typeof createRun> {
    const run = createRun({
      flowName: "clear-test",
      flowPath: "/tmp/clear-test/FLOW.md",
      inputs: {},
      triggeredBy: { kind: "manual", ref: "test" },
      agentId: "main",
      sessionId: `sess_${Math.random().toString(36).slice(2, 10)}`,
      workspaceId,
      projectId: testProjectId,
    });
    getDb().prepare("UPDATE flow_runs SET status = 'completed', completedAt = ? WHERE id = ?").run(new Date().toISOString(), run.id);
    return run;
  }
  const remainingIds = () => listRuns({ limit: 500 }).map((r) => r.id).sort();

  it("refuses an unrecognised scoping argument, names the accepted ones, and deletes nothing", async () => {
    const run = terminalRun();
    const api = makeApi();
    const response = await api.call("flow.runs.clear", { runId: run.id });
    expect(response.ok).toBe(false);
    const message = String((response.payload as { message?: string })?.message ?? "");
    expect(message).toContain("unrecognised argument runId");
    expect(message).toContain("workspaceId, flowName, status, olderThanMs, all");
    expect(message).toContain("all: true");
    expect(message).toContain("Nothing was deleted");
    expect(remainingIds()).toEqual([run.id]);
  });

  it("refuses an unknown key even beside a valid scope (fail closed)", async () => {
    const run = terminalRun();
    const api = makeApi();
    const response = await api.call("flow.runs.clear", { workspaceId: run.workspaceId, runIds: [run.id] });
    expect(response.ok).toBe(false);
    expect(String((response.payload as { message?: string })?.message)).toContain("unrecognised argument runIds");
    expect(remainingIds()).toEqual([run.id]);
  });

  it("refuses a call with no scope and no explicit all, and deletes nothing", async () => {
    const run = terminalRun();
    const api = makeApi();
    const response = await api.call("flow.runs.clear", {});
    expect(response.ok).toBe(false);
    expect(String((response.payload as { message?: string })?.message)).toMatch(/no scope given.*all: true.*Nothing was deleted/);
    expect(remainingIds()).toEqual([run.id]);
  });

  it("clears everything terminal only with all: true", async () => {
    const a = terminalRun("ws_a");
    const b = terminalRun("ws_b");
    const live = createTestRun();
    const api = makeApi();
    const response = await api.call("flow.runs.clear", { all: true });
    expect(response).toMatchObject({ ok: true, payload: { deleted: 2, skipped: 1 } });
    expect(remainingIds()).toEqual([live.id]);
    expect([a.id, b.id].every((id) => !remainingIds().includes(id))).toBe(true);
  });

  it("clears only the named scope", async () => {
    const a = terminalRun("ws_a");
    const b = terminalRun("ws_b");
    const api = makeApi();
    const response = await api.call("flow.runs.clear", { workspaceId: "ws_a" });
    expect(response).toMatchObject({ ok: true, payload: { deleted: 1 } });
    expect(remainingIds()).toEqual([b.id]);
    expect(remainingIds()).not.toContain(a.id);
  });
});
