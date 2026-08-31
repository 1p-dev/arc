import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../easyclaw/src/easy-db/orchestration-store.js";
import { listEvents } from "../../easyclaw/src/flowdown/store/runs.js";
import { startFlowRuntimeLocalBridge } from "../../easyclaw/src/flowdown/runtime/local-bridge.js";
import {
  buildRemoteArtifactStopScript,
  setFlowArtifactRuntimeDependenciesForTests,
  startArtifactRun,
  stopArtifactRun,
} from "../../easyclaw/src/flowdown/runtime/artifact-runner.js";
import { localLinuxFlowRuntimeOverrides } from "../helpers/flow-runtime-linux.js";

/**
 * verify-58: a stop under Linux runtime isolation killed only the LOCAL ssh
 * client. `ssh -T` allocates no tty, so sshd never signals the remote command
 * when the client goes away: `/bin/sleep 120` survived as the runtime principal
 * with PPID 1, while the run row read `stopped` and the event claimed
 * `hadActiveProcess: true`. The run was stopped in the database and running on
 * the host.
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

describe("buildRemoteArtifactStopScript", () => {
  const script = () => buildRemoteArtifactStopScript({ pidFile: "/tmp/a.pid" });

  /**
   * The GROUP first. An artifact that spawned children is the case that made
   * this worth doing: signalling only the recorded pid leaves them orphaned.
   */
  it("signals the process group before the process", () => {
    const s = script();
    expect(s.indexOf('kill -TERM -"$pid"')).toBeGreaterThan(-1);
    expect(s.indexOf('kill -TERM -"$pid"')).toBeLessThan(s.indexOf('kill -KILL'));
  });

  it("waits for the process to go before escalating to KILL", () => {
    const s = script();
    expect(s).toMatch(/kill -0 "\$pid"/u);
    expect(s.indexOf("kill -0")).toBeLessThan(s.indexOf("kill -KILL"));
  });

  /** A stop that could not confirm must not look like one that did. */
  it("exits non-zero while the process is still alive", () => {
    expect(script()).toMatch(/if kill -0 "\$pid" 2>\/dev\/null; then exit 1; fi/u);
  });

  it("succeeds and cleans up when there is no pid recorded", () => {
    expect(script()).toMatch(/if \[ -z "\$pid" \]; then exit 0; fi/u);
    expect(script()).toMatch(/rm -f '\/tmp\/a\.pid'/u);
  });

  it("quotes the pid file rather than interpolating it bare", () => {
    expect(buildRemoteArtifactStopScript({ pidFile: "/tmp/a b.pid" })).toContain("'/tmp/a b.pid'");
  });
});

async function startSleeper(overrides: Record<string, unknown>) {
  setFlowArtifactRuntimeDependenciesForTests({
    ...localLinuxFlowRuntimeOverrides(),
    ...overrides,
  } as never);
  const script = nodePath.join(tmpDir, "sleeper.js");
  nodeFs.writeFileSync(script, "setTimeout(() => {}, 60000);\n");
  return startArtifactRun({
    workspaceId: "ws_stop",
    flowName: "stop-test",
    flowPath: nodePath.join(tmpDir, "FLOW.md"),
    artifact: { command: process.execPath, args: [script], cwd: tmpDir },
    input: {},
    agentId: "main",
  } as never);
}

describe("stopping an isolated run", () => {
  /**
   * The fix: the remote process is signalled where it lives, as the run's own
   * principal, and the answer is recorded. `remoteStopConfirmed` is the pin --
   * without it a stop that reached nothing is indistinguishable from one that
   * worked.
   */
  it("reaches the remote process through the principal and records the confirmation", async () => {
    const calls: Array<{ username: string; pidFile: string }> = [];
    const run = await startSleeper({
      stopIsolatedArtifact: async (params: {
        isolation: { principal: { username: string } };
        pidFile: string;
      }) => {
        calls.push({ username: params.isolation.principal.username, pidFile: params.pidFile });
        return true;
      },
    });

    await stopArtifactRun(run.id, "stopped_by_request");

    expect(calls).toHaveLength(1);
    expect(calls[0]!.username).toMatch(/^ocr-/u);
    expect(calls[0]!.pidFile).toMatch(new RegExp(`artifact-${run.id}\\.pid$`, "u"));
    const stop = listEvents({ runId: run.id }).find((e) => e.kind === "artifact_stop_requested");
    expect((stop?.payload as Record<string, unknown>).remoteStopConfirmed).toBe(true);
  });

  /** A host that could not confirm leaves that on the trail, not a silent pass. */
  it("records that the host did not confirm the process went", async () => {
    const run = await startSleeper({ stopIsolatedArtifact: async () => false });

    await stopArtifactRun(run.id, "stopped_by_request");

    const stop = listEvents({ runId: run.id }).find((e) => e.kind === "artifact_stop_requested");
    expect((stop?.payload as Record<string, unknown>).remoteStopConfirmed).toBe(false);
  });

  it("records the failure rather than throwing when the signal itself fails", async () => {
    const run = await startSleeper({
      stopIsolatedArtifact: async () => {
        throw new Error("ssh: connect to host port 22: No route to host");
      },
    });

    await expect(stopArtifactRun(run.id, "stopped_by_request")).resolves.toMatchObject({
      status: "stopped",
    });
    const stop = listEvents({ runId: run.id }).find((e) => e.kind === "artifact_stop_requested");
    expect((stop?.payload as Record<string, unknown>).remoteStopConfirmed).toBe(false);
  });
});

describe("stopping a run that is not isolated", () => {
  /**
   * The control. A direct run's child IS the artifact, so killing it locally is
   * the whole stop; nothing remote is attempted and the trail says so with
   * null rather than false -- "nothing to confirm" is not "did not confirm".
   */
  it("kills locally, attempts no remote signal, and records null", async () => {
    let attempted = false;
    const run = await startSleeper({
      platform: "darwin" as const,
      ensurePrincipal: async () => ({ status: "direct" as const }),
      stopIsolatedArtifact: async () => {
        attempted = true;
        return true;
      },
    });

    await stopArtifactRun(run.id, "stopped_by_request");

    expect(attempted).toBe(false);
    const stop = listEvents({ runId: run.id }).find((e) => e.kind === "artifact_stop_requested");
    expect((stop?.payload as Record<string, unknown>).remoteStopConfirmed).toBeNull();
  });
});
