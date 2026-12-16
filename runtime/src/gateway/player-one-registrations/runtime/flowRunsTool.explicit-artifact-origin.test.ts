import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { holdRunTurnOrigin } from "../../../agents/turn-origin.js";
import { readFlowRunStarterOrigin } from "../../../flowdown/builds/maker-origin.js";
import {
  resumeArtifactRun,
  setFlowArtifactRuntimeDependenciesForTests,
} from "../../../flowdown/runtime/artifact-runner.js";
import { validateFlowRuntimeGrant } from "../../../flowdown/runtime/grants.js";
import { startFlowRuntimeLocalBridge } from "../../../flowdown/runtime/local-bridge.js";
import { createWait, markMatched } from "../../../flowdown/runtime/run-waits.js";
import { getRun } from "../../../flowdown/store/runs.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../../player-one-db/orchestration-store.js";
import { createFlowRunsStartTool } from "./flowRunsTool.js";

type SpawnRecord = {
  child: EventEmitter & ChildProcessWithoutNullStreams;
  grantId: string;
  invocationReason: string;
};

function makeFakeChild(pid: number): EventEmitter & ChildProcessWithoutNullStreams {
  const child = new EventEmitter() as EventEmitter & ChildProcessWithoutNullStreams;
  (child as unknown as { pid: number }).pid = pid;
  (child as unknown as { stdin: PassThrough }).stdin = new PassThrough();
  (child as unknown as { stdout: PassThrough }).stdout = new PassThrough();
  (child as unknown as { stderr: PassThrough }).stderr = new PassThrough();
  return child;
}

