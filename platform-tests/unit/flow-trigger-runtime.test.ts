import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { setOrchestrationDbPathForTests as setDbPathForTests, closeOrchestrationDb as closeDb, getOrchestrationDb as getDb } from "../../runtime/src/player-one-db/orchestration-store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { createFlowBuild } from "../../runtime/src/flowdown/builds/registry.js";
import {
  NO_BUILD_TRIGGER_ERROR,
  UNRECOGNISED_TRIGGER_ROW_ERROR,
  UNSCHEDULED_CRON_TRIGGER_ERROR,
  assertCompiledTriggerRowsAcceptable,
  flowTriggerRequiresStagedActivation,
  isFlowScheduleDeclaration,
  legacyCompiledSubscriptionId,
  recordFlowTriggerFire,
  registerFlowTriggerStatesForFlow,
  setFlowTriggerState,
} from "../../runtime/src/flowdown/store/trigger-registry.js";
import { runFlowCronTick } from "../../runtime/src/gateway/player-one-registrations/flowCronScheduler.js";
import { setFlowArtifactRuntimeDependenciesForTests } from "../../runtime/src/flowdown/runtime/artifact-runner.js";
import { localLinuxFlowRuntimeOverrides } from "../helpers/flow-runtime-linux.js";
import {
  removeFlowBuildArtifactDirectory,
  setFlowBuildArtifactRootForTests,
  stageFlowBuildArtifact,
} from "../../runtime/src/flowdown/builds/artifacts.js";
import { digestFlowdownIngressContract } from "../../runtime/src/flowdown/ingress/contract.js";
import {
  deriveIssuedFlowReadinessReportId,
  saveIssuedFlowReadinessReport,
} from "../../runtime/src/flowdown/builds/readiness-registry.js";
import { listFlows } from "../../runtime/src/flowdown/list.js";
import { createFlowRuntimeGrant, validateFlowRuntimeGrant } from "../../runtime/src/flowdown/runtime/grants.js";
import { getRun, listEvents, listRuns } from "../../runtime/src/flowdown/store/runs.js";
import {
  createFlowdownCompilerBuildAdmission,
  registerFlowRuntimeGateway,
  resolveAcceptedBuildTriggerState,
  runFlowBuild,
} from "../../runtime/src/gateway/player-one-registrations/flowRuntimeGateway.js";
import { commitAcceptedFlowBuild } from "../../runtime/src/flowdown/builds/commit.js";
import { fireCompiledTrigger } from "../../runtime/src/flowdown/runtime/trigger-fire.js";
import { registerFlowTriggerGateway } from "../../runtime/src/gateway/player-one-registrations/flowTriggerRuntime.js";
import {
  channelEventMatches,
  normaliseMessageReceivedEvent,
} from "../../runtime/src/flowdown/ingress/trigger-matching.js";
import {
  bindFlowTriggerFire,
  createFlowTriggersSetStateTool,
  createFlowTriggersTestFireTool,
} from "../../runtime/src/agents/tools/flowdown/flow-triggers.js";
import { createProject, flowProjectEntityId, setEntityProjects } from "player-one/plugin-sdk/projects";

let tmpDir: string;
let workspaceDir: string;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-trigger-runtime-"));
  workspaceDir = nodePath.join(tmpDir, "workspace");
  nodeFs.mkdirSync(workspaceDir, { recursive: true });
  setFlowBuildArtifactRootForTests(nodePath.join(tmpDir, "flowdown-builds"));
  setPlayerOneDbPathForTests(nodePath.join(tmpDir, "1p.db"));
  setDbPathForTests(nodePath.join(tmpDir, "test.db"));
  insertWorkspace("ws_test", workspaceDir);
  // Trigger firing here is about routing, not process isolation, which the
  // gateway-level Linux tests own.
  setFlowArtifactRuntimeDependenciesForTests(localLinuxFlowRuntimeOverrides());
});

