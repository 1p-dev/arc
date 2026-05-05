import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { setDbPathForTests, closeDb, getDb } from "../../plugin/src/db.js";
import { createFlowBuild } from "../../plugin/src/flowBuildRegistry.js";
import { getRun, listEvents, listRuns } from "../../plugin/src/flowRegistry.js";
import { registerFlowRuntimeGateway } from "../../plugin/src/flowRuntimeGateway.js";
import {
  normaliseMessageReceivedEvent,
  registerFlowTriggerGateway,
} from "../../plugin/src/flowTriggerRuntime.js";

let tmpDir: string;
let workspaceDir: string;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-trigger-runtime-"));
  workspaceDir = nodePath.join(tmpDir, "workspace");
  nodeFs.mkdirSync(workspaceDir, { recursive: true });
  setDbPathForTests(nodePath.join(tmpDir, "test.db"));
  insertWorkspace("ws_test", workspaceDir);
});

afterEach(() => {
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
  const hooks = new Map<string, Array<(event: unknown, context?: unknown) => Promise<void> | void>>();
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
    async call(method: string, params: Record<string, unknown> = {}) {
      const handler = handlers.get(method);
      if (!handler) throw new Error(`missing handler: ${method}`);
      let response: { ok: boolean; payload?: any } | null = null;
      await handler({
        params,
        respond(ok: boolean, payload?: unknown) {
          response = { ok, payload };
        },
      });
      if (!response) throw new Error("handler did not respond");
      return response;
    },
    async emit(name: string, event: unknown, context?: unknown) {
      for (const hook of hooks.get(name) ?? []) {
        await hook(event, context);
      }
    },
  };
}

describe("flow trigger runtime", () => {
  it("derives trigger subscriptions from readable Trigger prose", async () => {
    writeFlow("trigger-readable", [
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
    ].join("\n"));

    const api = makeApi();
    const listed = await api.call("flowdown.triggers.list");

    expect(listed.ok).toBe(true);
    expect(listed.payload.subscriptions).toHaveLength(1);
    expect(listed.payload.subscriptions[0]).toMatchObject({
      flowName: "trigger-readable",
      workspaceId: "ws_test",
      type: "cron",
      state: "active",
      declaration: {
        description: expect.stringContaining("weekday morning"),
      },
    });
  });

  it("test-fires an accepted compiled build instead of the legacy interpreter", async () => {
    const flowPath = writeFlow("trigger-compiled", [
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
    ].join("\n"));
    const artifactPath = nodePath.join(tmpDir, "artifact.mjs");
    nodeFs.writeFileSync(artifactPath, "console.log('trigger artifact ran');\n");
    const sourceText = nodeFs.readFileSync(flowPath, "utf8");
    const build = createFlowBuild({
      workspaceId: "ws_test",
      flowName: "trigger-compiled",
      flowPath,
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
      triggeredBy: { kind: "trigger", ref: sub.id },
    });
    await waitFor(() => getRun(run!.id)?.status === "completed");
    const events = listEvents({ runId: run!.id });
    expect(events.find((event) => event.kind === "artifact_stdout")?.payload).toMatchObject({
      text: expect.stringContaining("trigger artifact ran"),
    });
  });

  it("fires event triggers from live message_received hooks", async () => {
    const flowPath = writeFlow("trigger-live-message", [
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
    ].join("\n"));
    const artifactPath = nodePath.join(tmpDir, "artifact-live-message.mjs");
    nodeFs.writeFileSync(artifactPath, [
      "const input = JSON.parse(process.env.EASY_FLOW_INPUT_JSON || '{}');",
      "console.log(JSON.stringify(input.payload.message));",
    ].join("\n"));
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

    await waitFor(() => listRuns({ workspaceId: "ws_test", flowName: "trigger-live-message" }).length === 1);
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

  it("does not fire broad non-channel event triggers for inbound messages", async () => {
    const flowPath = writeFlow("trigger-broad-business-event", [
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
    ].join("\n"));
    const artifactPath = nodePath.join(tmpDir, "artifact-broad-business-event.mjs");
    nodeFs.writeFileSync(artifactPath, "console.log('should not run');\n");
    createFlowBuild({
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

    expect(listRuns({ workspaceId: "ws_test", flowName: "trigger-broad-business-event" })).toHaveLength(0);
  });

  it("fires broad plain-English external channel message triggers", async () => {
    const flowPath = writeFlow("trigger-external-channel-message", [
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
    ].join("\n"));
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

    await waitFor(() => listRuns({ workspaceId: "ws_test", flowName: "trigger-external-channel-message" }).length === 1);
    const run = listRuns({ workspaceId: "ws_test", flowName: "trigger-external-channel-message" })[0];
    await waitFor(() => getRun(run.id)?.status === "completed");
  });

  it("prefers compiled trigger subscriptions over runtime prose inference", async () => {
    const flowPath = writeFlow("trigger-compiled-subscription", [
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
    ].join("\n"));
    const artifactPath = nodePath.join(tmpDir, "artifact-compiled-subscription.mjs");
    nodeFs.writeFileSync(artifactPath, "console.log('compiled subscription trigger ran');\n");
    createFlowBuild({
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
            delivery: { payloadPath: "payload.message" },
          },
        ],
      },
    });

    const api = makeApi();
    const listed = await api.call("flowdown.triggers.list");
    const sub = listed.payload.subscriptions.find((entry: any) => entry.flowName === "trigger-compiled-subscription");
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
            state: "active",
          },
        ],
      },
    });
    const row = getDb()
      .prepare("SELECT id, state FROM flow_trigger_state WHERE id = ?")
      .get(sub.id) as { id: string; state: string } | undefined;
    expect(row).toEqual({ id: sub.id, state: "active" });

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
    expect(listRuns({ workspaceId: "ws_test", flowName: "trigger-compiled-subscription" })).toHaveLength(0);

    await api.emit(
      "message_received",
      {
        from: "telegram:sender-1",
        content: "right channel",
        metadata: {
          originatingChannel: "telegram",
          chatId: "123456",
          messageId: "compiled-subscription-telegram",
        },
      },
      {
        channelId: "telegram",
        conversationId: "123456",
      },
    );

    await waitFor(() => listRuns({ workspaceId: "ws_test", flowName: "trigger-compiled-subscription" }).length === 1);
    const run = listRuns({ workspaceId: "ws_test", flowName: "trigger-compiled-subscription" })[0];
    await waitFor(() => getRun(run.id)?.status === "completed");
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

  it("normalises OpenClaw message_received event and context into Flowdown message shape", () => {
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
});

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
  getDb().prepare(
    `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, isManual, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, 0, 1, ?, ?)`,
  ).run(id, "ws-test", "Test Workspace", "Flow trigger test workspace", localPath, now, now);
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timed out waiting for condition");
}
