/**
 * Characterisation pins for `list_flows`, which had NO test: neither the tool,
 * the factory nor its schema was named anywhere.
 *
 * Chunk 17, lane 17B, series 17B-f. Written green against
 * `plugin/src/tools/flow-admin.ts`, then repointed with it at
 * `easyclaw/src/agents/tools/flowdown/flow-admin.ts`.
 *
 * It is read-only, so the thing worth pinning is the ACCESS BOUNDARY: the tool
 * lists flows across every workspace, and the only thing stopping an agent
 * seeing another agent's flows is the double filter -- the listFlows query is
 * narrowed by workspace, and the results are then intersected with the
 * workspaces this caller can actually reach. Either half alone would leak.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const listFlows = vi.hoisted(() => vi.fn());
const requireWorkspaceAccess = vi.hoisted(() => vi.fn());
const listAccessibleWorkspaces = vi.hoisted(() => vi.fn());

vi.mock("../../easyclaw/src/flowdown/list.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../easyclaw/src/flowdown/list.js")>()),
  listFlows,
}));
vi.mock("../../easyclaw/src/workspaces/access.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../easyclaw/src/workspaces/access.js")>()),
  requireWorkspaceAccess,
  listAccessibleWorkspaces,
}));

import {
  createListFlowsTool,
  ListFlowsInput,
} from "../../easyclaw/src/agents/tools/flowdown/flow-admin.js";

const flow = (name: string, workspaceId: string) => ({
  name,
  description: `${name} does a thing`,
  shape: "state-machine",
  path: `/ws/${workspaceId}/flows/${name}/FLOW.md`,
  workspaceId,
  workspaceName: workspaceId,
  stepCount: 2,
  steps: [],
  triggers: [],
  unregisteredTriggerCount: 1,
  modifiedAt: 0,
});

async function run(params: Record<string, unknown> = {}) {
  const res = (await createListFlowsTool({}).execute("call", params)) as {
    content: { text: string }[];
  };
  return JSON.parse(res.content[0].text);
}

beforeEach(() => {
  listFlows.mockReset();
  requireWorkspaceAccess.mockReset();
  listAccessibleWorkspaces.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("list_flows: the tool's advertised identity", () => {
  it("keeps its name, label and optional-only schema", () => {
    const tool = createListFlowsTool({});
    expect(tool.name).toBe("list_flows");
    expect(tool.label).toBe("List flows");
    expect(ListFlowsInput).not.toHaveProperty("required");
    expect(Object.keys(ListFlowsInput.properties)).toEqual(["workspaceId"]);
  });

  it("still says it is read-only and names the v2 lifecycle", () => {
    expect(createListFlowsTool({}).description).toBe(
      "Enumerate Flowdown source files across workspaces. Read-only. Flow execution uses the v2 compile/accept/run lifecycle.",
    );
  });
});

describe("list_flows: the access boundary", () => {
  it("lists every accessible workspace's flows when none is named", async () => {
    listAccessibleWorkspaces.mockResolvedValue([
      { workspace: { id: "ws-1" } },
      { workspace: { id: "ws-2" } },
    ]);
    listFlows.mockResolvedValue([flow("a", "ws-1"), flow("b", "ws-2")]);
    const result = await run();
    expect(result.count).toBe(2);
    expect(listFlows).toHaveBeenCalledWith({ workspaceId: undefined });
    expect(requireWorkspaceAccess).not.toHaveBeenCalled();
  });

  /**
   * THE HALF THAT MATTERS. `listFlows` is asked for one workspace, but its
   * answer is still intersected with the caller's reachable set -- so a row
   * from a workspace the caller cannot reach is dropped even if the query
   * returned it.
   */
  it("drops a flow from a workspace the caller cannot reach", async () => {
    listAccessibleWorkspaces.mockResolvedValue([{ workspace: { id: "ws-1" } }]);
    listFlows.mockResolvedValue([flow("mine", "ws-1"), flow("theirs", "ws-2")]);
    const result = await run();
    expect(result.count).toBe(1);
    expect(result.flows[0].name).toBe("mine");
  });

  it("requires use access on an explicitly named workspace", async () => {
    requireWorkspaceAccess.mockResolvedValue({ workspace: { id: "ws-1" } });
    listFlows.mockResolvedValue([flow("a", "ws-1")]);
    await run({ workspaceId: "ws-1" });
    expect(requireWorkspaceAccess).toHaveBeenCalledWith("ws-1", {}, "use");
    expect(listFlows).toHaveBeenCalledWith({ workspaceId: "ws-1" });
    // The accessible-set query is skipped: the one workspace IS the set.
    expect(listAccessibleWorkspaces).not.toHaveBeenCalled();
  });

  it("reports a refused workspace as list_failed rather than an empty list", async () => {
    requireWorkspaceAccess.mockRejectedValue(new Error("workspace_access_denied"));
    expect(await run({ workspaceId: "ws-other" })).toMatchObject({
      error: "list_failed",
      message: "workspace_access_denied",
    });
  });

  it("resolves through the access answer, so a slug reaches the real id", async () => {
    requireWorkspaceAccess.mockResolvedValue({ workspace: { id: "ws-real" } });
    listFlows.mockResolvedValue([flow("a", "ws-real")]);
    expect((await run({ workspaceId: "my-slug" })).count).toBe(1);
    expect(listFlows).toHaveBeenCalledWith({ workspaceId: "ws-real" });
  });

  it("treats a blank workspaceId as absent", async () => {
    listAccessibleWorkspaces.mockResolvedValue([{ workspace: { id: "ws-1" } }]);
    listFlows.mockResolvedValue([]);
    await run({ workspaceId: "   " });
    expect(requireWorkspaceAccess).not.toHaveBeenCalled();
    expect(listFlows).toHaveBeenCalledWith({ workspaceId: undefined });
  });
});

describe("list_flows: the slimmed row an agent reads", () => {
  it("carries the fields an agent needs and drops the rest", async () => {
    listAccessibleWorkspaces.mockResolvedValue([{ workspace: { id: "ws-1" } }]);
    listFlows.mockResolvedValue([flow("a", "ws-1")]);
    const [row] = (await run()).flows;
    expect(Object.keys(row).toSorted()).toEqual([
      "declaredTriggerCount",
      "description",
      "name",
      "path",
      "stepCount",
      "workspaceId",
      "workspaceName",
    ]);
    // Renamed on the way out: the count is of triggers DECLARED but not
    // registered, which is what an author is being told about.
    expect(row.declaredTriggerCount).toBe(1);
  });

  it("surfaces a parse error only when there is one", async () => {
    listAccessibleWorkspaces.mockResolvedValue([{ workspace: { id: "ws-1" } }]);
    listFlows.mockResolvedValue([{ ...flow("broken", "ws-1"), parseError: "bad heading" }]);
    expect((await run()).flows[0].parseError).toBe("bad heading");
  });
});