async function waitForStatus(runId: string, expected: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (getRun(runId)?.status === expected) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for run ${runId} to reach status=${expected} (got ${getRun(runId)?.status})`);
}

let tmpDir: string;
let previousAppDataRoot: string | undefined;
let spawns: SpawnRecord[];
let releases: Array<() => void>;

beforeEach(async () => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-runs-tool-explicit-origin-"));
  previousAppDataRoot = process.env.FLOWDOWN_APP_DATA_ROOT;
  process.env.FLOWDOWN_APP_DATA_ROOT = nodePath.join(tmpDir, "app-data");
  setOrchestrationDbPathForTests(nodePath.join(tmpDir, "orchestration.db"));
  await startFlowRuntimeLocalBridge(new Map());
  spawns = [];
  releases = [];
  let nextPid = 41_000;
  setFlowArtifactRuntimeDependenciesForTests({
    platform: "linux",
    installationProfile: "vault-native",
    resolveRuntimeIdentity: () => ({ runtimeIdentity: "uid:22001", runtimeUid: 22001 }),
    spawnArtifactProcess: ({ env }) => {
      const child = makeFakeChild(nextPid++);
      spawns.push({
        child,
        grantId: env.FLOWDOWN_CAPABILITY_GRANT ?? "",
        invocationReason: env.PLAYER_ONE_INVOCATION_REASON ?? "",
      });
      return child;
    },
  });
});

afterEach(() => {
  for (const spawn of spawns) {
    spawn.child.emit("close", 0, null);
  }
  for (const release of releases.splice(0)) {
    release();
  }
  setFlowArtifactRuntimeDependenciesForTests(null);
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  if (previousAppDataRoot == null) {
    delete process.env.FLOWDOWN_APP_DATA_ROOT;
  } else {
    process.env.FLOWDOWN_APP_DATA_ROOT = previousAppDataRoot;
  }
  nodeFs.rmSync(tmpDir, { recursive: true, force: true });
});

async function startExplicitArtifact(callerRunId?: string): Promise<{
  runId: string;
  startGrantId: string;
}> {
  const tool = createFlowRunsStartTool("agent:main:main", callerRunId);
  const result = await tool.execute("call-1", {
    workspaceId: "ws-explicit-origin",
    flowName: "ad-hoc-flow",
    artifact: { command: process.execPath, args: ["-e", "process.exit(0)"], cwd: tmpDir },
    agentId: "main",
  });
  expect(result.status).toBe("ok");
  const runId = (result as { run?: { id?: string } }).run?.id ?? "";
  expect(runId).toBeTruthy();
  expect(spawns).toHaveLength(1);
  const first = spawns[0];
  expect(first.grantId).toBeTruthy();

  return {
    runId,
    startGrantId: first.grantId,
  };
}

describe("flow_runs_start explicit-artifact starter origin", () => {
  it("allows an inside owner turn's explicit-artifact run to call main on start and on resume", async () => {
    const callerRunId = "run-inside-owner-explicit";
    releases.push(
      holdRunTurnOrigin(callerRunId, { origin: "operator", passedOn: false }, "agent:main:main", undefined, {
        senderIsOwner: true,
      }),
    );

    const { runId, startGrantId } = await startExplicitArtifact(callerRunId);
    expect(readFlowRunStarterOrigin(runId)).toBe("operator");

    const onStart = validateFlowRuntimeGrant({
      grantId: startGrantId,
      method: "flow.runtime.callAgent",
      payload: { runId, agentId: "main", prompt: "hi" },
    });
    expect(onStart.ok).toBe(true);

    // Suspend on an open wait, match it, and resume: the resumed grant must keep the operator origin.
    const wait = createWait({ runId, invocationId: "inv_1", matcher: { kind: "correlation", id: "call_1" } });
    spawns[0].child.emit("close", 0, null);
    await waitForStatus(runId, "suspended");
    expect(markMatched(wait.waitId, "evt_1")?.status).toBe("matched");

    await resumeArtifactRun({
      runId,
      resumeEvent: {
        matchedAwait: { kind: "correlation", id: "call_1" },
        event: { id: "evt_1", type: "agent.call.completed" },
      },
    });
    expect(spawns).toHaveLength(2);
    const onResume = validateFlowRuntimeGrant({
      grantId: spawns[1].grantId,
      method: "flow.runtime.callAgent",
      payload: { runId, agentId: "main", prompt: "after resume" },
    });
    expect(onResume.ok).toBe(true);
  });

  it("restricts an explicit-artifact run started without an inside owner stamp on start and on resume", async () => {
    const cases: Array<{ label: string; runId?: string; setup?: () => void }> = [
      { label: "missing callerRunId", runId: undefined },
      { label: "unknown callerRunId", runId: "run-never-held" },
      {
        label: "contact origin turn",
        runId: "run-contact-explicit",
        setup: () => {
          releases.push(
            holdRunTurnOrigin("run-contact-explicit", { origin: "contact", passedOn: false }, "agent:main:main"),
          );
        },
      },
      {
        label: "doorDefault operator origin",
        runId: "run-door-default-explicit",
        setup: () => {
          releases.push(
            holdRunTurnOrigin(
              "run-door-default-explicit",
              { origin: "operator", passedOn: false, doorDefault: true },
              "agent:main:main",
            ),
          );
        },
      },
      {
        label: "sessionRefused operator origin",
        runId: "run-session-refused-explicit",
        setup: () => {
          releases.push(
            holdRunTurnOrigin(
              "run-session-refused-explicit",
              { origin: "operator", passedOn: false, sessionRefused: true },
              "agent:main:main",
            ),
          );
        },
      },
    ];

    for (const testCase of cases) {
      spawns = [];
      testCase.setup?.();

      const { runId, startGrantId } = await startExplicitArtifact(testCase.runId);
      expect(readFlowRunStarterOrigin(runId), testCase.label).toBeUndefined();

      const onStartMain = validateFlowRuntimeGrant({
        grantId: startGrantId,
        method: "flow.runtime.callAgent",
        payload: { runId, agentId: "main", prompt: "hi" },
      });
      expect(onStartMain.ok, testCase.label).toBe(false);
      if (!onStartMain.ok) {
        expect(onStartMain.status, testCase.label).toBe(403);
      }

      const onStartPassthrough = validateFlowRuntimeGrant({
        grantId: startGrantId,
        method: "flow.runtime.callAgent",
        payload: { runId, agentId: "passthrough", prompt: "hi" },
      });
      expect(onStartPassthrough.ok, testCase.label).toBe(true);

      // Suspend and resume: the resumed grant must remain restricted too.
      const wait = createWait({ runId, invocationId: "inv_1", matcher: { kind: "correlation", id: "call_1" } });
      spawns[0].child.emit("close", 0, null);
      await waitForStatus(runId, "suspended");
      expect(markMatched(wait.waitId, "evt_1")?.status).toBe("matched");

      await resumeArtifactRun({
        runId,
        resumeEvent: {
          matchedAwait: { kind: "correlation", id: "call_1" },
          event: { id: "evt_1", type: "agent.call.completed" },
        },
      });
      expect(spawns, testCase.label).toHaveLength(2);

      const onResumeMain = validateFlowRuntimeGrant({
        grantId: spawns[1].grantId,
        method: "flow.runtime.callAgent",
        payload: { runId, agentId: "main", prompt: "after resume" },
      });
      expect(onResumeMain.ok, testCase.label).toBe(false);
      if (!onResumeMain.ok) {
        expect(onResumeMain.status, testCase.label).toBe(403);
      }

      spawns[1].child.emit("close", 0, null);
      await waitForStatus(runId, "completed");
    }
  });
});
