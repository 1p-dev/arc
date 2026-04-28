import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { setDbPathForTests, closeDb, getDb } from "../../plugin/src/db.js";
import { createFlowBuild } from "../../plugin/src/flowBuildRegistry.js";
import { getRun, listEvents, listRuns } from "../../plugin/src/flowRegistry.js";
import { registerFlowRuntimeGateway } from "../../plugin/src/flowRuntimeGateway.js";
import { registerFlowTriggerGateway } from "../../plugin/src/flowTriggerRuntime.js";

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
  const api = {
    registerGatewayMethod(name: string, handler: any) {
      handlers.set(name, handler);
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
