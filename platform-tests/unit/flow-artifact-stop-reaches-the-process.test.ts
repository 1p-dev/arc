import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { listEvents } from "../../runtime/src/flowdown/store/runs.js";
import { startFlowRuntimeLocalBridge } from "../../runtime/src/flowdown/runtime/local-bridge.js";
import {
  setFlowArtifactRuntimeDependenciesForTests,
  startArtifactRun,
  stopArtifactRun,
} from "../../runtime/src/flowdown/runtime/artifact-runner.js";
import { localLinuxFlowRuntimeOverrides } from "../helpers/flow-runtime-linux.js";

/**
 * verify-58: a stop once killed only the local end of a run's transport and
 * left the artifact alive on the host, with the run row already reading
 * `stopped`. The artifact is the gateway's own child now, launched as the
 * leader of its own process group, and a stop signals that group and records
 * whether it went. These pins hold both halves: the process (and what it
 * spawned) is gone, and the trail says so honestly.
 */

let tmpDir: string;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-stop-"));
  setDbPathForTests(nodePath.join(tmpDir, "test.db"));
  process.env.FLOWDOWN_APP_DATA_ROOT = nodePath.join(tmpDir, "app-data");
});

beforeEach(async () => {
  // The start path asks the bridge for the endpoint it hands the artifact.
  await startFlowRuntimeLocalBridge(new Map());
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  setFlowArtifactRuntimeDependenciesForTests(null);
  delete process.env.FLOWDOWN_APP_DATA_ROOT;
  nodeFs.rmSync(tmpDir, { recursive: true, force: true });
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntilGone(pid: number, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !isAlive(pid);
}

async function startSleeper(body: string, overrides: Record<string, unknown> = {}) {
  setFlowArtifactRuntimeDependenciesForTests({
    ...localLinuxFlowRuntimeOverrides(),
    ...overrides,
  } as never);
  const script = nodePath.join(tmpDir, "sleeper.js");
  nodeFs.writeFileSync(script, body);
  const run = await startArtifactRun({
    workspaceId: "ws_stop",
    flowName: "stop-test",
    flowPath: nodePath.join(tmpDir, "FLOW.md"),
    artifact: { command: process.execPath, args: [script], cwd: tmpDir },
    input: {},
    agentId: "main",
  } as never);
  const started = listEvents({ runId: run.id }).find((e) => e.kind === "artifact_started");
  const pid = Number((started?.payload as Record<string, unknown>).pid);
  return { run, pid };
}

/** Wait for a file the artifact writes, so the test knows it is really running. */
async function waitForFile(file: string, timeoutMs = 5_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (nodeFs.existsSync(file)) return nodeFs.readFileSync(file, "utf8").trim();
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`artifact never wrote ${file}`);
}

describe.skipIf(process.platform === "win32")("stopping a run", () => {
  it("kills the artifact and records that it went", async () => {
    const { run, pid } = await startSleeper("setTimeout(() => {}, 60000);\n");
    expect(isAlive(pid)).toBe(true);

    await stopArtifactRun(run.id, "stopped_by_request");

    expect(await waitUntilGone(pid)).toBe(true);
    const stop = listEvents({ runId: run.id }).find((e) => e.kind === "artifact_stop_requested");
    expect((stop?.payload as Record<string, unknown>).hadActiveProcess).toBe(true);
    expect((stop?.payload as Record<string, unknown>).stopConfirmed).toBe(true);
  });

  /**
   * The group, not only the leader. An artifact that spawned children is the
   * case that made verify-58 worth doing: signalling only the recorded pid
   * would leave them orphaned and still running.
   */
  it("reaches the children the artifact spawned", async () => {
    const childPidFile = nodePath.join(tmpDir, "child.pid");
    const { run, pid } = await startSleeper(
      [
        "const { spawn } = require('node:child_process');",
        "const fs = require('node:fs');",
        "const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });",
        `fs.writeFileSync(${JSON.stringify(childPidFile)}, String(child.pid));`,
        "setTimeout(() => {}, 60000);",
      ].join("\n"),
    );
    const childPid = Number(await waitForFile(childPidFile));
    expect(isAlive(childPid)).toBe(true);

    await stopArtifactRun(run.id, "stopped_by_request");

    expect(await waitUntilGone(pid)).toBe(true);
    expect(await waitUntilGone(childPid)).toBe(true);
  });

  /** A stop that could not confirm must not look like one that did. */
  it("records that the process did not go when the stop could not confirm it", async () => {
    const { run, pid } = await startSleeper("setTimeout(() => {}, 60000);\n", {
      stopArtifactProcess: async () => false,
    });

    await stopArtifactRun(run.id, "stopped_by_request");

    const stop = listEvents({ runId: run.id }).find((e) => e.kind === "artifact_stop_requested");
    expect((stop?.payload as Record<string, unknown>).stopConfirmed).toBe(false);
    // The runner's own backstop still kills the direct child it holds.
    expect(await waitUntilGone(pid)).toBe(true);
  });

  it("records the failure rather than throwing when the signal itself fails", async () => {
    const { run } = await startSleeper("setTimeout(() => {}, 60000);\n", {
      stopArtifactProcess: async () => {
        throw new Error("kill: Operation not permitted");
      },
    });

    await expect(stopArtifactRun(run.id, "stopped_by_request")).resolves.toMatchObject({
      status: "stopped",
    });
    const stop = listEvents({ runId: run.id }).find((e) => e.kind === "artifact_stop_requested");
    expect((stop?.payload as Record<string, unknown>).stopConfirmed).toBe(false);
  });
});
