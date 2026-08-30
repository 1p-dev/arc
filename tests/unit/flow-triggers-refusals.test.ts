/**
 * What the four `flow_triggers_*` tools say when they refuse.
 *
 * Two things are pinned here before they change, so the same cases prove the
 * change preserved what it should and altered only what it meant to.
 *
 * 1. The composite leak verify-57 found. `requireWorkspaceAccess` answers a
 *    refusal as `<code>: <sentence>`, and `err()` puts the whole string in
 *    `error` -- the machine code printed in front of the prose, in the field a
 *    caller branches on. Same defect the three flowdown tools had.
 * 2. `fire_api_unbound`. 17n took the plugin api off `fireCompiledTrigger`, so
 *    the guard that refuses when no api is bound now guards nothing and can
 *    only produce a false refusal.
 *
 * Chunk 17, lane 17B. Written against the plugin copy and repointed with it.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const workspaces = vi.hoisted(() => ({ require: vi.fn(), listAccessible: vi.fn() }));
const subscriptions = vi.hoisted(() => ({ all: vi.fn() }));
const fire = vi.hoisted(() => ({ run: vi.fn() }));

vi.mock("../../easyclaw/src/workspaces/access.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requireWorkspaceAccess: workspaces.require,
  listAccessibleWorkspaces: workspaces.listAccessible,
}));
vi.mock("../../easyclaw/src/flowdown/list.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getAllFlowTriggerSubscriptions: subscriptions.all,
}));
const {
  bindFlowTriggerFire,
  createFlowTriggersListTool,
  createFlowTriggersSetStateTool,
  createFlowTriggersTestFireTool,
} = await import("../../easyclaw/src/agents/tools/flowdown/flow-triggers.js");

const SUBSCRIPTION = {
  id: "sub-1",
  flowName: "triage",
  flowPath: "/w/flows/triage/FLOW.md",
  workspaceId: "ws-1",
  state: "active",
  kind: "cron",
};

async function payload(tool: any, params: Record<string, unknown>): Promise<Record<string, any>> {
  const result = await tool.execute("t", params);
  return JSON.parse(result.content[0].text);
}

beforeEach(() => {
  // The injected dependency, replacing the plugin api the tool used to stash.
  // Every fire case below is unchanged from the plugin-copy version of this
  // suite: identical pins passing on both sides is the proof the injection
  // preserved behaviour.
  bindFlowTriggerFire(fire.run);
  subscriptions.all.mockResolvedValue([SUBSCRIPTION]);
  workspaces.listAccessible.mockResolvedValue([{ workspace: { id: "ws-1" } }]);
  fire.run.mockResolvedValue({ ok: true, runId: "run-1" });
});

afterEach(() => {
  for (const stub of [workspaces.require, workspaces.listAccessible, subscriptions.all, fire.run]) {
    stub.mockReset();
  }
});

describe("a workspace refusal reaching a trigger tool", () => {
  /**
   * The flipped pin. verify-57 saw the layer's `<code>: <sentence>` arrive
   * whole in `error` -- the field every refusal this file composes puts a bare
   * code in, so a caller branching on it got prose. Code and sentence now
   * travel in their own fields, and the sentence is the layer's own words.
   */
  it.each([
    [
      "another agent's private workspace",
      "workspace_owned_by_another_agent: 'Main' is agent main's private workspace",
      "workspace_owned_by_another_agent",
      "'Main' is agent main's private workspace",
    ],
    [
      "a workspace in another project",
      "workspace_in_another_project: 'Bay' belongs to project Acme; this chat is in project Zeta",
      "workspace_in_another_project",
      "'Bay' belongs to project Acme; this chat is in project Zeta",
    ],
  ])("set_state reports %s", async (_label, thrown, code, sentence) => {
    workspaces.require.mockRejectedValue(new Error(thrown));
    const answer = await payload(
      createFlowTriggersSetStateTool("/w", { agentId: "main" }),
      { id: "sub-1", state: "disabled" },
    );
    expect(answer.ok).toBe(false);
    expect(answer.error).toBe(code);
    expect(answer.message).toBe(sentence);
    expect(answer.error).not.toContain(" ");
  });

  it("list reports it the same way", async () => {
    workspaces.require.mockRejectedValue(
      new Error("workspace_owned_by_another_agent: 'Main' is agent main's private workspace"),
    );
    const answer = await payload(createFlowTriggersListTool("/w", { agentId: "main" }), {
      workspaceId: "ws-9",
    });
    expect(answer).toMatchObject({
      ok: false,
      error: "workspace_owned_by_another_agent",
      message: "'Main' is agent main's private workspace",
    });
  });

  /** The control: a refusal this file composes itself is a bare code already. */
  it("control: the tool's own refusals are codes, not sentences", async () => {
    const answer = await payload(createFlowTriggersSetStateTool("/w", { agentId: "main" }), {
      state: "disabled",
    });
    expect(answer).toMatchObject({ ok: false, error: "id is required" });
  });
});

