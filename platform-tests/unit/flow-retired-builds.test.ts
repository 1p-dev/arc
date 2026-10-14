import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { setOrchestrationDbPathForTests as setDbPathForTests, closeOrchestrationDb as closeDb } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  createFlowBuild,
  getFlowBuild,
  getLatestSuccessfulFlowBuild,
  isDeletedFlow,
  retireFlowBuilds,
} from "../../runtime/src/flowdown/builds/registry.js";
import { registerFlowRuntimeGateway } from "../../runtime/src/gateway/player-one-registrations/flowRuntimeGateway.js";

// A deleted flow's builds are retired (flowdown.deleteFlow), not removed: the
// runs that used them still open, but nothing may start from them again. Before
// this, the latest successful build was still found by name, so a deleted flow
// could be started by any caller that remembered it.

let tmpDir: string;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-retired-"));
  setDbPathForTests(nodePath.join(tmpDir, "test.db"));
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  try { nodeFs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best effort */ }
});

function makeApi() {
  const handlers = new Map<string, any>();
  const api = {
    registerGatewayMethod(name: string, handler: any) { handlers.set(name, handler); },
    runtime: { subagent: { run: async () => ({ runId: "agent_run" }), waitForRun: async () => ({ status: "ok" }), getSessionMessages: async () => ({ messages: [] }) } },
  };
  registerFlowRuntimeGateway(api as any);
  return async (method: string, params: Record<string, unknown>) => {
    const handler = handlers.get(method);
    if (!handler) throw new Error(`missing handler: ${method}`);
    let response: { ok: boolean; payload?: any } | null = null;
    await handler({ params, respond(ok: boolean, payload?: unknown) { response = { ok, payload }; } });
    if (!response) throw new Error("handler did not respond");
    return response as { ok: boolean; payload?: any };
  };
}

function built(flowName = "invoice-intake") {
  return createFlowBuild({
    workspaceId: "ws",
    flowName,
    flowPath: `flows/${flowName}/FLOW.md`,
    artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: tmpDir },
    status: "built",
  });
}

describe("retired builds", () => {
  it("keeps a retired build readable but never returns it as the flow's build", () => {
    const first = built();
    const second = built();
    expect(getLatestSuccessfulFlowBuild({ workspaceId: "ws", flowName: "invoice-intake" })?.id).toBe(second.id);

    expect(retireFlowBuilds({ workspaceId: "ws", flowName: "invoice-intake" })).toBe(2);
    expect(retireFlowBuilds({ workspaceId: "ws", flowName: "invoice-intake" })).toBe(0);
    expect(getLatestSuccessfulFlowBuild({ workspaceId: "ws", flowName: "invoice-intake" })).toBeNull();
    expect(getFlowBuild(first.id)?.retiredAt).toEqual(expect.any(String));
    expect(isDeletedFlow({ workspaceId: "ws", flowName: "invoice-intake" })).toBe(true);
    // Another flow is untouched.
    const other = built("weekly-report");
    expect(getLatestSuccessfulFlowBuild({ workspaceId: "ws", flowName: "weekly-report" })?.id).toBe(other.id);
    expect(isDeletedFlow({ workspaceId: "ws", flowName: "weekly-report" })).toBe(false);
  });

  it("refuses to start a deleted flow by name, or by its old build id, with flow_deleted", async () => {
    const build = built();
    retireFlowBuilds({ workspaceId: "ws", flowName: "invoice-intake" });
    const call = makeApi();

    const byName = await call("flow.runs.start", { workspaceId: "ws", flowName: "invoice-intake" });
    expect(byName.ok).toBe(false);
    expect(String(byName.payload?.message)).toMatch(/^flow_deleted:/);

    const byId = await call("flow.runs.start", { workspaceId: "ws", flowName: "invoice-intake", buildId: build.id });
    expect(byId.ok).toBe(false);
    expect(String(byId.payload?.message)).toMatch(/^flow_deleted:/);
  });

  it("starts a new flow of the same name once it is built again", () => {
    built();
    retireFlowBuilds({ workspaceId: "ws", flowName: "invoice-intake" });
    const fresh = built();
    expect(getLatestSuccessfulFlowBuild({ workspaceId: "ws", flowName: "invoice-intake" })?.id).toBe(fresh.id);
    expect(isDeletedFlow({ workspaceId: "ws", flowName: "invoice-intake" })).toBe(false);
  });

  it("still says a never-built flow was never built, not that it was deleted", async () => {
    const call = makeApi();
    const started = await call("flow.runs.start", { workspaceId: "ws", flowName: "brand-new" });
    expect(started.ok).toBe(false);
    expect(String(started.payload?.message)).not.toMatch(/flow_deleted/);
    expect(String(started.payload?.message)).toContain("no successful build");
  });
});
