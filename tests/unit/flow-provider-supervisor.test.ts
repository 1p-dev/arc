import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../easyclaw/src/easy-db/orchestration-store.js";
import {
  createFlowProviderRun,
  getFlowProviderRun,
  type FlowProvider,
} from "../../easyclaw/src/flowdown/store/provider-registry.js";
import {
  listProviderSupervisorRuns,
  stopFlowProviderRun,
} from "../../easyclaw/src/flowdown/runtime/provider-supervisor.js";
import {
  flowdownCliCandidates,
  flowdownCliFallbackPath,
} from "../../easyclaw/src/flowdown/runtime/shipped-paths.js";

/**
 * Characterisation pins for the provider supervisor, whose three real exports
 * were named by no test when it moved into the gateway. These cover the two
 * that are decidable from the run store alone; `startFlowProvider` needs the
 * child-process seam and is exercised through flow-provider-runtime.test.ts.
 */

let tmpDir: string;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-provider-sup-"));
  setDbPathForTests(nodePath.join(tmpDir, "test.db"));
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  nodeFs.rmSync(tmpDir, { recursive: true, force: true });
});

function provider(overrides: Record<string, unknown> = {}): FlowProvider {
  return {
    id: "stripe",
    workspaceId: "ws_1",
    kind: "artifact",
    state: "active",
    manifest: {},
    ...overrides,
  } as unknown as FlowProvider;
}

function runningRun(p: FlowProvider = provider()) {
  return createFlowProviderRun({ provider: p, command: { command: "node" } });
}

describe("stopFlowProviderRun", () => {
  /**
   * Naming neither a run nor a provider with a running run is a caller error,
   * not a no-op: a stop that quietly succeeds having stopped nothing is the
   * failure that hides a provider still holding its authority.
   */
  it("refuses when neither a runId nor a provider with a running run is named", async () => {
    await expect(stopFlowProviderRun({})).rejects.toThrow(
      /runId or providerId with a running provider is required/u,
    );
  });

  it("refuses a runId that names no run, quoting it", async () => {
    await expect(stopFlowProviderRun({ runId: "flow_provider_run_absent" })).rejects.toThrow(
      /provider run not found: flow_provider_run_absent/u,
    );
  });

  it("stops the named run and records the default reason", async () => {
    const run = runningRun();
    const stopped = await stopFlowProviderRun({ runId: run.id });
    expect(stopped).toMatchObject({
      id: run.id,
      status: "stopped",
      lastError: "stopped_by_request",
    });
    expect(getFlowProviderRun(run.id)).toMatchObject({ status: "stopped" });
  });

  it("keeps a caller's reason instead of the default", async () => {
    const run = runningRun();
    const stopped = await stopFlowProviderRun({ runId: run.id, reason: "provider_disabled" });
    expect(stopped.lastError).toBe("provider_disabled");
  });

  /** Given a provider and no run id, the newest running run is the one stopped. */
  it("resolves the provider's running run when no runId is given", async () => {
    const run = runningRun();
    const stopped = await stopFlowProviderRun({ providerId: "stripe" });
    expect(stopped.id).toBe(run.id);
  });

  /**
   * A second stop of the same run is a no-op that returns the run as it stands:
   * `finishFlowProviderRun` returns early for anything not still running, so
   * the first stop's reason survives rather than being overwritten.
   */
  it("leaves an already-stopped run and its reason alone", async () => {
    const run = runningRun();
    await stopFlowProviderRun({ runId: run.id, reason: "first" });
    const again = await stopFlowProviderRun({ runId: run.id, reason: "second" });
    expect(again).toMatchObject({ status: "stopped", lastError: "first" });
  });

  it("refuses a provider whose runs have all finished", async () => {
    const run = runningRun();
    await stopFlowProviderRun({ runId: run.id });
    await expect(stopFlowProviderRun({ providerId: "stripe" })).rejects.toThrow(
      /runId or providerId with a running provider is required/u,
    );
  });
});