afterEach(() => {
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  setFlowArtifactRuntimeDependenciesForTests(null);
  setFlowBuildArtifactRootForTests(null);
  try {
    removeFlowBuildArtifactDirectory(nodePath.join(tmpDir, "flowdown-builds"));
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

function makeApi() {
  const handlers = new Map<string, any>();
  const hooks = new Map<
    string,
    Array<(event: unknown, context?: unknown) => Promise<void> | void>
  >();
  const api = {
    registerGatewayMethod(name: string, handler: any) {
      handlers.set(name, handler);
    },
    on(name: string, handler: any) {
      const current = hooks.get(name) ?? [];
      current.push(handler);
      hooks.set(name, current);
    },
    logger: {
      info() {},
      warn() {},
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
  return {
    async call(method: string, params: Record<string, unknown> = {}, client?: unknown) {
      const handler = handlers.get(method);
      if (!handler) throw new Error(`missing handler: ${method}`);
      type CallResponse = { ok: boolean; payload?: any };
      let response: CallResponse | null = null;
      await handler({
        params,
        client,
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
    async emit(name: string, event: unknown, context?: unknown) {
      for (const hook of hooks.get(name) ?? []) {
        await hook(event, context);
      }
    },
    /**
     * Run a CLAIMING hook the way the runtime runs it: in order, stopping at
     * the first handler that claims. `emit` above is the fire-and-forget
     * shape and throws the result away, which is exactly what an inbound_claim
     * assertion needs to see.
     */
    async emitClaim(name: string, event: unknown, context?: unknown) {
      for (const hook of hooks.get(name) ?? []) {
        const result = (await hook(event, context)) as { handled?: boolean } | undefined;
        if (result?.handled) {
          return result;
        }
      }
      return undefined;
    },
  };
}

// `FlowEvent.payload` is the raw JSON blob column, typed `unknown` at the source
// because the shape depends on the event kind: read fields through this so a
// payload that is not an object fails here by name.
function payloadOf(event: { payload: unknown }): Record<string, unknown> {
  const payload = event.payload;
  if (payload === null || typeof payload !== "object") {
    throw new Error(`flow event payload is not an object: ${JSON.stringify(payload)}`);
  }
  return payload as Record<string, unknown>;
}

describe("flow trigger runtime", () => {
  it("derives trigger subscriptions from readable Trigger prose", async () => {
    writeFlow(
      "trigger-readable",
      [
        "# Flow: trigger-readable",
        "",
        "> Test flow.",
        "",
        "## Trigger",
        "Every weekday morning after the support inbox is ready.",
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
        "Review the inbox.",
        "",
        "## On Flow Error",
        "Warn the operator and stop.",
        "",
      ].join("\n"),
    );

    const api = makeApi();
    const listed = await api.call("flowdown.triggers.list");

    expect(listed.ok).toBe(true);
    expect(listed.payload.subscriptions).toHaveLength(1);
    // A source's schedule sentence is not an expression and there is no build
    // to run: the row lists disabled, names the next step, and refuses to
    // activate with no_build on the RPC the UI calls.
    expect(listed.payload.subscriptions[0]).toMatchObject({
      flowName: "trigger-readable",
      workspaceId: "ws_test",
      type: "cron",
      state: "disabled",
      lastError: NO_BUILD_TRIGGER_ERROR,
      declaration: {
        description: expect.stringContaining("weekday morning"),
      },
    });
    expect(listed.payload.subscriptions[0].declaration.schedule).toBeUndefined();

    const disabled = await api.call("flowdown.triggers.setState", {
      id: listed.payload.subscriptions[0].id,
      state: "disabled",
    });
    expect(disabled).toMatchObject({ ok: true });
    const reactivated = await api.call("flowdown.triggers.setState", {
      id: listed.payload.subscriptions[0].id,
      state: "active",
    });
    expect(reactivated).toMatchObject({
      ok: false,
      payload: {
        message: expect.stringMatching(
          /^no_build: flow 'trigger-readable' has no accepted compiled build.*Compile and accept the flow \(flow_build\)/,
        ),
      },
    });
    expect(
      getDb()
        .prepare("SELECT state FROM flow_trigger_state WHERE id = ?")
        .get(listed.payload.subscriptions[0].id),
    ).toEqual({ state: "disabled" });
  });

  it("keeps source-derived external triggers inert before an accepted build", async () => {
    writeFlow(
      "trigger-source-only",
      [
        "# Flow: trigger-source-only",
        "",
        "> Test flow.",
        "",
        "## Trigger",
        "When a new support email arrives.",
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
      ].join("\n"),
    );

    const api = makeApi();
    const listed = await api.call("flowdown.triggers.list");
    const subscription = listed.payload.subscriptions.find(
      (entry: any) => entry.flowName === "trigger-source-only",
    );

    expect(subscription).toMatchObject({
      type: "event",
      state: "disabled",
    });
    expect(
      getDb().prepare("SELECT state FROM flow_trigger_state WHERE id = ?").get(subscription.id),
    ).toBeUndefined();

    setFlowTriggerState({ subscription, state: "active" });
    expect(
      getDb().prepare("SELECT state FROM flow_trigger_state WHERE id = ?").get(subscription.id),
    ).toEqual({ state: "active" });

    const relisted = await api.call("flowdown.triggers.list");
    const staged = relisted.payload.subscriptions.find(
      (entry: any) => entry.id === subscription.id,
    );
    expect(staged).toMatchObject({ state: "disabled" });
    expect(
      getDb().prepare("SELECT state FROM flow_trigger_state WHERE id = ?").get(subscription.id),
    ).toEqual({ state: "disabled" });

    await api.emit("message_received", {
      channel: "email",
      accountId: "support",
      senderId: "customer@example.com",
      chatId: "customer@example.com",
      text: "A support request",
    });
    expect(
      listRuns({
        workspaceId: "ws_test",
        flowName: "trigger-source-only",
      }),
    ).toHaveLength(0);

    const activated = await api.call("flowdown.triggers.setState", {
      id: subscription.id,
      state: "active",
    });
    // No build answers before readiness: nothing could run this trigger yet.
    expect(activated).toMatchObject({
      ok: false,
      payload: {
        message: expect.stringContaining(
          "no_build: flow 'trigger-source-only' has no accepted compiled build",
        ),
      },
    });
  });

  it("does not let a stale legacy build revive a source-derived external trigger", async () => {
    const flowPath = writeFlow(
      "trigger-stale-legacy",
      baseFlow("When a support email arrives.").replace(
        "# Flow: trigger-stale",
        "# Flow: trigger-stale-legacy",
      ),
    );
    const artifactPath = nodePath.join(tmpDir, "artifact-stale-legacy.mjs");
    nodeFs.writeFileSync(artifactPath, "console.log('must not run');\n");
    createFlowBuild({
      workspaceId: "ws_test",
      flowName: "trigger-stale-legacy",
      flowPath,
      sourceText: nodeFs.readFileSync(flowPath, "utf8"),
      artifact: {
        command: process.execPath,
        args: [artifactPath],
        cwd: tmpDir,
      },
    });

    const api = makeApi();
    const before = await api.call("flowdown.triggers.list");
    const subscription = before.payload.subscriptions.find(
      (entry: any) => entry.flowName === "trigger-stale-legacy",
    );
    expect(subscription).toMatchObject({ state: "active" });
    setFlowTriggerState({ subscription, state: "active" });

    nodeFs.appendFileSync(flowPath, "\n<!-- changed after build -->\n");
    const after = await api.call("flowdown.triggers.list");
    const staged = after.payload.subscriptions.find(
      (entry: any) => entry.flowName === "trigger-stale-legacy",
    );
    expect(staged).toMatchObject({ state: "disabled" });
    expect(
      getDb().prepare("SELECT state FROM flow_trigger_state WHERE id = ?").get(subscription.id),
    ).toEqual({ state: "disabled" });

    await api.emit("message_received", {
      channel: "email",
      accountId: "support",
      senderId: "customer@example.com",
      chatId: "customer@example.com",
      text: "A support request",
    });
    expect(
      listRuns({
        workspaceId: "ws_test",
        flowName: "trigger-stale-legacy",
      }),
    ).toHaveLength(0);
  });

  it("test-fires an accepted compiled build instead of the legacy interpreter", async () => {
    const flowPath = writeFlow(
      "trigger-compiled",
      [
        "# Flow: trigger-compiled",
        "",
        "> Test flow.",
        "",
        "## Trigger",
        "When a new support email arrives.",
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
      ].join("\n"),
    );
    const artifactPath = nodePath.join(tmpDir, "artifact.mjs");
    nodeFs.writeFileSync(artifactPath, "console.log('trigger artifact ran');\n");
    const sourceText = nodeFs.readFileSync(flowPath, "utf8");
    const executionProject = createProject({ name: "Trigger execution" });
    const visibleProject = createProject({ name: "Trigger visibility" });
    setEntityProjects("flow", flowProjectEntityId("ws_test", "trigger-compiled"), [
      executionProject.id,
      visibleProject.id,
    ]);
    const build = createFlowBuild({
      workspaceId: "ws_test",
      flowName: "trigger-compiled",
      flowPath,
      executionProjectId: executionProject.id,
      sourceText,
      artifact: {
        command: process.execPath,
        args: [artifactPath],
        cwd: tmpDir,
      },
    });

    const api = makeApi();
    const listed = await api.call("flowdown.triggers.list");
    const sub = listed.payload.subscriptions[0];
    const fired = await api.call("flowdown.triggers.testFire", { id: sub.id });

    expect(fired).toMatchObject({
      ok: true,
      payload: {
        outcome: {
          ok: true,
          buildId: build.id,
          runId: expect.any(String),
        },
      },
    });

    const run = getRun(fired.payload.outcome.runId);
    expect(run).toMatchObject({
      flowName: "trigger-compiled",
      buildId: build.id,
      sourceHash: build.sourceHash,
      projectId: executionProject.id,
      triggeredBy: { kind: "trigger", ref: sub.id },
    });
    await waitFor(() => getRun(run!.id)?.status === "completed");
    const events = listEvents({ runId: run!.id });
    expect(events.find((event) => event.kind === "artifact_stdout")?.payload).toMatchObject({
      text: expect.stringContaining("trigger artifact ran"),
    });
  });

  it("does not start an automatic trigger when its build Project binding is stale", async () => {
    const flowPath = writeFlow(
      "trigger-stale-project",
      baseFlow("Every weekday morning.").replace(
        "# Flow: trigger-stale",
        "# Flow: trigger-stale-project",
      ),
    );
    const artifactPath = nodePath.join(tmpDir, "artifact-stale-project.mjs");
    nodeFs.writeFileSync(artifactPath, "console.log('must not run');\n");
    const executionProject = createProject({ name: "Stale trigger execution" });
    const entityId = flowProjectEntityId("ws_test", "trigger-stale-project");
    setEntityProjects("flow", entityId, [executionProject.id]);
    const build = createFlowBuild({
      workspaceId: "ws_test",
      flowName: "trigger-stale-project",
      flowPath,
      executionProjectId: executionProject.id,
      artifact: {
        command: process.execPath,
        args: [artifactPath],
        cwd: tmpDir,
      },
    });
    const api = makeApi();
    const listed = await api.call("flowdown.triggers.list");
    const sub = listed.payload.subscriptions.find(
      (entry: any) => entry.flowName === "trigger-stale-project",
    );
    setEntityProjects("flow", entityId, []);

    // The subject is the fire guard; a source row without a build-registered
    // schedule now lists disabled by default, so arm it explicitly.
    setFlowTriggerState({ subscription: sub, state: "active" });
    const fired = await fireCompiledTrigger(sub, {
      reason: "cron",
      payload: {},
    });

    expect(fired).toMatchObject({
      ok: false,
      code: "execution_project_invalid",
      buildId: build.id,
      error: expect.stringContaining("no longer linked"),
    });
    expect(
      listRuns({
        workspaceId: "ws_test",
        flowName: "trigger-stale-project",
      }),
    ).toHaveLength(0);
  });

  it("keeps v1 executable after an overwritten v2 candidate is rejected", async () => {
    const flowPath = writeFlow(
      "immutable-trigger",
      baseFlow("When a support message arrives.").replace(
        "# Flow: trigger-stale",
        "# Flow: immutable-trigger",
      ),
    );
    const sourceDir = nodePath.dirname(flowPath);
    const sourceArtifactPath = nodePath.join(sourceDir, "artifact.mjs");
    nodeFs.writeFileSync(sourceArtifactPath, "console.log('accepted-v1');\n");

    const v1 = await stageFlowBuildArtifact(
      { command: process.execPath, args: ["artifact.mjs"], cwd: sourceDir },
      sourceDir,
    );
    v1.createAcceptanceCopy().discard();
    const acceptedArtifact = v1.promote();
    const accepted = commitAcceptedFlowBuild({
      build: {
        workspaceId: "ws_test",
        flowName: "immutable-trigger",
        flowPath,
        artifact: acceptedArtifact,
        compileReport: {
          triggerSubscriptions: [
            {
              kind: "event",
              eventType: "channel.message",
              channel: "email",
              filter: { accountId: "support" },
            },
          ],
        },
      },
      triggers: {
        workspaceId: "ws_test",
        flowName: "immutable-trigger",
        flowPath,
        state: "active",
      },
    });
    v1.retain();

    nodeFs.writeFileSync(sourceArtifactPath, "console.log('rejected-v2');\n");
    const rejectedV2 = await stageFlowBuildArtifact(
      { command: process.execPath, args: ["artifact.mjs"], cwd: sourceDir },
      sourceDir,
    );
    rejectedV2.discard();

    expect(
      nodeFs.readFileSync(nodePath.join(acceptedArtifact.cwd!, "artifact.mjs"), "utf8"),
    ).toContain("accepted-v1");
    const api = makeApi();
    const acceptedSubscription = setFlowTriggerState({
      subscription: accepted.triggers[0]!,
      state: "active",
    });
    const fired = await fireCompiledTrigger(acceptedSubscription, {
      reason: "message_received",
      payload: { message: { text: "run accepted bytes" } },
    });
    expect(fired.ok, JSON.stringify(fired)).toBe(true);
    expect(fired.buildId).toBe(accepted.build.id);
    await waitFor(() => getRun(fired.runId!)?.status === "completed");
    const output = listEvents({ runId: fired.runId! })
      .filter((event) => event.kind === "artifact_stdout")
      .map((event) => String(payloadOf(event).text ?? ""))
      .join("");
    expect(output).toContain("accepted-v1");
    expect(output).not.toContain("rejected-v2");
  });

  it("fires event triggers from live message_received hooks", async () => {
    const flowPath = writeFlow(
      "trigger-live-message",
      [
        "# Flow: trigger-live-message",
        "",
        "> Test flow.",
        "",
        "## Trigger",
        "When a Telegram message arrives.",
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
        "### Reply",
        "Reply to the message.",
        "",
        "## On Flow Error",
        "Warn the operator and stop.",
        "",
      ].join("\n"),
    );
    const artifactPath = nodePath.join(tmpDir, "artifact-live-message.mjs");
    nodeFs.writeFileSync(
      artifactPath,
      [
        "const input = JSON.parse(process.env.PLAYER_ONE_FLOW_INPUT_JSON || '{}');",
        "console.log(JSON.stringify(input.payload.message));",
      ].join("\n"),
    );
    const build = createFlowBuild({
      workspaceId: "ws_test",
      flowName: "trigger-live-message",
      flowPath,
      sourceText: nodeFs.readFileSync(flowPath, "utf8"),
      artifact: {
        command: process.execPath,
        args: [artifactPath],
        cwd: tmpDir,
      },
    });

    const api = makeApi();
    await api.emit(
      "message_received",
      {
        from: "telegram:sender-1",
        content: "hello from channel",
        timestamp: 1710000000,
        metadata: {
          originatingChannel: "telegram",
          chatId: "123456",
          conversationId: "123456",
          messageId: "telegram-message-1",
          senderId: "sender-1",
          accountId: "support",
        },
      },
      {
        channelId: "telegram",
        accountId: "support",
        conversationId: "123456",
      },
    );

    await waitFor(
      () => listRuns({ workspaceId: "ws_test", flowName: "trigger-live-message" }).length === 1,
    );
    const run = listRuns({ workspaceId: "ws_test", flowName: "trigger-live-message" })[0];
    expect(run).toMatchObject({
      flowName: "trigger-live-message",
      buildId: build.id,
    });
    await waitFor(() => getRun(run.id)?.status === "completed");
    const stdout = listEvents({ runId: run.id }).find((event) => event.kind === "artifact_stdout");
    expect(stdout?.payload).toMatchObject({
      text: expect.stringContaining('"channel":"telegram"'),
    });
    expect(stdout?.payload).toMatchObject({
      text: expect.stringContaining('"text":"hello from channel"'),
    });
  });

  /**
   * `handling` decides whether a matching flow OWNS the inbound message. The
   * decision is made in the inbound_claim step, before dispatch, and it is a
   * decision only: the flow is still started by the message_received path, so
   * the claim has to keep the observer fan-out alive or it would suppress the
   * very flow that claimed.
   */
  describe("handling: a flow that owns the inbound message", () => {
    function writeHandlingFlow(name: string) {
      return writeFlow(
        name,
        [
          `# Flow: ${name}`,
          "",
          "> Test flow.",
          "",
          "## Trigger",
          "When a Telegram message arrives.",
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
          "### Reply",
          "Reply to the message.",
          "",
          "## On Flow Error",
          "Warn the operator and stop.",
          "",
        ].join("\n"),
      );
    }

    function buildWithHandling(
      name: string,
      handling?: "observe" | "handle",
      extraRow?: Record<string, unknown>,
    ) {
      const flowPath = writeHandlingFlow(name);
      const artifactPath = nodePath.join(tmpDir, `artifact-${name}.mjs`);
      nodeFs.writeFileSync(artifactPath, "console.log('ok');");
      return createFlowBuild({
        workspaceId: "ws_test",
        flowName: name,
        flowPath,
        sourceText: nodeFs.readFileSync(flowPath, "utf8"),
        artifact: { command: process.execPath, args: [artifactPath], cwd: tmpDir },
        compileReport: {
          triggerSubscriptions: [
            {
              kind: "event",
              eventType: "channel.message",
              channel: "telegram",
              ...(handling ? { handling } : {}),
              ...(extraRow ?? {}),
              filter: { accountId: "primary", messageType: "text" },
            },
          ],
        },
      });
    }

    const inboundEvent = {
      content: "hello from channel",
      channel: "telegram",
      accountId: "primary",
      conversationId: "123456",
      senderId: "sender-1",
      messageId: "telegram-claim-1",
      isGroup: false,
    };
    const inboundContext = { channelId: "telegram", accountId: "primary", conversationId: "123456" };

    async function activate(api: ReturnType<typeof makeApi>, flowName: string) {
      // reregisterFlow writes the state rows; it revives them staged, which is
      // the contract activation readiness guards.
      await api.call("flowdown.triggers.reregisterFlow", { workspaceId: "ws_test", flowName });
      const listed = await api.call("flowdown.triggers.list");
      const sub = listed.payload.subscriptions.find((entry: any) => entry.flowName === flowName);
      expect(sub).toBeTruthy();
      // Activation readiness is a separate contract with its own tests. This
      // one is about what an ACTIVE handling subscription does to an inbound,
      // so the state row is moved directly rather than re-testing that gate.
      const updated = getDb()
        .prepare("UPDATE flow_trigger_state SET state = 'active' WHERE id = ?")
        .run(sub.id);
      expect(updated.changes).toBe(1);
      const reread = await api.call("flowdown.triggers.list");
      expect(
        reread.payload.subscriptions.find((entry: any) => entry.id === sub.id)?.state,
      ).toBe("active");
      return sub;
    }

    it("carries handling from the compiled manifest row into the registered declaration", async () => {
      buildWithHandling("trigger-handling-declared", "handle");
      const api = makeApi();
      const listed = await api.call("flowdown.triggers.list");
      const sub = listed.payload.subscriptions.find(
        (entry: any) => entry.flowName === "trigger-handling-declared",
      );
      expect(sub).toMatchObject({ declaration: { handling: "handle" } });
    });

    /**
     * `inbound.routing` is read when a build is accepted, not at dispatch, so
     * the only thing the registry owes it is to carry it through untouched:
     * the declaration is the manifest row spread whole, and a reader of the
     * registered subscription must see what the compiler wrote.
     */
    it("carries inbound.routing from the compiled manifest row into the registered declaration", async () => {
      buildWithHandling("trigger-routing-declared", "handle", { inbound: { routing: "deterministic" } });
      const api = makeApi();
      const listed = await api.call("flowdown.triggers.list");
      const sub = listed.payload.subscriptions.find(
        (entry: any) => entry.flowName === "trigger-routing-declared",
      );
      expect(sub).toMatchObject({ declaration: { inbound: { routing: "deterministic" } } });
    });

    it("claims a matching inbound and asks for the observers to still run", async () => {
      buildWithHandling("trigger-handling-handle", "handle");
      const api = makeApi();
      await activate(api, "trigger-handling-handle");

      const claim = await api.emitClaim("inbound_claim", inboundEvent, inboundContext);

      expect(claim).toEqual({ handled: true, notifyObservers: true });
    });

    it("does not claim when the row says observe, and not when it says nothing at all", async () => {
      buildWithHandling("trigger-handling-observe", "observe");
      buildWithHandling("trigger-handling-absent");
      const api = makeApi();
      await activate(api, "trigger-handling-observe");
      await activate(api, "trigger-handling-absent");

      expect(await api.emitClaim("inbound_claim", inboundEvent, inboundContext)).toBeUndefined();
    });

    it("does not claim an inbound its filter does not match", async () => {
      buildWithHandling("trigger-handling-other-account", "handle");
      const api = makeApi();
      await activate(api, "trigger-handling-other-account");

      const claim = await api.emitClaim(
        "inbound_claim",
        { ...inboundEvent, accountId: "somewhere-else" },
        { ...inboundContext, accountId: "somewhere-else" },
      );

      expect(claim).toBeUndefined();
    });

    it("does not claim while the handling subscription is not active", async () => {
      buildWithHandling("trigger-handling-inactive", "handle");
      const api = makeApi();
      // Registered but left disabled, which is where a staged trigger sits.
      expect(await api.emitClaim("inbound_claim", inboundEvent, inboundContext)).toBeUndefined();
    });
  });

  /**
   * A flow compiled BEFORE `handling` existed must behave exactly as it did.
   *
   * The manifest row below is copied verbatim out of this same suite as it
   * stood at 6ce36170d, the commit before the inbound-claim work, from the
   * "prefers compiled trigger subscriptions over runtime prose inference"
   * case. It is a real pre-change row rather than one composed for this test,
   * which is the whole point: it carries no `handling` key because the field
   * did not exist when it was written.
   */
  describe("a build compiled before handling existed", () => {
    const PRE_CHANGE_TRIGGER_ROW = {
      kind: "event",
      eventType: "channel.message",
      channel: "telegram",
      filter: {
        accountId: "primary",
        from: ["sender-1"],
        messageType: "text",
      },
      delivery: { payloadPath: "payload.message" },
    };

    function buildPreChangeFlow(name: string) {
      const flowPath = writeFlow(
        name,
        [
          `# Flow: ${name}`,
          "",
          "> Test flow.",
          "",
          "## Trigger",
          "When a Telegram message arrives.",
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
          "### Reply",
          "Reply to the message.",
          "",
          "## On Flow Error",
          "Warn the operator and stop.",
          "",
        ].join("\n"),
      );
      const artifactPath = nodePath.join(tmpDir, `artifact-${name}.mjs`);
      nodeFs.writeFileSync(artifactPath, "console.log('ok');");
      return createFlowBuild({
        workspaceId: "ws_test",
        flowName: name,
        flowPath,
        sourceText: nodeFs.readFileSync(flowPath, "utf8"),
        artifact: { command: process.execPath, args: [artifactPath], cwd: tmpDir },
        compileReport: { triggerSubscriptions: [PRE_CHANGE_TRIGGER_ROW] },
      });
    }

    it("loads and registers with no recompile, no diagnostic and no handling on the declaration", async () => {
      const build = buildPreChangeFlow("pre-change-observe");
      const api = makeApi();
      const listed = await api.call("flowdown.triggers.list");
      const sub = listed.payload.subscriptions.find((entry: any) => entry.flowName === "pre-change-observe");

      expect(sub).toBeTruthy();
      expect(sub.type).toBe("event");
      // No diagnostic: the row is readable exactly as it was accepted, and
      // nothing asks for a recompile or complains about a missing field.
      expect(sub.lastError).toBeUndefined();
      expect(sub.declaration).not.toHaveProperty("handling");
      expect(sub.declaration).toMatchObject({
        source: "compiled-build",
        eventType: "channel.message",
        filter: { source: "channel", channel: "telegram", accountId: "primary" },
      });
      expect(build.artifactAvailable).toBe(true);
    });

    it("is still accepted by the accept-time row gate", () => {
      expect(() => assertCompiledTriggerRowsAcceptable([PRE_CHANGE_TRIGGER_ROW])).not.toThrow();
    });

    it("does not claim a matching inbound, so the agent still gets its turn", async () => {
      buildPreChangeFlow("pre-change-no-claim");
      const api = makeApi();
      await api.call("flowdown.triggers.reregisterFlow", {
        workspaceId: "ws_test",
        flowName: "pre-change-no-claim",
      });
      const listed = await api.call("flowdown.triggers.list");
      const sub = listed.payload.subscriptions.find((entry: any) => entry.flowName === "pre-change-no-claim");
      getDb().prepare("UPDATE flow_trigger_state SET state = 'active' WHERE id = ?").run(sub.id);

      const inbound = {
        content: "hello from channel",
        channel: "telegram",
        accountId: "primary",
        conversationId: "123456",
        senderId: "sender-1",
        messageId: "pre-change-1",
        isGroup: false,
      };
      const context = { channelId: "telegram", accountId: "primary", conversationId: "123456" };

      // Nothing claims, which is what leaves dispatch-from-config free to make
      // the agent turn; that half is pinned in the runtime's own
      // dispatch-from-config suite.
      expect(await api.emitClaim("inbound_claim", inbound, context)).toBeUndefined();
    });

    it("takes a real shipped example manifest, compiled weeks before any of this, untouched", async () => {
      // The strongest form of the same proof: not a literal in a test file but
      // a manifest committed to the repository, in the shape the compiler
      // emits, last written well before `handling` existed. If anyone ever
      // edits that example to carry the field, this test says so rather than
      // quietly losing its meaning.
      const manifest = JSON.parse(
        nodeFs.readFileSync(
          nodePath.join(
            import.meta.dirname,
            "../..",
            "flowdown/runtime/js/lib/examples/approval-request/manifest.json",
          ),
          "utf8",
        ),
      ) as { triggerSubscriptions: Array<Record<string, unknown>> };
      const row = manifest.triggerSubscriptions[0];
      expect(row).not.toHaveProperty("handling");
      expect(row).toMatchObject({ eventType: "channel.message", channel: "email" });
      expect(() => assertCompiledTriggerRowsAcceptable(manifest.triggerSubscriptions)).not.toThrow();

      const flowPath = writeFlow(
        "shipped-example-observe",
        ["# Flow: shipped-example-observe", "", "> Test flow.", "", "## Trigger", "When an email arrives.", ""].join(
          "\n",
        ),
      );
      const artifactPath = nodePath.join(tmpDir, "artifact-shipped-example.mjs");
      nodeFs.writeFileSync(artifactPath, "console.log('ok');");
      createFlowBuild({
        workspaceId: "ws_test",
        flowName: "shipped-example-observe",
        flowPath,
        sourceText: nodeFs.readFileSync(flowPath, "utf8"),
        artifact: { command: process.execPath, args: [artifactPath], cwd: tmpDir },
        compileReport: { triggerSubscriptions: manifest.triggerSubscriptions },
      });

      const api = makeApi();
      await api.call("flowdown.triggers.reregisterFlow", {
        workspaceId: "ws_test",
        flowName: "shipped-example-observe",
      });
      const listed = await api.call("flowdown.triggers.list");
      const sub = listed.payload.subscriptions.find(
        (entry: any) => entry.flowName === "shipped-example-observe",
      );
      expect(sub.declaration).not.toHaveProperty("handling");
      expect(sub.lastError).toBeUndefined();
      getDb().prepare("UPDATE flow_trigger_state SET state = 'active' WHERE id = ?").run(sub.id);

      // Its own filter's sender, so the row genuinely matches, and it is still
      // not claimed: observe is what a manifest without the field means.
      expect(
        await api.emitClaim(
          "inbound_claim",
          {
            content: "please approve",
            channel: "email",
            accountId: "default",
            conversationId: "requester@example.com",
            senderId: "requester@example.com",
            messageId: "shipped-example-1",
            isGroup: false,
          },
          { channelId: "email", accountId: "default", conversationId: "requester@example.com" },
        ),
      ).toBeUndefined();
    });

    it("keeps its subscription id, and therefore its state row, across this change", async () => {
      // The id is a hash over the declaration, and the declaration is the
      // manifest row spread whole. A row that never carried `handling` hashes
      // to what it always hashed to, so a roll finds the same row and leaves
      // it enabled or disabled exactly as the operator left it.
      buildPreChangeFlow("pre-change-stable-id");
      const api = makeApi();
      const first = await api.call("flowdown.triggers.list");
      const before = first.payload.subscriptions.find(
        (entry: any) => entry.flowName === "pre-change-stable-id",
      ).id;
      await api.call("flowdown.triggers.reregisterFlow", {
        workspaceId: "ws_test",
        flowName: "pre-change-stable-id",
      });
      const second = await api.call("flowdown.triggers.list");
      const after = second.payload.subscriptions.find(
        (entry: any) => entry.flowName === "pre-change-stable-id",
      ).id;
      expect(after).toBe(before);
    });

    it("changes its subscription id when an author adds handling, so the trigger re-stages", async () => {
      // The other half of the same mechanism, and the operational gotcha:
      // editing a live flow to add `handling` is a DIFFERENT declaration, so
      // it registers as a new subscription in the staged state rather than
      // inheriting the old row's active state. A changed trigger has to be
      // activated deliberately, which is the contract reregisterFlow states.
      buildPreChangeFlow("pre-change-id-shift");
      const api = makeApi();
      const before = (await api.call("flowdown.triggers.list")).payload.subscriptions.find(
        (entry: any) => entry.flowName === "pre-change-id-shift",
      );

      const flowPath = nodePath.join(workspaceDir, "flows", "pre-change-id-shift", "FLOW.md");
      const artifactPath = nodePath.join(tmpDir, "artifact-pre-change-id-shift.mjs");
      createFlowBuild({
        workspaceId: "ws_test",
        flowName: "pre-change-id-shift",
        flowPath,
        sourceText: nodeFs.readFileSync(flowPath, "utf8"),
        artifact: { command: process.execPath, args: [artifactPath], cwd: tmpDir },
        compileReport: {
          triggerSubscriptions: [{ ...PRE_CHANGE_TRIGGER_ROW, handling: "handle" }],
        },
      });

      const after = (await api.call("flowdown.triggers.list")).payload.subscriptions.find(
        (entry: any) => entry.flowName === "pre-change-id-shift",
      );
      expect(after.id).not.toBe(before.id);
      expect(after.declaration).toMatchObject({ handling: "handle" });
      expect(after.state).toBe("disabled");
    });

    it("still fires on the message_received path, exactly as it did", async () => {
      const build = buildPreChangeFlow("pre-change-fires");
      const api = makeApi();
      await api.call("flowdown.triggers.reregisterFlow", {
        workspaceId: "ws_test",
        flowName: "pre-change-fires",
      });
      const listed = await api.call("flowdown.triggers.list");
      const sub = listed.payload.subscriptions.find((entry: any) => entry.flowName === "pre-change-fires");
      getDb().prepare("UPDATE flow_trigger_state SET state = 'active' WHERE id = ?").run(sub.id);

      await api.emit(
        "message_received",
        {
          from: "telegram:sender-1",
          content: "hello from channel",
          timestamp: 1710000000,
          metadata: {
            originatingChannel: "telegram",
            chatId: "123456",
            conversationId: "123456",
            messageId: "pre-change-fires-1",
            senderId: "sender-1",
            accountId: "primary",
          },
        },
        { channelId: "telegram", accountId: "primary", conversationId: "123456" },
      );

      await waitFor(() => listRuns({ workspaceId: "ws_test", flowName: "pre-change-fires" }).length === 1);
      const run = listRuns({ workspaceId: "ws_test", flowName: "pre-change-fires" })[0];
      expect(run).toMatchObject({ flowName: "pre-change-fires", buildId: build.id });
    });
  });

  it("does not fire broad non-channel event triggers for inbound messages", async () => {
    const flowPath = writeFlow(
      "trigger-broad-business-event",
      [
        "# Flow: trigger-broad-business-event",
        "",
        "> Test flow.",
        "",
        "## Trigger",
        "When a new customer is created.",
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
        "Review the customer.",
        "",
        "## On Flow Error",
        "Warn the operator and stop.",
        "",
      ].join("\n"),
    );
    const artifactPath = nodePath.join(tmpDir, "artifact-broad-business-event.mjs");
    nodeFs.writeFileSync(artifactPath, "console.log('should not run');\n");
    const build = createFlowBuild({
      workspaceId: "ws_test",
      flowName: "trigger-broad-business-event",
      flowPath,
      sourceText: nodeFs.readFileSync(flowPath, "utf8"),
      artifact: {
        command: process.execPath,
        args: [artifactPath],
        cwd: tmpDir,
      },
    });

    const api = makeApi();
    await api.emit(
      "message_received",
      {
        from: "telegram:sender-1",
        content: "hello from channel",
        metadata: {
          originatingChannel: "telegram",
          chatId: "123456",
          messageId: "telegram-message-2",
        },
      },
      {
        channelId: "telegram",
        conversationId: "123456",
      },
    );

    expect(
      listRuns({ workspaceId: "ws_test", flowName: "trigger-broad-business-event" }),
    ).toHaveLength(0);
  });

  it("fires broad plain-English external channel message triggers", async () => {
    const flowPath = writeFlow(
      "trigger-external-channel-message",
      [
        "# Flow: trigger-external-channel-message",
        "",
        "> Test flow.",
        "",
        "## Trigger",
        "Event-driven: run this flow whenever a new message is received for the main agent from a person or external channel.",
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
        "### Reply",
        "Reply to the message.",
        "",
        "## On Flow Error",
        "Warn the operator and stop.",
        "",
      ].join("\n"),
    );
    const artifactPath = nodePath.join(tmpDir, "artifact-external-channel-message.mjs");
    nodeFs.writeFileSync(artifactPath, "console.log('external channel message trigger ran');\n");
    createFlowBuild({
      workspaceId: "ws_test",
      flowName: "trigger-external-channel-message",
      flowPath,
      sourceText: nodeFs.readFileSync(flowPath, "utf8"),
      artifact: {
        command: process.execPath,
        args: [artifactPath],
        cwd: tmpDir,
      },
    });

    const api = makeApi();
    await api.emit(
      "message_received",
      {
        from: "telegram:sender-1",
        content: "hello from channel",
        metadata: {
          originatingChannel: "telegram",
          chatId: "123456",
          messageId: "telegram-message-1",
        },
      },
      {
        channelId: "telegram",
        conversationId: "123456",
      },
    );

    await waitFor(
      () =>
        listRuns({ workspaceId: "ws_test", flowName: "trigger-external-channel-message" })
          .length === 1,
    );
    const run = listRuns({
      workspaceId: "ws_test",
      flowName: "trigger-external-channel-message",
    })[0];
    await waitFor(() => getRun(run.id)?.status === "completed");
  });

  it("prefers compiled trigger subscriptions over runtime prose inference", async () => {
    const flowPath = writeFlow(
      "trigger-compiled-subscription",
      [
        "# Flow: trigger-compiled-subscription",
        "",
        "> Test flow.",
        "",
        "## Trigger",
        "When a message is received through the selected connected source.",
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
        "### Reply",
        "Reply to the message.",
        "",
        "## On Flow Error",
        "Warn the operator and stop.",
        "",
      ].join("\n"),
    );
    const artifactPath = nodePath.join(tmpDir, "artifact-compiled-subscription.mjs");
    nodeFs.writeFileSync(artifactPath, "console.log('compiled subscription trigger ran');\n");
    const build = createFlowBuild({
      workspaceId: "ws_test",
      flowName: "trigger-compiled-subscription",
      flowPath,
      sourceText: nodeFs.readFileSync(flowPath, "utf8"),
      artifact: {
        command: process.execPath,
        args: [artifactPath],
        cwd: tmpDir,
      },
      compileReport: {
        triggerSubscriptions: [
          {
            kind: "event",
            eventType: "channel.message",
            channel: "telegram",
            filter: {
              accountId: "primary",
              from: ["sender-1"],
              messageType: "text",
            },
            delivery: { payloadPath: "payload.message" },
          },
        ],
      },
    });

    const api = makeApi();
    const listed = await api.call("flowdown.triggers.list");
    const sub = listed.payload.subscriptions.find(
      (entry: any) => entry.flowName === "trigger-compiled-subscription",
    );
    expect(sub).toMatchObject({
      type: "event",
      declaration: {
        source: "compiled-build",
        eventType: "channel.message",
        filter: {
          source: "channel",
          channel: "telegram",
        },
      },
    });

    const registered = await api.call("flowdown.triggers.reregisterFlow", {
      workspaceId: "ws_test",
      flowName: "trigger-compiled-subscription",
    });
    expect(registered).toMatchObject({
      ok: true,
      payload: {
        flowName: "trigger-compiled-subscription",
        registered: 1,
        subscriptions: [
          {
            id: sub.id,
            state: "disabled",
          },
        ],
      },
    });
    const row = getDb()
      .prepare("SELECT id, state FROM flow_trigger_state WHERE id = ?")
      .get(sub.id) as { id: string; state: string } | undefined;
    expect(row).toEqual({ id: sub.id, state: "disabled" });
    getDb()
      .prepare("UPDATE workspaces SET kind = 'agent', agentId = 'main' WHERE id = ?")
      .run("ws_test");
    const stateTool = createFlowTriggersSetStateTool(workspaceDir, { agentId: "main" });

    const ingress = [
      {
        id: "telegram-message",
        kind: "channel" as const,
        channel: "telegram",
        accountId: "primary",
        senderIds: ["sender-1"],
        messageType: "text",
      },
    ];
    const missing = await api.call("flowdown.triggers.setState", {
      id: sub.id,
      state: "active",
      ingress,
    });
    expect(missing).toMatchObject({
      ok: false,
      payload: { message: expect.stringContaining("activation_readiness_required") },
    });
    const missingToolResult = await stateTool.execute("tool-missing", {
      id: sub.id,
      state: "active",
      ingress,
    });
    expect(JSON.parse(missingToolResult.content[0]?.text ?? "{}")).toMatchObject({
      ok: false,
      error: expect.stringContaining("activation_readiness_required"),
    });
    const fabricated = await api.call("flowdown.triggers.setState", {
      id: sub.id,
      state: "active",
      readinessReportId: "f".repeat(64),
      ingress,
    });
    expect(fabricated).toMatchObject({
      ok: false,
      payload: { message: expect.stringContaining("activation_readiness_not_issued") },
    });
    const wrongContract = await api.call("flowdown.triggers.setState", {
      id: sub.id,
      state: "active",
      readinessReportId: "f".repeat(64),
      ingress: [{ ...ingress[0], channel: "slack" }],
    });
    expect(wrongContract).toMatchObject({
      ok: false,
      payload: { message: expect.stringContaining("activation_readiness_contract_mismatch") },
    });
    expect(
      getDb().prepare("SELECT state FROM flow_trigger_state WHERE id = ?").get(sub.id),
    ).toEqual({ state: "disabled" });

    const readinessReportId = issueActivationReadiness({
      sourceHash: build.sourceHash!,
      buildId: build.id,
      flowPath,
      workspaceId: "ws_test",
      ingressContractDigest: digestFlowdownIngressContract(ingress),
    });

    const activated = await api.call("flowdown.triggers.setState", {
      id: sub.id,
      state: "active",
      readinessReportId,
      ingress,
    });
    expect(activated).toMatchObject({
      ok: true,
      payload: { subscription: { id: sub.id, state: "active" } },
    });
    await stateTool.execute("tool-disable", { id: sub.id, state: "disabled" });
    const activatedByTool = await stateTool.execute("tool-activate", {
      id: sub.id,
      state: "active",
      readinessReportId,
      ingress,
    });
    expect(JSON.parse(activatedByTool.content[0]?.text ?? "{}")).toMatchObject({
      ok: true,
      subscription: { id: sub.id, state: "active" },
    });

    await api.emit(
      "message_received",
      {
        from: "slack:sender-1",
        content: "wrong channel",
        metadata: {
          originatingChannel: "slack",
          chatId: "123456",
          messageId: "compiled-subscription-slack",
        },
      },
      {
        channelId: "slack",
        conversationId: "123456",
      },
    );
    expect(
      listRuns({ workspaceId: "ws_test", flowName: "trigger-compiled-subscription" }),
    ).toHaveLength(0);

    await api.emit(
      "message_received",
      {
        from: "telegram:sender-1",
        content: "right channel",
        metadata: {
          originatingChannel: "telegram",
          accountId: "primary",
          chatId: "123456",
          messageId: "compiled-subscription-telegram",
        },
      },
      {
        channelId: "telegram",
        accountId: "primary",
        conversationId: "123456",
      },
    );

    await waitFor(
      () =>
        listRuns({ workspaceId: "ws_test", flowName: "trigger-compiled-subscription" }).length ===
        1,
    );
    const run = listRuns({ workspaceId: "ws_test", flowName: "trigger-compiled-subscription" })[0];
    await waitFor(() => getRun(run.id)?.status === "completed");
  });

  it("rejects an activation report after the accepted build is replaced", async () => {
    const flowPath = writeFlow(
      "trigger-activation-build-binding",
      baseFlow("When a support email arrives.").replace(
        "# Flow: trigger-stale",
        "# Flow: trigger-activation-build-binding",
      ),
    );
    const artifactPath = nodePath.join(tmpDir, "artifact-activation-build-binding.mjs");
    nodeFs.writeFileSync(artifactPath, "console.log('activation build binding');\n");
    const buildParams = {
      workspaceId: "ws_test",
      flowName: "trigger-activation-build-binding",
      flowPath,
      sourceText: nodeFs.readFileSync(flowPath, "utf8"),
      artifact: {
        command: process.execPath,
        args: [artifactPath],
        cwd: tmpDir,
      },
      compileReport: {
        triggerSubscriptions: [
          {
            kind: "event",
            eventType: "channel.message",
            channel: "email",
            filter: { accountId: "support", from: ["customer@example.com"] },
          },
        ],
      },
    };
    const firstAccepted = commitAcceptedFlowBuild({
      build: buildParams,
      triggers: {
        workspaceId: "ws_test",
        flowName: "trigger-activation-build-binding",
        flowPath,
      },
    });
    const firstBuild = firstAccepted.build;
    const subscription = firstAccepted.triggers[0]!;
    expect(subscription.state).toBe("disabled");
    const api = makeApi();
    const ingress = [
      {
        id: "support-email",
        kind: "channel" as const,
        channel: "email",
        accountId: "support",
        senderIds: ["customer@example.com"],
      },
    ];
    const staleReportId = issueActivationReadiness({
      sourceHash: firstBuild.sourceHash!,
      buildId: firstBuild.id,
      flowPath,
      workspaceId: "ws_test",
      ingressContractDigest: digestFlowdownIngressContract(ingress),
    });
    const firstActivation = await api.call("flowdown.triggers.setState", {
      id: subscription.id,
      state: "active",
      readinessReportId: staleReportId,
      ingress,
    });
    expect(firstActivation).toMatchObject({
      ok: true,
      payload: { subscription: { id: subscription.id, state: "active" } },
    });
    recordFlowTriggerFire({
      subscription: firstActivation.payload.subscription,
      error: "flow_run_project_required",
    });
    expect(
      getDb().prepare("SELECT lastError FROM flow_trigger_state WHERE id = ?").get(subscription.id),
    ).toEqual({ lastError: "flow_run_project_required" });

    const replacementAccepted = commitAcceptedFlowBuild({
      build: buildParams,
      triggers: {
        workspaceId: "ws_test",
        flowName: "trigger-activation-build-binding",
        flowPath,
      },
    });
    const replacementBuild = replacementAccepted.build;
    expect(replacementAccepted.triggers[0]).toMatchObject({
      id: subscription.id,
      state: "disabled",
    });
    expect(replacementAccepted.triggers[0]?.lastError).toBeUndefined();
    expect(
      getDb().prepare("SELECT lastError FROM flow_trigger_state WHERE id = ?").get(subscription.id),
    ).toEqual({ lastError: null });
    const staleAttempt = await api.call("flowdown.triggers.setState", {
      id: subscription.id,
      state: "active",
      readinessReportId: staleReportId,
      ingress,
    });
    expect(staleAttempt).toMatchObject({
      ok: false,
      payload: { message: expect.stringContaining("activation_readiness_stale") },
    });
    expect(
      getDb().prepare("SELECT state FROM flow_trigger_state WHERE id = ?").get(subscription.id),
    ).toEqual({ state: "disabled" });

    const currentReportId = issueActivationReadiness({
      sourceHash: replacementBuild.sourceHash!,
      buildId: replacementBuild.id,
      flowPath,
      workspaceId: "ws_test",
      ingressContractDigest: digestFlowdownIngressContract(ingress),
    });
    const activated = await api.call("flowdown.triggers.setState", {
      id: subscription.id,
      state: "active",
      readinessReportId: currentReportId,
      ingress,
    });
    expect(activated).toMatchObject({
      ok: true,
      payload: { subscription: { id: subscription.id, state: "active" } },
    });
  });

  it("keeps unregister idempotent until an explicit re-registration", async () => {
    const flowPath = writeFlow(
      "trigger-unregister",
      [
        "# Flow: trigger-unregister",
        "",
        "> Test flow.",
        "",
        "## Trigger",
        "When a support email arrives.",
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
      ].join("\n"),
    );
    const artifactPath = nodePath.join(tmpDir, "artifact-unregister.mjs");
    nodeFs.writeFileSync(artifactPath, "console.log('trigger artifact ran');\n");
    createFlowBuild({
      workspaceId: "ws_test",
      flowName: "trigger-unregister",
      flowPath,
      sourceText: nodeFs.readFileSync(flowPath, "utf8"),
      artifact: {
        command: process.execPath,
        args: [artifactPath],
        cwd: tmpDir,
      },
      compileReport: {
        triggerSubscriptions: [
          {
            kind: "event",
            eventType: "channel.message",
            channel: "email",
            filter: { accountId: "support", messageType: "text" },
          },
        ],
      },
    });

    const api = makeApi();
    const before = await api.call("flowdown.triggers.list");
    const subscription = before.payload.subscriptions.find(
      (entry: any) => entry.flowName === "trigger-unregister",
    );
    expect(subscription).toMatchObject({ state: "disabled", fireCount: 0 });

    const first = await api.call("flowdown.triggers.unregisterFlow", {
      workspaceId: "ws_test",
      flowName: "trigger-unregister",
    });
    expect(first).toMatchObject({
      ok: true,
      payload: {
        removed: 1,
        alreadyUnregistered: false,
        flowRetained: true,
      },
    });
    expect(nodeFs.existsSync(flowPath)).toBe(true);
    expect(
      getDb()
        .prepare("SELECT count(*) AS count FROM flow_builds WHERE workspaceId = ? AND flowName = ?")
        .get("ws_test", "trigger-unregister"),
    ).toEqual({ count: 1 });
    expect(
      getDb().prepare("SELECT state FROM flow_trigger_state WHERE id = ?").get(subscription.id),
    ).toEqual({ state: "unregistered" });

    const staleDispatch = await fireCompiledTrigger(subscription, {
      reason: "message_received",
      payload: { message: { text: "already captured before unregister" } },
    });
    expect(staleDispatch).toMatchObject({ ok: false, code: "inactive" });
    expect(listRuns({ workspaceId: "ws_test", flowName: "trigger-unregister" })).toHaveLength(0);

    const afterFirst = await api.call("flowdown.triggers.list");
    expect(
      afterFirst.payload.subscriptions.filter(
        (entry: any) => entry.flowName === "trigger-unregister",
      ),
    ).toHaveLength(0);
    const [flow] = (await listFlows({ workspaceId: "ws_test" })).filter(
      (entry) => entry.name === "trigger-unregister",
    );
    expect(flow).toMatchObject({
      triggers: [],
      unregisteredTriggerCount: 1,
    });
    await api.emit(
      "message_received",
      {
        from: "sender-1",
        content: "should stay unregistered",
        metadata: {
          originatingChannel: "email",
          accountId: "support",
          chatId: "thread-1",
          messageId: "email-message-1",
        },
      },
      {
        channelId: "email",
        accountId: "support",
        conversationId: "thread-1",
      },
    );
    expect(listRuns({ workspaceId: "ws_test", flowName: "trigger-unregister" })).toHaveLength(0);

    const second = await api.call("flowdown.triggers.unregisterFlow", {
      workspaceId: "ws_test",
      flowName: "trigger-unregister",
    });
    expect(second).toMatchObject({
      ok: true,
      payload: {
        removed: 0,
        alreadyUnregistered: true,
      },
    });

    const setState = await api.call("flowdown.triggers.setState", {
      id: subscription.id,
      state: "disabled",
    });
    expect(setState).toMatchObject({
      ok: false,
      payload: {
        error: "flow_trigger_error",
        message: expect.stringContaining("not found"),
      },
    });

    const reRegistered = await api.call("flowdown.triggers.reregisterFlow", {
      workspaceId: "ws_test",
      flowName: "trigger-unregister",
    });
    expect(reRegistered).toMatchObject({
      ok: true,
      payload: {
        registered: 1,
        subscriptions: [{ id: subscription.id, state: "disabled" }],
      },
    });
    const afterReRegister = await api.call("flowdown.triggers.list");
    expect(
      afterReRegister.payload.subscriptions.find(
        (entry: any) => entry.flowName === "trigger-unregister",
      ),
    ).toMatchObject({ id: subscription.id, state: "disabled" });

    const activeReregister = await api.call("flowdown.triggers.reregisterFlow", {
      workspaceId: "ws_test",
      flowName: "trigger-unregister",
      state: "active",
    });
    expect(activeReregister).toMatchObject({
      ok: false,
      payload: { message: expect.stringContaining("activation readiness") },
    });
  });

  it("refuses a stale active subscription removed by a later accepted build", async () => {
    const flowPath = writeFlow("trigger-replaced", baseFlow("When a support message arrives."));
    const artifactPath = nodePath.join(tmpDir, "artifact-replaced.mjs");
    nodeFs.writeFileSync(artifactPath, "console.log('trigger artifact ran');\n");
    const sourceText = nodeFs.readFileSync(flowPath, "utf8");
    const artifact = {
      command: process.execPath,
      args: [artifactPath],
      cwd: tmpDir,
    };

    const firstAccepted = commitAcceptedFlowBuild({
      build: {
        workspaceId: "ws_test",
        flowName: "trigger-replaced",
        flowPath,
        sourceText,
        artifact,
        acceptedAt: "2026-01-01T00:00:00.000Z",
        compileReport: {
          triggerSubscriptions: [
            {
              kind: "event",
              eventType: "channel.message",
              channel: "email",
              filter: { accountId: "support", messageType: "text" },
            },
          ],
        },
      },
      triggers: {
        workspaceId: "ws_test",
        flowName: "trigger-replaced",
        flowPath,
        state: "active",
      },
    });
    const staleSubscription = setFlowTriggerState({
      subscription: firstAccepted.triggers[0],
      state: "active",
    });
    expect(staleSubscription).toMatchObject({ state: "active" });

    const secondAccepted = commitAcceptedFlowBuild({
      build: {
        workspaceId: "ws_test",
        flowName: "trigger-replaced",
        flowPath,
        sourceText,
        artifact,
        acceptedAt: "2026-01-01T00:00:01.000Z",
        compileReport: {
          triggerSubscriptions: [
            {
              kind: "event",
              eventType: "channel.message",
              channel: "telegram",
              filter: { accountId: "support", messageType: "text" },
            },
          ],
        },
      },
      triggers: {
        workspaceId: "ws_test",
        flowName: "trigger-replaced",
        flowPath,
        state: "active",
      },
    });
    expect(secondAccepted.triggers).toHaveLength(1);
    expect(secondAccepted.triggers[0].id).not.toBe(staleSubscription.id);
    expect(
      getDb().prepare("SELECT id FROM flow_trigger_state WHERE id = ?").get(staleSubscription.id),
    ).toBeUndefined();

    const api = makeApi();
    const staleDispatch = await fireCompiledTrigger(staleSubscription, {
      reason: "message_received",
      payload: { message: { text: "captured before trigger replacement" } },
    });

    expect(staleDispatch).toMatchObject({ ok: false, code: "inactive" });
    expect(listRuns({ workspaceId: "ws_test", flowName: "trigger-replaced" })).toHaveLength(0);
  });

  it("treats an accepted empty trigger contract as authoritative removal", async () => {
    const flowPath = writeFlow("trigger-removed-all", baseFlow("When a support message arrives."));
    const artifactPath = nodePath.join(tmpDir, "artifact-removed-all.mjs");
    nodeFs.writeFileSync(artifactPath, "console.log('must not run');\n");
    const sourceText = nodeFs.readFileSync(flowPath, "utf8");
    const artifact = { command: process.execPath, args: [artifactPath], cwd: tmpDir };

    const first = commitAcceptedFlowBuild({
      build: {
        workspaceId: "ws_test",
        flowName: "trigger-removed-all",
        flowPath,
        sourceText,
        artifact,
        compileReport: {
          triggerSubscriptions: [
            {
              kind: "event",
              eventType: "channel.message",
              channel: "email",
              filter: { accountId: "support" },
            },
          ],
        },
      },
      triggers: {
        workspaceId: "ws_test",
        flowName: "trigger-removed-all",
        flowPath,
        state: "active",
      },
    });
    const staleSubscription = first.triggers[0]!;

    const second = commitAcceptedFlowBuild({
      build: {
        workspaceId: "ws_test",
        flowName: "trigger-removed-all",
        flowPath,
        sourceText,
        artifact,
        compileReport: { triggerSubscriptions: [] },
      },
      triggers: {
        workspaceId: "ws_test",
        flowName: "trigger-removed-all",
        flowPath,
      },
    });
    expect(second.triggers).toEqual([]);

    const api = makeApi();
    const listed = await api.call("flowdown.triggers.list", { workspaceId: "ws_test" });
    expect(
      listed.payload.subscriptions.filter(
        (entry: { flowName: string }) => entry.flowName === "trigger-removed-all",
      ),
    ).toEqual([]);

    const staleDispatch = await fireCompiledTrigger(staleSubscription, {
      reason: "message_received",
      payload: { message: { text: "must remain removed" } },
    });
    expect(staleDispatch).toMatchObject({ ok: false, code: "inactive" });
    expect(listRuns({ workspaceId: "ws_test", flowName: "trigger-removed-all" })).toHaveLength(0);
  });

  it("refuses trigger execution when the source changed after the accepted build", async () => {
    const flowPath = writeFlow("trigger-stale", baseFlow("Every weekday morning."));
    const artifactPath = nodePath.join(tmpDir, "artifact.mjs");
    nodeFs.writeFileSync(artifactPath, "console.log('should not run');\n");
    const build = createFlowBuild({
      workspaceId: "ws_test",
      flowName: "trigger-stale",
      flowPath,
      sourceText: nodeFs.readFileSync(flowPath, "utf8"),
      artifact: {
        command: process.execPath,
        args: [artifactPath],
        cwd: tmpDir,
      },
    });
    nodeFs.appendFileSync(flowPath, "\n<!-- changed after build -->\n");

    const api = makeApi();
    const listed = await api.call("flowdown.triggers.list");
    // The subject is the stale-source guard; the row lists disabled by default
    // once its build no longer matches, so arm it explicitly first.
    setFlowTriggerState({ subscription: listed.payload.subscriptions[0], state: "active" });
    const fired = await api.call("flowdown.triggers.testFire", {
      id: listed.payload.subscriptions[0].id,
    });

    expect(fired).toMatchObject({
      ok: true,
      payload: {
        outcome: {
          ok: false,
          buildId: build.id,
          error: expect.stringContaining("source has changed"),
        },
      },
    });
    expect(fired.payload.outcome.runId).toBeUndefined();
    expect(listRuns({ workspaceId: "ws_test", flowName: "trigger-stale" })).toHaveLength(0);
  });

  it("normalises Player One message_received event and context into Flowdown message shape", () => {
    const message = normaliseMessageReceivedEvent(
      {
        from: "telegram:sender-1",
        content: "hello",
        timestamp: 1710000000,
        metadata: {
          originatingChannel: "telegram",
          chatId: "123456",
          messageId: "m1",
          senderId: "sender-1",
          accountId: "support",
        },
      },
      {
        channelId: "telegram",
        accountId: "support",
        conversationId: "123456",
      },
    );

    expect(message).toMatchObject({
      channel: "telegram",
      accountId: "support",
      chatId: "123456",
      conversationId: "123456",
      senderId: "sender-1",
      messageId: "m1",
      messageType: "text",
      text: "hello",
      timestamp: 1710000000,
    });
  });

  it("enforces a conversationId filter at the same boundary activation certifies", () => {
    const subscription = {
      type: "event",
      declaration: {
        eventType: "channel.message",
        filter: {
          source: "channel",
          channel: "email",
          accountId: "support",
          conversationId: "thread-allowed",
          from: ["sender@example.com"],
        },
      },
    } as any;
    const baseMessage = {
      channel: "email",
      accountId: "support",
      senderId: "sender@example.com",
      messageType: "text",
      text: "hello",
    };

    expect(
      channelEventMatches(subscription, {
        ...baseMessage,
        conversationId: "thread-other",
      }),
    ).toBe(false);
    expect(
      channelEventMatches(subscription, {
        ...baseMessage,
        conversationId: "thread-allowed",
      }),
    ).toBe(true);
  });
});

function issueActivationReadiness(params: {
  sourceHash: string;
  buildId: string;
  flowPath: string;
  workspaceId: string;
  ingressContractDigest: string;
}): string {
  const generatedAt = new Date().toISOString();
  const reportId = deriveIssuedFlowReadinessReportId({
    reportDigest: "a".repeat(64),
    sourceHash: params.sourceHash,
    ingressContractDigest: params.ingressContractDigest,
    flowPath: params.flowPath,
    workspaceId: params.workspaceId,
    generatedAt,
    buildId: params.buildId,
  });
  saveIssuedFlowReadinessReport({
    version: 1,
    reportId,
    phase: "activation",
    readyForBuild: true,
    readyForActivation: true,
    buildId: params.buildId,
    sourceHash: params.sourceHash,
    ingressContractDigest: params.ingressContractDigest,
    flowPath: params.flowPath,
    workspaceId: params.workspaceId,
    generatedAt,
  });
  return reportId;
}

function baseFlow(trigger: string): string {
  return [
    "# Flow: trigger-stale",
    "",
    "> Test flow.",
    "",
    "## Trigger",
    trigger,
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
    "Review the inbox.",
    "",
    "## On Flow Error",
    "Warn the operator and stop.",
    "",
  ].join("\n");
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
  getDb()
    .prepare(
      `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, isManual, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, 0, 1, ?, ?)`,
    )
    .run(id, "ws-test", "Test Workspace", "Flow trigger test workspace", localPath, now, now);
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timed out waiting for condition");
}

// A compiled manifest declared its only trigger as
// `{"type":"schedule","cron":"0 10 * * 1,3,5","timezone":"UTC"}`. The registry
// keyed on `kind` alone, typed the row `event`, staged it disabled, and the
// activation gate then demanded a readiness report that no schedule can be
// issued -- an un-activatable trigger by construction, and the scheduler would
// not have read `cron` even if it had been active.
describe("schedule-only compiled triggers", () => {
  const customerRow = { type: "schedule", cron: "0 10 * * 1,3,5", timezone: "UTC" };

  function scheduleFlow(
    name: string,
    prose = "Every Monday, Wednesday and Friday at 10:00 UTC.",
  ): string {
    return writeFlow(name, baseFlow(prose).replace("# Flow: trigger-stale", `# Flow: ${name}`));
  }

  function acceptCompiledBuild(name: string, flowPath: string, row: Record<string, unknown>) {
    const artifactPath = nodePath.join(tmpDir, `artifact-${name}.mjs`);
    nodeFs.writeFileSync(artifactPath, `console.log('${name} ran');\n`);
    return createFlowBuild({
      workspaceId: "ws_test",
      flowName: name,
      flowPath,
      sourceText: nodeFs.readFileSync(flowPath, "utf8"),
      artifact: { command: process.execPath, args: [artifactPath], cwd: tmpDir },
      compileReport: { triggerSubscriptions: [row] },
    });
  }

  async function listed(api: ReturnType<typeof makeApi>, flowName: string): Promise<any> {
    const response = await api.call("flowdown.triggers.list");
    expect(response.ok).toBe(true);
    return response.payload.subscriptions.find((entry: any) => entry.flowName === flowName);
  }

  it("registers the customer's `type: schedule` row as an active cron trigger that activates without a readiness report", async () => {
    const flowPath = scheduleFlow("schedule-only");
    expect(
      resolveAcceptedBuildTriggerState(undefined, { triggerSubscriptions: [customerRow] }),
    ).toBe("active");
    acceptCompiledBuild("schedule-only", flowPath, customerRow);

    const api = makeApi();
    const sub = await listed(api, "schedule-only");
    expect(sub).toMatchObject({
      type: "cron",
      state: "active",
      declaration: {
        type: "cron",
        source: "compiled-build",
        schedule: "0 10 * * 1,3,5",
        timezone: "UTC",
      },
    });
    expect(flowTriggerRequiresStagedActivation(sub)).toBe(false);

    // The two activation paths the customer had: the RPC the UI calls and the
    // agent tool. Neither may ask a schedule for a readiness report.
    expect(
      await api.call("flowdown.triggers.setState", { id: sub.id, state: "disabled" }),
    ).toMatchObject({ ok: true });
    expect(
      await api.call("flowdown.triggers.setState", { id: sub.id, state: "active" }),
    ).toMatchObject({ ok: true, payload: { subscription: { state: "active" } } });
    expect(
      await api.call("flowdown.triggers.setState", { id: sub.id, state: "disabled" }),
    ).toMatchObject({ ok: true });
    getDb()
      .prepare("UPDATE workspaces SET kind = 'agent', agentId = 'main' WHERE id = ?")
      .run("ws_test");
    const stateTool = createFlowTriggersSetStateTool(workspaceDir, { agentId: "main" });
    const activated = await stateTool.execute("tool-activate", { id: sub.id, state: "active" });
    expect(JSON.parse(activated.content[0]?.text ?? "{}")).toMatchObject({
      ok: true,
      subscription: { state: "active" },
    });
    expect(
      getDb().prepare("SELECT state FROM flow_trigger_state WHERE id = ?").get(sub.id),
    ).toEqual({ state: "active" });
  });

  // A build accepted BEFORE this fix carries one of these rows as-is; the
  // registry reads it on load, so the trigger heals on the next roll with no
  // recompile (createFlowBuild bypasses acceptance, exactly like a stored row).
  const legacyShapes: Array<[string, Record<string, unknown>]> = [
    // The row in the shape flow_builds.compileReport stored it.
    ["type-schedule", { type: "schedule", cron: "0 10 * * 1,3,5", timezone: "UTC" }],
    [
      "batch-report provider event",
      {
        providerName: "cron-default",
        eventType: "schedule.fired",
        filter: { cron: "0 7 * * *", timezone: "UTC" },
      },
    ],
    ["canonical kind cron", { kind: "cron", schedule: "0 7 * * *", timezone: "UTC" }],
  ];
  for (const [label, row] of legacyShapes) {
    it(`pre-fix flow heals on load: ${label}`, async () => {
      expect(isFlowScheduleDeclaration(row)).toBe(true);
      expect(flowTriggerRequiresStagedActivation(row)).toBe(false);
      expect(resolveAcceptedBuildTriggerState(undefined, { triggerSubscriptions: [row] })).toBe(
        "active",
      );
      acceptCompiledBuild("schedule-legacy", scheduleFlow("schedule-legacy"), row);

      const api = makeApi();
      const sub = await listed(api, "schedule-legacy");
      expect(sub).toMatchObject({
        type: "cron",
        state: "active",
        declaration: {
          type: "cron",
          schedule: String(row.schedule ?? row.cron ?? (row.filter as any)?.cron),
          timezone: "UTC",
        },
      });
      expect(sub.lastError).toBeUndefined();
      expect(
        await api.call("flowdown.triggers.setState", { id: sub.id, state: "active" }),
      ).toMatchObject({ ok: true, payload: { subscription: { state: "active" } } });
    });
  }

  // Shapes seen on mai's own pre-fix builds (2026-05-25): a row with both
  // `type: "event"` and `eventType: "schedule.fired"` under a cron provider, and
  // a bare `type: "cron"` row. Each is the same clock.
  const wildShapes: Array<[string, Record<string, unknown>]> = [
    [
      "type event + schedule.fired provider (mai subscription-nudge)",
      {
        type: "event",
        eventType: "schedule.fired",
        providerName: "cron-default",
        schedule: "0 8 * * *",
        timezone: "Europe/Malta",
        filter: { cron: "0 8 * * *", timezone: "Europe/Malta" },
      },
    ],
    [
      "bare type cron (mai subscription-nudge, earlier build)",
      { type: "cron", schedule: "0 8 * * *", timezone: "Europe/Malta" },
    ],
  ];
  for (const [label, row] of wildShapes) {
    it(`pre-fix flow heals on load: ${label}`, async () => {
      expect(isFlowScheduleDeclaration(row)).toBe(true);
      expect(resolveAcceptedBuildTriggerState(undefined, { triggerSubscriptions: [row] })).toBe(
        "active",
      );
      acceptCompiledBuild(
        "schedule-wild",
        scheduleFlow("schedule-wild", "Every morning at eight, Malta time."),
        row,
      );
      const sub = await listed(makeApi(), "schedule-wild");
      expect(sub).toMatchObject({
        type: "cron",
        state: "active",
        declaration: { type: "cron", schedule: "0 8 * * *", timezone: "Europe/Malta" },
      });
      expect(sub.lastError).toBeUndefined();
    });
  }

  it("pre-fix flow heals on load and keeps its state: a row left disabled stays disabled, then enables", async () => {
    // The customer's row was registered disabled before the fix under the id
    // its then-declaration produced. Healing must change what the trigger IS,
    // never whether it is on -- a roll does not enable triggers by itself.
    const flowPath = scheduleFlow("schedule-kept-off");
    const legacyId = legacyCompiledSubscriptionId({
      workspaceId: "ws_test",
      flowName: "schedule-kept-off",
      flowPath,
      index: 0,
      contract: customerRow,
    });
    getDb()
      .prepare(
        `INSERT INTO flow_trigger_state (id, workspaceId, flowName, flowPath, state, fireCount, lastFiredAt, lastRunId, lastError, registeredAt, updatedAt)
       VALUES (?, 'ws_test', 'schedule-kept-off', ?, 'disabled', 0, NULL, NULL, NULL, ?, ?)`,
      )
      .run(legacyId, flowPath, Date.now() - 60_000, Date.now() - 60_000);
    acceptCompiledBuild("schedule-kept-off", flowPath, customerRow);

    const api = makeApi();
    const sub = await listed(api, "schedule-kept-off");
    expect(sub.id).not.toBe(legacyId);
    expect(sub).toMatchObject({
      type: "cron",
      state: "disabled",
      declaration: { schedule: "0 10 * * 1,3,5" },
    });
    expect(
      getDb()
        .prepare("SELECT id, state FROM flow_trigger_state WHERE flowName = 'schedule-kept-off'")
        .all(),
    ).toEqual([{ id: sub.id, state: "disabled" }]);
    expect(
      await api.call("flowdown.triggers.setState", { id: sub.id, state: "active" }),
    ).toMatchObject({ ok: true, payload: { subscription: { state: "active" } } });
  });

  it("pre-fix flow heals on load and keeps its state: a row that was active stays active", async () => {
    const row = {
      providerName: "cron-default",
      eventType: "schedule.fired",
      filter: { cron: "0 7 * * *" },
    };
    const flowPath = scheduleFlow("schedule-kept-on");
    const legacyId = legacyCompiledSubscriptionId({
      workspaceId: "ws_test",
      flowName: "schedule-kept-on",
      flowPath,
      index: 0,
      contract: row,
    });
    getDb()
      .prepare(
        `INSERT INTO flow_trigger_state (id, workspaceId, flowName, flowPath, state, fireCount, lastFiredAt, lastRunId, lastError, registeredAt, updatedAt)
       VALUES (?, 'ws_test', 'schedule-kept-on', ?, 'active', 3, NULL, NULL, NULL, ?, ?)`,
      )
      .run(legacyId, flowPath, Date.now() - 60_000, Date.now() - 60_000);
    acceptCompiledBuild("schedule-kept-on", flowPath, row);
    const sub = await listed(makeApi(), "schedule-kept-on");
    expect(sub).toMatchObject({
      type: "cron",
      state: "active",
      fireCount: 3,
      declaration: { schedule: "0 7 * * *" },
    });
  });

  it("adoption is one-way and idempotent: a second load moves nothing", async () => {
    const flowPath = scheduleFlow("schedule-second-load");
    const legacyId = legacyCompiledSubscriptionId({
      workspaceId: "ws_test",
      flowName: "schedule-second-load",
      flowPath,
      index: 0,
      contract: customerRow,
    });
    getDb()
      .prepare(
        `INSERT INTO flow_trigger_state (id, workspaceId, flowName, flowPath, state, fireCount, lastFiredAt, lastRunId, lastError, registeredAt, updatedAt)
       VALUES (?, 'ws_test', 'schedule-second-load', ?, 'disabled', 2, NULL, NULL, NULL, 1000, 1000)`,
      )
      .run(legacyId, flowPath);
    acceptCompiledBuild("schedule-second-load", flowPath, customerRow);
    const api = makeApi();
    const first = await listed(api, "schedule-second-load");
    const rowsAfterFirst = getDb()
      .prepare(
        "SELECT * FROM flow_trigger_state WHERE flowName = 'schedule-second-load' ORDER BY id",
      )
      .all();
    const second = await listed(api, "schedule-second-load");
    const rowsAfterSecond = getDb()
      .prepare(
        "SELECT * FROM flow_trigger_state WHERE flowName = 'schedule-second-load' ORDER BY id",
      )
      .all();
    expect(second.id).toBe(first.id);
    expect(rowsAfterSecond).toEqual(rowsAfterFirst);
    expect(rowsAfterFirst).toMatchObject([
      { id: first.id, state: "disabled", fireCount: 2, updatedAt: 1000 },
    ]);
  });

  it("when both ids carry state the row under the new id wins and the legacy row is left alone", async () => {
    const flowPath = scheduleFlow("schedule-both-ids");
    const legacyId = legacyCompiledSubscriptionId({
      workspaceId: "ws_test",
      flowName: "schedule-both-ids",
      flowPath,
      index: 0,
      contract: customerRow,
    });
    const insert = getDb().prepare(
      `INSERT INTO flow_trigger_state (id, workspaceId, flowName, flowPath, state, fireCount, lastFiredAt, lastRunId, lastError, registeredAt, updatedAt)
       VALUES (?, 'ws_test', 'schedule-both-ids', ?, ?, 0, NULL, NULL, NULL, 1000, 1000)`,
    );
    insert.run(legacyId, flowPath, "disabled");
    acceptCompiledBuild("schedule-both-ids", flowPath, customerRow);
    const api = makeApi();
    // Someone enabled the healed trigger on this box before this load ran.
    const healed = await listed(api, "schedule-both-ids");
    expect(healed.state).toBe("disabled");
    expect(
      await api.call("flowdown.triggers.setState", { id: healed.id, state: "active" }),
    ).toMatchObject({ ok: true });
    // Re-create the legacy row beside it (as a box where adoption never ran would hold it).
    insert.run(legacyId, flowPath, "disabled");
    const again = await listed(api, "schedule-both-ids");
    expect(again).toMatchObject({ id: healed.id, state: "active" });
    expect(
      getDb()
        .prepare(
          "SELECT id, state FROM flow_trigger_state WHERE flowName = 'schedule-both-ids' ORDER BY state",
        )
        .all(),
    ).toEqual([
      { id: healed.id, state: "active" },
      { id: legacyId, state: "disabled" },
    ]);
  });

  it("the legacy id is the id the world stored: a stored row on 5d1c0e7a and subscription-nudge on mai", () => {
    // Known answers for stored legacy rows (one trigger listed disabled)
    // and from mai's live trigger list; inputs are the stored build rows.
    expect(
      legacyCompiledSubscriptionId({
        workspaceId: "5d1c0e7a-2f4b-4c86-9a3d-0b7e6c5f4a21",
        flowName: "example-research-schedule",
        flowPath:
          "/home/node/.1p/workspaces/example-workspace-registered/flows/example-research-schedule/FLOW.md",
        index: 0,
        contract: { type: "schedule", cron: "0 10 * * 1,3,5", timezone: "UTC" },
      }),
    ).toBe("flow_trigger_a9a4ec52ed4520ffdcdf85a9887b80da");
    expect(
      legacyCompiledSubscriptionId({
        workspaceId: "e8151e04-a27f-4abb-aa7f-a253b0e27170",
        flowName: "subscription-nudge",
        flowPath: "/home/operator/.1p/workspaces/main/flows/subscription-nudge/FLOW.md",
        index: 0,
        contract: {
          type: "event",
          eventType: "schedule.fired",
          providerName: "cron-default",
          schedule: "0 8 * * *",
          timezone: "Europe/Malta",
          filter: { cron: "0 8 * * *", timezone: "Europe/Malta" },
          description: "Nudge subscribers every morning at 08:00 Europe/Malta",
        },
      }),
    ).toBe("flow_trigger_710b68013345744e8181634c299089c0");
  });

  it("a canonical row keeps the id it always had", async () => {
    const row = { kind: "cron", schedule: "0 9 * * 1-5", timezone: "Europe/London" };
    const flowPath = scheduleFlow("schedule-canonical-id");
    acceptCompiledBuild("schedule-canonical-id", flowPath, row);
    const sub = await listed(makeApi(), "schedule-canonical-id");
    expect(sub.id).toBe(
      legacyCompiledSubscriptionId({
        workspaceId: "ws_test",
        flowName: "schedule-canonical-id",
        flowPath,
        index: 0,
        contract: row,
      }),
    );
  });

  it("pre-fix flow with a row nothing recognises stays disabled, as before, and names the shape", async () => {
    const stray = { type: "timer", every: "5m" };
    expect(isFlowScheduleDeclaration(stray)).toBe(false);
    expect(flowTriggerRequiresStagedActivation(stray)).toBe(true);
    acceptCompiledBuild(
      "schedule-stray",
      scheduleFlow("schedule-stray", "Every five minutes."),
      stray,
    );

    const api = makeApi();
    const sub = await listed(api, "schedule-stray");
    expect(sub).toMatchObject({
      type: "event",
      state: "disabled",
      lastError: UNRECOGNISED_TRIGGER_ROW_ERROR,
    });
    expect(
      await api.call("flowdown.triggers.setState", { id: sub.id, state: "active" }),
    ).toMatchObject({
      ok: false,
      payload: { message: expect.stringContaining("activation_readiness_required") },
    });
  });

  it("still stages a channel row disabled and still refuses to activate it without a readiness report", async () => {
    const channelRow = {
      kind: "event",
      eventType: "channel.message",
      channel: "email",
      filter: {
        source: "channel",
        channel: "email",
        accountId: "support",
        from: ["sender@example.com"],
        messageType: "text",
      },
    };
    expect(isFlowScheduleDeclaration(channelRow)).toBe(false);
    expect(flowTriggerRequiresStagedActivation(channelRow)).toBe(true);
    expect(
      resolveAcceptedBuildTriggerState(undefined, { triggerSubscriptions: [channelRow] }),
    ).toBe("disabled");
    acceptCompiledBuild(
      "channel-still-gated",
      scheduleFlow("channel-still-gated", "When a support email arrives."),
      channelRow,
    );

    const api = makeApi();
    const sub = await listed(api, "channel-still-gated");
    expect(sub).toMatchObject({ type: "event", state: "disabled" });
    expect(
      await api.call("flowdown.triggers.setState", { id: sub.id, state: "active" }),
    ).toMatchObject({
      ok: false,
      payload: { message: expect.stringContaining("activation_readiness_required") },
    });
  });

  it("registers a schedule row with no expression disabled and names the repair", async () => {
    const bare = { kind: "cron" };
    expect(isFlowScheduleDeclaration(bare)).toBe(true);
    // Not readiness-gated: a report is not the repair, an expression is.
    expect(flowTriggerRequiresStagedActivation(bare)).toBe(false);
    acceptCompiledBuild(
      "schedule-without-expression",
      scheduleFlow("schedule-without-expression"),
      bare,
    );

    const api = makeApi();
    const sub = await listed(api, "schedule-without-expression");
    expect(sub).toMatchObject({ type: "cron", state: "disabled" });
    expect(sub.declaration.schedule).toBeUndefined();
    const registered = await api.call("flowdown.triggers.reregisterFlow", {
      workspaceId: "ws_test",
      flowName: "schedule-without-expression",
    });
    expect(registered).toMatchObject({
      ok: true,
      payload: {
        subscriptions: [
          { id: sub.id, state: "disabled", lastError: UNSCHEDULED_CRON_TRIGGER_ERROR },
        ],
      },
    });
  });

  it("fires the customer's schedule shape through the cron scheduler once a slot is due", async () => {
    const flowPath = scheduleFlow("schedule-fires", "Every minute.");
    acceptCompiledBuild("schedule-fires", flowPath, {
      type: "schedule",
      cron: "* * * * *",
      timezone: "UTC",
    });
    // A subscription's registration time is its source's mtime; put it before
    // the previous minute boundary so exactly one slot is already due.
    const past = new Date(Date.now() - 3 * 60_000);
    nodeFs.utimesSync(flowPath, past, past);

    const api = makeApi();
    // The scheduler takes the plugin API (logger + runtime), not the test wrapper.
    const pluginApi = {
      logger: { info() {}, warn() {} },
      runtime: {
        subagent: {
          run: async () => ({ runId: "agent_run_1" }),
          waitForRun: async () => ({ status: "ok" }),
          getSessionMessages: async () => ({ messages: [] }),
        },
      },
    };
    await runFlowCronTick(pluginApi as any);
    await waitFor(
      () => listRuns({ workspaceId: "ws_test", flowName: "schedule-fires" }).length === 1,
    );
    const run = listRuns({ workspaceId: "ws_test", flowName: "schedule-fires" })[0];
    await waitFor(() => getRun(run.id)?.status === "completed");
    const sub = await listed(api, "schedule-fires");
    expect(sub).toMatchObject({ type: "cron", state: "active", fireCount: 1, lastRunId: run.id });
  });
});

// The accept-time half: a row the registry could not run is refused at
// flow_build, naming the shape that runs. It runs only while a build is being
// accepted -- the "pre-fix flow" cases above register their rows without it.
describe("accept-time trigger row gate", () => {
  it("accepts every schedule shape that canonicalises, and every ingress row", () => {
    expect(() =>
      assertCompiledTriggerRowsAcceptable([
        { type: "schedule", cron: "0 10 * * 1,3,5", timezone: "UTC" },
        {
          providerName: "cron-default",
          eventType: "schedule.fired",
          filter: { cron: "0 7 * * *" },
        },
        { kind: "cron", schedule: "0 9 * * 1-5", timezone: "Europe/London" },
        {
          kind: "event",
          eventType: "channel.message",
          channel: "email",
          filter: { accountId: "support" },
        },
        {
          type: "event",
          eventType: "webhook.fired",
          name: "form-events",
          filter: { name: "form-events" },
        },
        { kind: "webhook", name: "hooks" },
        { kind: "poller" },
        { kind: "manual" },
      ]),
    ).not.toThrow();
    expect(() => assertCompiledTriggerRowsAcceptable(undefined)).not.toThrow();
    expect(() => assertCompiledTriggerRowsAcceptable([])).not.toThrow();
  });

  it("accepts both handling values, and a row that omits the field entirely", () => {
    expect(() =>
      assertCompiledTriggerRowsAcceptable([
        { kind: "event", eventType: "channel.message", channel: "email", filter: { accountId: "support" } },
        {
          kind: "event",
          eventType: "channel.message",
          channel: "email",
          handling: "observe",
          filter: { accountId: "support" },
        },
        {
          kind: "event",
          eventType: "channel.message",
          channel: "email",
          handling: "handle",
          filter: { accountId: "support" },
        },
      ]),
    ).not.toThrow();
  });

  it("refuses an unknown handling value by name, at acceptance rather than at dispatch", () => {
    // At dispatch an unrecognised value reads as observe, so a typo cannot
    // silence a running agent. Acceptance is where the author can still fix
    // it, so that is where the row is refused.
    for (const handling of ["handles", "own", "claim", "", 1, true]) {
      expect(() =>
        assertCompiledTriggerRowsAcceptable([
          {
            kind: "event",
            eventType: "channel.message",
            channel: "email",
            handling,
            filter: { accountId: "support" },
          },
        ]),
      ).toThrow(/is not a value it takes/);
    }
  });

  it("refuses an unknown handling value nested under the row's own declaration key", () => {
    expect(() =>
      assertCompiledTriggerRowsAcceptable([
        { kind: "event", eventType: "channel.message", declaration: { handling: "owns-it" } },
      ]),
    ).toThrow(/handling "owns-it", which is not a value it takes/);
  });

  it("refuses a schedule row with no expression, naming the canonical row", () => {
    expect(() => assertCompiledTriggerRowsAcceptable([{ kind: "cron" }])).toThrow(
      /triggerSubscriptions\[0\] is a schedule with no cron expression\. A schedule row is \{ "kind": "cron", "schedule": "<minute hour day month weekday>", "timezone": "<IANA name>" \}/,
    );
  });

  it("refuses a schedule row whose expression is not cron, quoting it", () => {
    expect(() =>
      assertCompiledTriggerRowsAcceptable([
        { kind: "event" },
        { type: "schedule", cron: "every monday at ten", timezone: "UTC" },
      ]),
    ).toThrow(
      /triggerSubscriptions\[1\] schedule "every monday at ten" \(UTC\) is not a valid cron expression: .+ A schedule row is/,
    );
  });

  it("refuses a row that is neither a schedule nor ingress, naming what it saw", () => {
    expect(() => assertCompiledTriggerRowsAcceptable([{ type: "timer", every: "5m" }])).toThrow(
      /triggerSubscriptions\[0\] is not a recognised trigger row \(kind\/type: timer\)\. A schedule row is .+ External ingress carries an eventType/,
    );
    expect(() => assertCompiledTriggerRowsAcceptable(["cron"])).toThrow(
      /triggerSubscriptions\[0\] must be an object/,
    );
  });

  it("sits in flow_build acceptance: an admitted build with a stray row is refused before anything is written", async () => {
    const flowPath = writeFlow(
      "gate-wired",
      baseFlow("Every five minutes.").replace("# Flow: trigger-stale", "# Flow: gate-wired"),
    );
    const artifactPath = nodePath.join(tmpDir, "artifact-gate-wired.mjs");
    nodeFs.writeFileSync(artifactPath, "console.log('never runs');\n");
    const executionProject = createProject({ name: "Gate execution" });
    setEntityProjects("flow", flowProjectEntityId("ws_test", "gate-wired"), [executionProject.id]);
    makeApi();

    await expect(
      runFlowBuild(
        {
          workspaceId: "ws_test",
          flowName: "gate-wired",
          flowPath,
          executionProjectId: executionProject.id,
          sourceText: nodeFs.readFileSync(flowPath, "utf8"),
          artifact: { command: process.execPath, args: [artifactPath], cwd: tmpDir },
          smokeRuns: [{ name: "tick", input: {}, tape: [], expectedResult: { code: "ok" } }],
          triggerSubscriptions: [{ type: "timer", every: "5m" }],
        },
        createFlowdownCompilerBuildAdmission(),
      ),
    ).rejects.toThrow(
      /flow_build: triggerSubscriptions\[0\] is not a recognised trigger row \(kind\/type: timer\)\. A schedule row is \{ "kind": "cron"/,
    );
    expect(getDb().prepare("SELECT COUNT(*) AS count FROM flow_builds").get()).toEqual({
      count: 0,
    });
  });
});

// Operator ruling (2026-08-26): a schedule declared by a flow source with no
// accepted build registers disabled until compiled (the flip lives in the
// load-time default; the transition is the accept-time sweep that already
// replaces the plain row), and any attempt to activate or fire a trigger whose
// flow has no build answers no_build with "compile the flow" as the next step
// -- on the tool, on the RPC, on the fire, never silently.
describe("triggers before an accepted build (disabled until compiled)", () => {
  const pluginApi = {
    logger: { info() {}, warn() {} },
    runtime: {
      subagent: {
        run: async () => ({ runId: "agent_run_1" }),
        waitForRun: async () => ({ status: "ok" }),
        getSessionMessages: async () => ({ messages: [] }),
      },
    },
  };

  function sourceOnlyFlow(name: string, prose = "Every weekday at nine in the morning."): string {
    return writeFlow(name, baseFlow(prose).replace("# Flow: trigger-stale", `# Flow: ${name}`));
  }

  it("refuses activation on the tool path with no_build, and disabling still works", async () => {
    sourceOnlyFlow("uncompiled-tool");
    const api = makeApi();
    const sub = (await api.call("flowdown.triggers.list")).payload.subscriptions.find(
      (s: any) => s.flowName === "uncompiled-tool",
    );
    expect(sub).toMatchObject({
      type: "cron",
      state: "disabled",
      lastError: NO_BUILD_TRIGGER_ERROR,
    });
    getDb()
      .prepare("UPDATE workspaces SET kind = 'agent', agentId = 'main' WHERE id = ?")
      .run("ws_test");
    const stateTool = createFlowTriggersSetStateTool(workspaceDir, { agentId: "main" });
    const activated = JSON.parse(
      (await stateTool.execute("t1", { id: sub.id, state: "active" })).content[0]?.text ?? "{}",
    );
    // The code and the sentence are separate fields now: `error` is a code in
    // every refusal these tools return, and the prose has a field of its own.
    expect(activated).toMatchObject({
      ok: false,
      error: "no_build",
      message: expect.stringMatching(
        /^flow 'uncompiled-tool' has no accepted compiled build.*flow_build/,
      ),
    });
    const disabled = JSON.parse(
      (await stateTool.execute("t2", { id: sub.id, state: "disabled" })).content[0]?.text ?? "{}",
    );
    expect(disabled).toMatchObject({ ok: true, subscription: { state: "disabled" } });
  });

  it("answers a fire attempt with no_build on the RPC and on the tool", async () => {
    sourceOnlyFlow("uncompiled-fire");
    const api = makeApi();
    const sub = (await api.call("flowdown.triggers.list")).payload.subscriptions.find(
      (s: any) => s.flowName === "uncompiled-fire",
    );
    const fired = await api.call("flowdown.triggers.testFire", { id: sub.id });
    expect(fired).toMatchObject({
      ok: true,
      payload: {
        outcome: {
          ok: false,
          code: "no_build",
          error: expect.stringContaining("Compile and accept the flow"),
        },
      },
    });
    getDb()
      .prepare("UPDATE workspaces SET kind = 'agent', agentId = 'main' WHERE id = ?")
      .run("ws_test");
    bindFlowTriggerFire(fireCompiledTrigger);
    const fireTool = createFlowTriggersTestFireTool(workspaceDir, { agentId: "main" });
    const viaTool = JSON.parse(
      (await fireTool.execute("f1", { id: sub.id })).content[0]?.text ?? "{}",
    );
    expect(viaTool).toMatchObject({
      ok: false,
      error: "no_build",
      message: expect.stringContaining("Compile and accept the flow"),
    });
    expect(listRuns({ workspaceId: "ws_test", flowName: "uncompiled-fire" })).toHaveLength(0);
  });

  it("the accepted build replaces the disabled source row with a cron row in the accept-time state, and that one activates", async () => {
    const flowPath = sourceOnlyFlow("compiled-later");
    const api = makeApi();
    const before = (await api.call("flowdown.triggers.list")).payload.subscriptions.filter(
      (s: any) => s.flowName === "compiled-later",
    );
    expect(before).toHaveLength(1);
    expect(before[0]).toMatchObject({ state: "disabled", lastError: NO_BUILD_TRIGGER_ERROR });

    const artifactPath = nodePath.join(tmpDir, "artifact-compiled-later.mjs");
    nodeFs.writeFileSync(artifactPath, "console.log('compiled later');\n");
    const row = { kind: "cron", schedule: "0 9 * * 1-5", timezone: "UTC" };
    const build = createFlowBuild({
      workspaceId: "ws_test",
      flowName: "compiled-later",
      flowPath,
      sourceText: nodeFs.readFileSync(flowPath, "utf8"),
      artifact: { command: process.execPath, args: [artifactPath], cwd: tmpDir },
      compileReport: { triggerSubscriptions: [row] },
    });
    // The transition is the accept-time registration: the plain row is swept,
    // the compiled row lands with the state acceptance resolved for it.
    const registered = registerFlowTriggerStatesForFlow({
      workspaceId: "ws_test",
      flowName: "compiled-later",
      flowPath,
      state: resolveAcceptedBuildTriggerState(undefined, build.compileReport),
      acceptedBuild: build,
    });
    expect(registered).toHaveLength(1);
    const after = (await api.call("flowdown.triggers.list")).payload.subscriptions.filter(
      (s: any) => s.flowName === "compiled-later",
    );
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({
      type: "cron",
      state: "active",
      declaration: { schedule: "0 9 * * 1-5", source: "compiled-build" },
    });
    expect(after[0].lastError).toBeUndefined();
    expect(after[0].id).not.toBe(before[0].id);
    expect(
      getDb().prepare("SELECT id FROM flow_trigger_state WHERE flowName = 'compiled-later'").all(),
    ).toEqual([{ id: after[0].id }]);
    // Inversion: with a build, activation is untouched.
    expect(
      await api.call("flowdown.triggers.setState", { id: after[0].id, state: "disabled" }),
    ).toMatchObject({ ok: true });
    expect(
      await api.call("flowdown.triggers.setState", { id: after[0].id, state: "active" }),
    ).toMatchObject({ ok: true, payload: { subscription: { state: "active" } } });
  });

  it("the scheduler skips a source sentence without throwing, and disables a compiled row whose expression is not cron, with the reason", async () => {
    // A legacy persisted active state on a source-only row: the tick reads no
    // expression and leaves it alone -- no Cron throw, no fire, no change.
    const prosePath = sourceOnlyFlow("prose-active");
    const api = makeApi();
    const prose = (await api.call("flowdown.triggers.list")).payload.subscriptions.find(
      (s: any) => s.flowName === "prose-active",
    );
    setFlowTriggerState({ subscription: prose, state: "active" });
    const past = new Date(Date.now() - 3 * 60_000);
    nodeFs.utimesSync(prosePath, past, past);

    const badPath = sourceOnlyFlow("bad-expression", "Every Monday at ten.");
    const artifactPath = nodePath.join(tmpDir, "artifact-bad-expression.mjs");
    nodeFs.writeFileSync(artifactPath, "console.log('never');\n");
    createFlowBuild({
      workspaceId: "ws_test",
      flowName: "bad-expression",
      flowPath: badPath,
      sourceText: nodeFs.readFileSync(badPath, "utf8"),
      artifact: { command: process.execPath, args: [artifactPath], cwd: tmpDir },
      compileReport: {
        triggerSubscriptions: [{ kind: "cron", schedule: "every monday at ten", timezone: "UTC" }],
      },
    });
    const bad = (await api.call("flowdown.triggers.list")).payload.subscriptions.find(
      (s: any) => s.flowName === "bad-expression",
    );
    expect(bad).toMatchObject({
      type: "cron",
      state: "active",
      declaration: { schedule: "every monday at ten" },
    });

    await runFlowCronTick(pluginApi as any);

    const afterProse = (await api.call("flowdown.triggers.list")).payload.subscriptions.find(
      (s: any) => s.flowName === "prose-active",
    );
    expect(afterProse).toMatchObject({ state: "active", fireCount: 0 });
    expect(listRuns({ workspaceId: "ws_test", flowName: "prose-active" })).toHaveLength(0);
    const afterBad = (await api.call("flowdown.triggers.list")).payload.subscriptions.find(
      (s: any) => s.flowName === "bad-expression",
    );
    expect(afterBad).toMatchObject({ state: "disabled", fireCount: 0 });
    expect(afterBad.lastError).toMatch(
      /^unscheduled: the schedule "every monday at ten" \(UTC\) is not a valid cron expression .*Recompile the flow/,
    );
    expect(listRuns({ workspaceId: "ws_test", flowName: "bad-expression" })).toHaveLength(0);
  });

  it("stamps testFire runs with the caller's origin so a non-owner key is restricted and cannot widen the agent set via agentId", async () => {
    const flowPath = writeFlow(
      "testfire-origin-check",
      [
        "# Flow: testfire-origin-check",
        "",
        "> Owner-made scheduled flow.",
        "",
        "## Trigger",
        "Every day at 09:00 UTC.",
        "",
        "## Steps",
        "### Run",
        "Run the scheduled check.",
        "",
      ].join("\n"),
    );
    const artifactPath = nodePath.join(tmpDir, "artifact-testfire-origin.mjs");
    nodeFs.writeFileSync(artifactPath, "console.log('ok');\n");
    const executionProject = createProject({ name: "TestFire Origin" });
    setEntityProjects("flow", flowProjectEntityId("ws_test", "testfire-origin-check"), [executionProject.id]);
    const build = createFlowBuild({
      workspaceId: "ws_test",
      flowName: "testfire-origin-check",
      flowPath,
      executionProjectId: executionProject.id,
      sourceText: nodeFs.readFileSync(flowPath, "utf8"),
      makerOrigin: "operator",
      artifact: {
        command: process.execPath,
        args: [artifactPath],
        cwd: tmpDir,
        runtimeAgents: ["declared-helper"],
      },
      compileReport: {
        triggerSubscriptions: [{ kind: "cron", schedule: "0 9 * * *", timezone: "UTC" }],
      },
    });

    const api = makeApi();
    const listed = await api.call("flowdown.triggers.list");
    const sub = listed.payload.subscriptions.find((s: any) => s.flowName === "testfire-origin-check");
    expect(sub).toBeTruthy();

    const nonOwnerKeyClient = {
      internal: { apiKeyCaller: { keyId: "ak_non_owner", scopes: ["mcp.chat"] } },
    };
    const ownerKeyClient = {
      internal: { apiKeyCaller: { keyId: "ak_owner", scopes: ["mcp.chat", "mcp.owner"] } },
    };
    const ownerUiClient = {
      connect: {
        role: "operator",
        scopes: ["operator.admin", "operator.write", "operator.read"],
        client: { id: "player-one-ui", displayName: "Player One UI" },
      },
    };

    // Non-owner key testFire with a caller-chosen agentId ("ops"): stamped "api" and restricted.
    const restrictedFire = await api.call(
      "flowdown.triggers.testFire",
      { id: sub.id, agentId: "ops" },
      nonOwnerKeyClient,
    );
    expect(restrictedFire.ok).toBe(true);
    const restrictedRunId = restrictedFire.payload.outcome.runId as string;
    await waitFor(() => getRun(restrictedRunId)?.status === "completed");
    const restrictedRun = getRun(restrictedRunId)!;
    expect(restrictedRun.buildId).toBe(build.id);
    expect(restrictedRun.agentId).not.toBe("ops");
    const restrictedRow = getDb().prepare("SELECT starterOrigin FROM flow_runs WHERE id = ?").get(restrictedRunId) as {
      starterOrigin?: string | null;
    };
    expect(restrictedRow.starterOrigin).toBe("api");
    const restrictedGrant = createFlowRuntimeGrant(restrictedRun, { runtimeAgents: ["declared-helper"] });
    expect(restrictedGrant.enforceAskAgentGrant).toBe(true);
    expect(
      validateFlowRuntimeGrant({
        grantId: restrictedGrant.id,
        method: "flow.runtime.askAgent",
        payload: { runId: restrictedRunId, agent: "ops", prompt: "hi" },
      }),
    ).toMatchObject({ ok: false, status: 403 });
    expect(
      validateFlowRuntimeGrant({
        grantId: restrictedGrant.id,
        method: "flow.runtime.callAgent",
        payload: { runId: restrictedRunId, agentId: "ops", prompt: "hi" },
      }),
    ).toMatchObject({ ok: false, status: 403 });
    expect(
      validateFlowRuntimeGrant({
        grantId: restrictedGrant.id,
        method: "flow.runtime.callAgent",
        payload: { runId: restrictedRunId, agentId: "main", prompt: "hi" },
      }),
    ).toMatchObject({ ok: false, status: 403 });
    expect(
      validateFlowRuntimeGrant({
        grantId: restrictedGrant.id,
        method: "flow.runtime.callAgent",
        payload: { runId: restrictedRunId, agentId: "declared-helper", prompt: "hi" },
      }).ok,
    ).toBe(true);

    // Owner UI and owner-flag API key testFire stay unrestricted and honour agentId.
    for (const [label, client] of [
      ["owner UI", ownerUiClient],
      ["owner key", ownerKeyClient],
    ] as const) {
      const ownerFire = await api.call("flowdown.triggers.testFire", { id: sub.id, agentId: "ops" }, client);
      expect(ownerFire.ok, label).toBe(true);
      const ownerRunId = ownerFire.payload.outcome.runId as string;
      await waitFor(() => getRun(ownerRunId)?.status === "completed");
      const ownerRun = getRun(ownerRunId)!;
      expect(ownerRun.agentId, label).toBe("ops");
      const ownerRow = getDb().prepare("SELECT starterOrigin FROM flow_runs WHERE id = ?").get(ownerRunId) as {
        starterOrigin?: string | null;
      };
      expect(ownerRow.starterOrigin, label).toBeNull();
      const ownerGrant = createFlowRuntimeGrant(ownerRun, { runtimeAgents: ["declared-helper"] });
      expect(ownerGrant.enforceAskAgentGrant, label).toBe(false);
      expect(
        validateFlowRuntimeGrant({
          grantId: ownerGrant.id,
          method: "flow.runtime.askAgent",
          payload: { runId: ownerRunId, agent: "main", prompt: "hi" },
        }).ok,
        label,
      ).toBe(true);
      expect(
        validateFlowRuntimeGrant({
          grantId: ownerGrant.id,
          method: "flow.runtime.callAgent",
          payload: { runId: ownerRunId, agentId: "ops", prompt: "hi" },
        }).ok,
        label,
      ).toBe(true);
    }
  });
});