describe("firing a trigger", () => {
  it("passes the subscription and a test_fire reason to the runtime", async () => {
    workspaces.require.mockResolvedValue({ workspace: { id: "ws-1" } });
    const answer = await payload(createFlowTriggersTestFireTool("/w", { agentId: "main" }), {
      id: "sub-1",
    });
    expect(fire.run).toHaveBeenCalledTimes(1);
    expect(fire.run.mock.calls[0]![0]).toMatchObject({ id: "sub-1" });
    expect(fire.run.mock.calls[0]![1]).toMatchObject({ reason: "test_fire" });
    expect(answer).toMatchObject({ ok: true, outcome: { ok: true, runId: "run-1" } });
  });

  it("reports the runtime's refusal code and sentence in their own fields", async () => {
    workspaces.require.mockResolvedValue({ workspace: { id: "ws-1" } });
    fire.run.mockResolvedValue({ ok: false, code: "no_build", error: "Compile and accept first." });
    const answer = await payload(createFlowTriggersTestFireTool("/w", { agentId: "main" }), {
      id: "sub-1",
    });
    expect(answer).toMatchObject({
      ok: false,
      error: "no_build",
      message: "Compile and accept first.",
    });
  });

  it("refuses without an id, before any access check", async () => {
    const answer = await payload(createFlowTriggersTestFireTool("/w", { agentId: "main" }), {});
    expect(answer).toMatchObject({ ok: false, error: "id is required" });
    expect(workspaces.require).not.toHaveBeenCalled();
    expect(fire.run).not.toHaveBeenCalled();
  });

  /**
   * The flipped pin. `fire_api_unbound` guarded an argument `fireCompiledTrigger`
   * stopped taking in 17n, so it could only refuse a fire that would have
   * worked; it is gone. What remains is a boot error, not a per-call refusal:
   * the injected dependency is REQUIRED, so an unbound one is a wiring fault
   * that names itself rather than a silent no-op fire tool.
   */
  it("names the wiring fault when the fire dependency was never bound", async () => {
    bindFlowTriggerFire(undefined as any);
    workspaces.require.mockResolvedValue({ workspace: { id: "ws-1" } });
    const answer = await payload(createFlowTriggersTestFireTool("/w", { agentId: "main" }), {
      id: "sub-1",
    });
    expect(answer).toMatchObject({ ok: false, error: "flow_trigger_fire_unbound" });
    expect(fire.run).not.toHaveBeenCalled();
  });

  /**
   * The fire path requires MANAGE, not use: a test fire starts a real run.
   */
  it("requires manage on the subscription's workspace", async () => {
    workspaces.require.mockResolvedValue({ workspace: { id: "ws-1" } });
    await payload(createFlowTriggersTestFireTool("/w", { agentId: "main" }), { id: "sub-1" });
    expect(workspaces.require).toHaveBeenCalledWith("ws-1", expect.anything(), "manage");
  });
});