describe("listProviderSupervisorRuns", () => {
  it("answers empty when nothing has run", () => {
    expect(listProviderSupervisorRuns()).toEqual([]);
  });

  it("filters by provider and by status", () => {
    const kept = runningRun();
    runningRun(provider({ id: "other" }));
    expect(listProviderSupervisorRuns({ providerId: "stripe" }).map((r) => r.id)).toEqual([
      kept.id,
    ]);
    expect(listProviderSupervisorRuns({ status: "stopped" })).toEqual([]);
    expect(listProviderSupervisorRuns({ status: "running" })).toHaveLength(2);
  });
});

describe("the Flowdown CLI candidate ladder", () => {
  const ctx = {
    moduleDir: "/opt/gw/easyclaw/src/flowdown/runtime",
    home: "/home/op",
    cwd: "/srv",
  };

  /**
   * The rung that answers on mai bare metal, where the plugin is installed as
   * an extension under the operator's home. Two shapes are probed there --
   * the shipped runtime CLI and a built dist -- and both matter.
   */
  it("probes both bare-metal extension layouts under $HOME", () => {
    const rungs = flowdownCliCandidates(ctx);
    expect(rungs).toContain(
      "/home/op/.openclaw/extensions/team-orchestration/flowdown/runtime/cli/flowdown.mjs",
    );
    expect(rungs).toContain(
      "/home/op/.openclaw/extensions/team-orchestration/dist/flowdown/flowdown.mjs",
    );
  });

  it("probes the container layout", () => {
    expect(flowdownCliCandidates(ctx)).toContain(
      "/app/team-orchestration/flowdown/runtime/cli/flowdown.mjs",
    );
  });

  /**
   * The rung that moves when this module moves. From plugin/src the three
   * shallow module-relative probes reached the repository's own
   * flowdown/runtime/cli; from easyclaw/src/flowdown/runtime they do not, so a
   * four-levels-up rung was added when the supervisor came home. Same fault as
   * the artifact runner's, and #584 before it.
   */
  it("reaches the repository CLI four levels up from the module", () => {
    expect(flowdownCliCandidates(ctx)).toContain(
      "/opt/gw/flowdown/runtime/cli/flowdown.mjs",
    );
  });

  it("keeps the module-relative rungs ahead of the container and home rungs", () => {
    const rungs = flowdownCliCandidates(ctx);
    const lastModuleRelative = rungs.indexOf("/opt/gw/flowdown/runtime/cli/flowdown.mjs");
    const image = rungs.indexOf("/app/team-orchestration/flowdown/runtime/cli/flowdown.mjs");
    const home = rungs.indexOf(
      "/home/op/.openclaw/extensions/team-orchestration/flowdown/runtime/cli/flowdown.mjs",
    );
    expect(lastModuleRelative).toBeLessThan(image);
    expect(image).toBeLessThan(home);
  });

  /**
   * Unlike the runtime resolver, this one never answers null: when nothing
   * exists the caller gets a cwd-relative path and the spawn fails with a
   * missing file rather than a missing answer. Pinned because it is a real
   * difference between the two ladders and easy to "tidy" into a null.
   */
  it("falls back to a cwd-relative path rather than nothing", () => {
    expect(flowdownCliFallbackPath("/srv")).toBe("/srv/flowdown/runtime/cli/flowdown.mjs");
  });

  it("resolves to the home rung when it is the only one present", () => {
    const home = nodePath.join(tmpDir, "home");
    const installed = nodePath.join(
      home,
      ".openclaw",
      "extensions",
      "team-orchestration",
      "flowdown",
      "runtime",
      "cli",
      "flowdown.mjs",
    );
    nodeFs.mkdirSync(nodePath.dirname(installed), { recursive: true });
    nodeFs.writeFileSync(installed, "#!/usr/bin/env node\n");
    const rungs = flowdownCliCandidates({
      moduleDir: nodePath.join(tmpDir, "nowhere"),
      home,
      cwd: nodePath.join(tmpDir, "elsewhere"),
    });
    expect(rungs.find((c) => nodeFs.existsSync(c))).toBe(installed);
  });
});
