import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { setDbPathForTests, closeDb } from "../../plugin/src/db.js";
import {
  getRun,
  listEvents,
} from "../../plugin/src/flowRegistry.js";
import { registerFlowRuntimeGateway } from "../../plugin/src/flowRuntimeGateway.js";

let tmpDir: string;
let tmpDb: string;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-artifact-runner-"));
  tmpDb = nodePath.join(tmpDir, "test.db");
  setDbPathForTests(tmpDb);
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
  return {
    async call(method: string, params: Record<string, unknown>) {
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

describe("flow artifact runner", () => {
  it("starts an artifact, records process output, and completes the run", async () => {
    const scriptPath = nodePath.join(tmpDir, "complete-flow.js");
    nodeFs.writeFileSync(scriptPath, [
      "console.log('hello artifact');",
      "console.error('artifact warning');",
      "setTimeout(() => process.exit(0), 10);",
    ].join("\n"));

    const api = makeApi();
    const started = await api.call("flow.runs.start", {
      workspaceId: "ws_test",
      flowName: "artifact-complete-test",
      artifact: {
        command: process.execPath,
        args: [scriptPath],
        cwd: tmpDir,
      },
      input: { inbox: "support" },
      agentId: "main",
    });

    expect(started.ok).toBe(true);
    const runId = started.payload.run.id;

    await waitFor(() => getRun(runId)?.status === "completed");

    const run = getRun(runId);
    expect(run?.status).toBe("completed");
    expect(run?.inputs).toEqual({ inbox: "support" });

    const events = listEvents({ runId });
    expect(events.map((event) => event.kind)).toContain("artifact_started");
    expect(events.map((event) => event.kind)).toContain("artifact_stdout");
    expect(events.map((event) => event.kind)).toContain("artifact_stderr");
    expect(events.map((event) => event.kind)).toContain("artifact_completed");
    expect(events.find((event) => event.kind === "artifact_stdout")?.payload).toMatchObject({
      text: expect.stringContaining("hello artifact"),
    });
  });

  it("stops a running artifact and makes heartbeat report a stop request", async () => {
    const scriptPath = nodePath.join(tmpDir, "long-flow.js");
    nodeFs.writeFileSync(scriptPath, "setInterval(() => {}, 1000);\n");

    const api = makeApi();
    const started = await api.call("flow.runs.start", {
      workspaceId: "ws_test",
      flowName: "artifact-stop-test",
      artifact: {
        command: process.execPath,
        args: [scriptPath],
        cwd: tmpDir,
      },
    });

    expect(started.ok).toBe(true);
    const runId = started.payload.run.id;

    const stopped = await api.call("flow.runs.stop", {
      runId,
      reason: "operator_stop",
    });

    expect(stopped).toMatchObject({
      ok: true,
      payload: {
        run: {
          status: "stopped",
          terminalReason: "operator_stop",
        },
      },
    });

    const heartbeat = await api.call("flow.runtime.heartbeat", { runId });
    expect(heartbeat).toMatchObject({
      ok: true,
      payload: {
        status: "stopped",
        stopRequested: true,
        reason: "operator_stop",
      },
    });

    const events = listEvents({ runId });
    expect(events.map((event) => event.kind)).toContain("artifact_stop_requested");
  });
});

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timed out waiting for condition");
}
