import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  createFlowProviderRun,
  getFlowProviderRun,
  type FlowProvider,
} from "../../runtime/src/flowdown/store/provider-registry.js";
import {
  listProviderSupervisorRuns,
  stopFlowProviderRun,
} from "../../runtime/src/flowdown/runtime/provider-supervisor.js";
import {
  flowdownCliCandidates,
  flowdownCliFallbackPath,
} from "../../runtime/src/flowdown/runtime/shipped-paths.js";

/**
 * Characterisation pins for the provider supervisor, whose three real exports
 * were named by no test when it moved into the runtime. These cover the two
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
    moduleDir: "/opt/gw/runtime/src/flowdown/runtime",
    home: "/home/op",
    cwd: "/srv",
  };

  it("puts the canon path first when provided, ahead of module-relative, image and cwd rungs", () => {
    const rungs = flowdownCliCandidates({
      ...ctx,
      fromCanon: "/canon/assets/flowdown/runtime/cli/flowdown.mjs",
    });
    expect(rungs[0]).toBe("/canon/assets/flowdown/runtime/cli/flowdown.mjs");
    const moduleAsset = rungs.indexOf("/opt/gw/runtime/assets/flowdown/runtime/cli/flowdown.mjs");
    const image = rungs.indexOf("/app/assets/flowdown/runtime/cli/flowdown.mjs");
    const imageDist = rungs.indexOf("/app/dist/assets/flowdown/runtime/cli/flowdown.mjs");
    const cwdRuntime = rungs.indexOf("/srv/runtime/assets/flowdown/runtime/cli/flowdown.mjs");
    expect(moduleAsset).toBeGreaterThan(0);
    expect(image).toBeGreaterThan(moduleAsset);
    expect(imageDist).toBeGreaterThan(image);
    expect(cwdRuntime).toBeGreaterThan(imageDist);
  });

  it("retires the old plugin-era and repo-root rungs", () => {
    const rungs = flowdownCliCandidates(ctx);
    expect(rungs).not.toContain("/app/team-orchestration/flowdown/runtime/cli/flowdown.mjs");
    expect(rungs).not.toContain(
      "/home/op/.1p/extensions/team-orchestration/flowdown/runtime/cli/flowdown.mjs",
    );
    expect(rungs).not.toContain(
      "/home/op/.1p/extensions/team-orchestration/dist/flowdown/flowdown.mjs",
    );
    expect(rungs).not.toContain("/opt/gw/flowdown/runtime/cli/flowdown.mjs");
  });

  it("reaches the runtime assets CLI three levels up from the module", () => {
    expect(flowdownCliCandidates(ctx)).toContain(
      "/opt/gw/runtime/assets/flowdown/runtime/cli/flowdown.mjs",
    );
  });

  /**
   * Unlike the runtime resolver, this one never answers null: when nothing
   * exists the caller gets a cwd-relative path and the spawn fails with a
   * missing file rather than a missing answer. Pinned because it is a real
   * difference between the two ladders and easy to "tidy" into a null.
   */
  it("falls back to a cwd-relative runtime-assets path rather than nothing", () => {
    expect(flowdownCliFallbackPath("/srv")).toBe(
      "/srv/runtime/assets/flowdown/runtime/cli/flowdown.mjs",
    );
  });

  it("resolves to the dist assets rung when built into dist/", () => {
    const distPkg = nodePath.join(tmpDir, "pkg", "dist");
    const installed = nodePath.join(distPkg, "assets", "flowdown", "runtime", "cli", "flowdown.mjs");
    nodeFs.mkdirSync(nodePath.dirname(installed), { recursive: true });
    nodeFs.writeFileSync(installed, "#!/usr/bin/env node\n");
    const rungs = flowdownCliCandidates({
      moduleDir: nodePath.join(distPkg, "plugin-sdk"),
      home: nodePath.join(tmpDir, "home"),
      cwd: nodePath.join(tmpDir, "elsewhere"),
    });
    expect(rungs.find((c) => nodeFs.existsSync(c))).toBe(installed);
  });
});
