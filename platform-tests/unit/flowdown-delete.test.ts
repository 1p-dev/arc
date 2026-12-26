/**
 * Deleting a flow (`flowdown/delete.ts`, `flowdown.deleteFlow`).
 *
 * The files are real: a temporary Workspace with flows on disk, removed through
 * the Workspace files layer's own tree delete. The flow listing, the run store,
 * the trigger registry and the project links are stubs, so each test can say
 * exactly which flows exist and what is running.
 *
 * Most of these are hostile: a delete takes a folder off the disk, so the
 * question is which folder, and every way the listing could name the wrong one
 * -- outside the Workspace, through a symlink, `flows/` itself, a folder that
 * holds another flow -- must refuse and leave the disk as it was.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const stubs = vi.hoisted(() => ({
  workspaceGet: vi.fn(),
  listFlows: vi.fn(),
  listRuns: vi.fn(),
  unregister: vi.fn(),
  retireBuilds: vi.fn(),
  deleteLinks: vi.fn(),
  forgetFlowVaultPrincipals: vi.fn(),
  invalidate: vi.fn(),
  emit: vi.fn(),
}));

vi.mock("../../runtime/src/workspaces/manager.js", () => ({ workspaceGet: stubs.workspaceGet }));
vi.mock("../../runtime/src/flowdown/list.js", () => ({ listFlows: stubs.listFlows }));
vi.mock("../../runtime/src/flowdown/store/runs.js", () => ({
  listRuns: stubs.listRuns,
  NON_TERMINAL_RUN_STATUSES: ["running", "suspended", "awaiting_child"],
}));
vi.mock("../../runtime/src/flowdown/store/trigger-registry.js", () => ({
  unregisterFlowTriggerStatesForFlow: stubs.unregister,
}));
vi.mock("../../runtime/src/flowdown/builds/registry.js", () => ({ retireFlowBuilds: stubs.retireBuilds }));
vi.mock("../../runtime/src/projects/store.js", () => ({
  deleteLinksForEntity: stubs.deleteLinks,
  flowProjectEntityId: (workspaceId: string, flowName: string) => `${workspaceId}::${flowName}`,
}));
vi.mock("../../runtime/src/flowdown/lib/resolver.js", () => ({ invalidateWorkspaceIndex: stubs.invalidate }));
vi.mock("../../runtime/src/infra/domain-events/publishers.js", () => ({ emitWorkspaceFilesUpdated: stubs.emit }));
vi.mock("../../runtime/src/vault/runtime.js", () => ({
  forgetFlowVaultPrincipals: stubs.forgetFlowVaultPrincipals,
}));

const { deleteFlow, FlowDeleteError } = await import("../../runtime/src/flowdown/delete.js");
const { ENGRAM_AGENT_ID } = await import("../../runtime/src/agents/policy/system-agents.js");

const WS = "11111111-1111-4111-8111-111111111111";
let root: string;
let workspaceDir: string;
let outside: string;

/** A flow on disk whose `# Flow:` header names it after its folder, as the listing would. */
function writeFlow(relativeDir: string, extra: Record<string, string> = {}): string {
  const dir = path.join(workspaceDir, relativeDir);
  fs.mkdirSync(dir, { recursive: true });
  const flowPath = path.join(dir, "FLOW.md");
  fs.writeFileSync(flowPath, `# Flow: ${path.basename(dir)}\n`);
  for (const [name, body] of Object.entries(extra)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), body);
  }
  return flowPath;
}

function listed(name: string, flowPath: string, triggers: unknown[] = []) {
  return { name, path: flowPath, workspaceId: WS, workspaceName: "Home", triggers };
}

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(FlowDeleteError);
    return (error as InstanceType<typeof FlowDeleteError>).code;
  }
  throw new Error("expected a refusal");
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "flow-delete-"));
  workspaceDir = path.join(root, "workspace");
  outside = path.join(root, "outside");
  fs.mkdirSync(path.join(workspaceDir, "flows"), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, "AGENTS.md"), "agents\n");
  stubs.workspaceGet.mockResolvedValue({ id: WS, localPath: workspaceDir, agentId: null, isDefault: false, name: "Home" });
  stubs.listRuns.mockReturnValue([]);
  stubs.unregister.mockReturnValue(2);
  stubs.retireBuilds.mockReturnValue(3);
  stubs.deleteLinks.mockReturnValue(1);
  stubs.forgetFlowVaultPrincipals.mockResolvedValue({ grantsRemoved: 0, bindingsRevoked: 0, requestsCancelled: 0 });
});

afterEach(() => {
  for (const stub of Object.values(stubs)) stub.mockReset();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("deleting a flow", () => {
  it("removes the flow's folder with its sidecars, then its triggers and project links, and leaves other flows", async () => {
    const invoice = writeFlow("flows/invoice-intake", { "bindings.json": "{}", "scripts/run.sh": "echo\n" });
    const other = writeFlow("flows/weekly-report");
    const triggers = [{ id: "t1", flowName: "invoice-intake", workspaceId: WS }];
    stubs.listFlows.mockResolvedValue([listed("invoice-intake", invoice, triggers), listed("weekly-report", other)]);

    const result = await deleteFlow({ workspaceId: WS, flowName: "invoice-intake" });

    expect(fs.existsSync(path.join(workspaceDir, "flows/invoice-intake"))).toBe(false);
    expect(fs.existsSync(other)).toBe(true);
    expect(fs.existsSync(path.join(workspaceDir, "AGENTS.md"))).toBe(true);
    expect(result).toEqual({
      workspaceId: WS,
      flowName: "invoice-intake",
      path: "flows/invoice-intake",
      entries: 3,
      triggersRemoved: 2,
      buildsRetired: 3,
      projectLinksRemoved: 1,
      warnings: [],
    });
    expect(stubs.listFlows).toHaveBeenCalledWith({ workspaceId: WS, includeUnregisteredTriggers: true });
    expect(stubs.unregister).toHaveBeenCalledWith({ workspaceId: WS, flowName: "invoice-intake", subscriptions: triggers });
    expect(stubs.retireBuilds).toHaveBeenCalledWith({ workspaceId: WS, flowName: "invoice-intake" });
    expect(stubs.deleteLinks).toHaveBeenCalledWith("flow", `${WS}::invoice-intake`);
    expect(stubs.forgetFlowVaultPrincipals).toHaveBeenCalledWith({ workspaceId: WS, flowName: "invoice-intake" });
    expect(stubs.invalidate).toHaveBeenCalledWith(WS);
    expect(stubs.emit).toHaveBeenCalledWith(WS, expect.objectContaining({ action: "delete", path: "flows/invoice-intake" }));
  });

  it("matches the flow by its listed name, never by a path the caller sends", async () => {
    const invoice = writeFlow("flows/invoice-intake");
    stubs.listFlows.mockResolvedValue([listed("invoice-intake", invoice)]);

    for (const flowName of ["../AGENTS.md", "flows/invoice-intake", "/etc", "invoice-intake/.."]) {
      expect(await refusal(deleteFlow({ workspaceId: WS, flowName }))).toBe("flow_not_found");
    }
    expect(fs.existsSync(invoice)).toBe(true);
    expect(fs.existsSync(path.join(workspaceDir, "AGENTS.md"))).toBe(true);
  });

  it("refuses a name two flows share", async () => {
    const a = writeFlow("flows/a");
    const b = writeFlow("flows/b");
    stubs.listFlows.mockResolvedValue([listed("same", a), listed("same", b)]);
    expect(await refusal(deleteFlow({ workspaceId: WS, flowName: "same" }))).toBe("flow_name_ambiguous");
    expect(fs.existsSync(a) && fs.existsSync(b)).toBe(true);
  });

  it("never deletes flows/ itself for a FLOW.md lying directly in it", async () => {
    const loose = path.join(workspaceDir, "flows", "FLOW.md");
    fs.writeFileSync(loose, "# Flow: loose\n");
    const sibling = writeFlow("flows/kept");
    stubs.listFlows.mockResolvedValue([listed("loose", loose), listed("kept", sibling)]);
    expect(await refusal(deleteFlow({ workspaceId: WS, flowName: "loose" }))).toBe("flow_folder_not_deletable");
    expect(fs.existsSync(loose) && fs.existsSync(sibling)).toBe(true);
  });

  it("refuses a listed path outside the Workspace, or one that climbs out of flows/", async () => {
    const away = path.join(outside, "flows", "escape");
    fs.mkdirSync(away, { recursive: true });
    fs.writeFileSync(path.join(away, "FLOW.md"), "# Flow: escape\n");
    const climbing = path.join(workspaceDir, "flows", "..", "notes", "FLOW.md");
    fs.mkdirSync(path.dirname(climbing), { recursive: true });
    fs.writeFileSync(climbing, "# Flow: climb\n");
    stubs.listFlows.mockResolvedValue([listed("escape", path.join(away, "FLOW.md")), listed("climb", climbing)]);

    expect(await refusal(deleteFlow({ workspaceId: WS, flowName: "escape" }))).toBe("flow_folder_not_deletable");
    expect(await refusal(deleteFlow({ workspaceId: WS, flowName: "climb" }))).toBe("flow_folder_not_deletable");
    expect(fs.existsSync(path.join(away, "FLOW.md"))).toBe(true);
    expect(fs.existsSync(path.join(workspaceDir, "notes", "FLOW.md"))).toBe(true);
  });

  it("does not follow a symlinked flow folder out of the Workspace, and changes nothing else", async () => {
    const target = path.join(outside, "linked-flow");
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, "FLOW.md"), "# Flow: linked\n");
    fs.writeFileSync(path.join(target, "keep.txt"), "mine\n");
    fs.symlinkSync(target, path.join(workspaceDir, "flows", "linked"), "dir");
    stubs.listFlows.mockResolvedValue([listed("linked", path.join(workspaceDir, "flows", "linked", "FLOW.md"))]);

    await expect(deleteFlow({ workspaceId: WS, flowName: "linked" })).rejects.toThrow();
    expect(fs.existsSync(path.join(target, "keep.txt"))).toBe(true);
    expect(fs.existsSync(path.join(target, "FLOW.md"))).toBe(true);
    expect(stubs.unregister).not.toHaveBeenCalled();
    expect(stubs.retireBuilds).not.toHaveBeenCalled();
    expect(stubs.deleteLinks).not.toHaveBeenCalled();
    expect(stubs.forgetFlowVaultPrincipals).not.toHaveBeenCalled();
  });

  it("refuses a folder that holds another flow, and deletes the inner one on its own", async () => {
    const parent = writeFlow("flows/parent");
    const child = writeFlow("flows/parent/child");
    stubs.listFlows.mockResolvedValue([listed("parent", parent), listed("child", child)]);

    expect(await refusal(deleteFlow({ workspaceId: WS, flowName: "parent" }))).toBe("flow_folder_holds_other_flows");
    expect(fs.existsSync(parent) && fs.existsSync(child)).toBe(true);

    await deleteFlow({ workspaceId: WS, flowName: "child" });
    expect(fs.existsSync(child)).toBe(false);
    expect(fs.existsSync(parent)).toBe(true);
  });

  it("refuses while a run is live, and changes nothing", async () => {
    const invoice = writeFlow("flows/invoice-intake");
    stubs.listFlows.mockResolvedValue([listed("invoice-intake", invoice)]);
    stubs.listRuns.mockReturnValue([{ id: "run-1", status: "suspended" }]);

    expect(await refusal(deleteFlow({ workspaceId: WS, flowName: "invoice-intake" }))).toBe("flow_running");
    expect(stubs.listRuns).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: WS, flowName: "invoice-intake", status: ["running", "suspended", "awaiting_child"] }),
    );
    expect(fs.existsSync(invoice)).toBe(true);
    expect(stubs.unregister).not.toHaveBeenCalled();
    expect(stubs.forgetFlowVaultPrincipals).not.toHaveBeenCalled();
  });

  it("leaves Engram's workspace alone, and answers for a workspace that does not exist", async () => {
    const invoice = writeFlow("flows/invoice-intake");
    stubs.listFlows.mockResolvedValue([listed("invoice-intake", invoice)]);
    stubs.workspaceGet.mockResolvedValueOnce({ id: WS, localPath: workspaceDir, agentId: ENGRAM_AGENT_ID });
    expect(await refusal(deleteFlow({ workspaceId: WS, flowName: "invoice-intake" }))).toBe("protected_system_agent");
    expect(fs.existsSync(invoice)).toBe(true);

    stubs.workspaceGet.mockResolvedValueOnce(null);
    expect(await refusal(deleteFlow({ workspaceId: "nope", flowName: "invoice-intake" }))).toBe("workspace_not_found");
  });

  it("reports cleanup that fails after the folder went, rather than failing a delete that happened", async () => {
    const invoice = writeFlow("flows/invoice-intake");
    stubs.listFlows.mockResolvedValue([listed("invoice-intake", invoice)]);
    stubs.unregister.mockImplementation(() => {
      throw new Error("database is locked");
    });

    const result = await deleteFlow({ workspaceId: WS, flowName: "invoice-intake" });
    expect(fs.existsSync(invoice)).toBe(false);
    expect(result.warnings).toEqual(["triggers: database is locked"]);
    expect(stubs.deleteLinks).toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")("reads a backslash as part of a folder name, never as a separator", async () => {
    // `flows/\.` would be `flows/.` -- flows/ itself -- if split on the backslash.
    const dotDir = path.join(workspaceDir, "flows", "\\.");
    fs.mkdirSync(dotDir);
    fs.writeFileSync(path.join(dotDir, "FLOW.md"), "# Flow: dot\n");
    // `flows/foo\bar` must not be read as `flows/foo/bar`, another flow's folder.
    const sibling = writeFlow("flows/foo/bar");
    const tricky = path.join(workspaceDir, "flows", "foo\\bar");
    fs.mkdirSync(tricky);
    fs.writeFileSync(path.join(tricky, "FLOW.md"), "# Flow: tricky\n");
    stubs.listFlows.mockResolvedValue([
      listed("dot", path.join(dotDir, "FLOW.md")),
      listed("bar", sibling),
      listed("tricky", path.join(tricky, "FLOW.md")),
    ]);

    expect(await refusal(deleteFlow({ workspaceId: WS, flowName: "dot" }))).toBe("flow_folder_not_deletable");
    expect(await refusal(deleteFlow({ workspaceId: WS, flowName: "tricky" }))).toBe("flow_folder_not_deletable");
    expect(fs.existsSync(sibling)).toBe(true);
    expect(fs.existsSync(path.join(dotDir, "FLOW.md"))).toBe(true);
    expect(fs.readdirSync(path.join(workspaceDir, "flows")).toSorted()).toEqual(["\\.", "foo", "foo\\bar"].toSorted());
  });

  it("finds a FLOW.md the listing skips (a dot-folder, scripts/, a nameless one) before deleting its parent", async () => {
    for (const hidden of ["flows/a/.draft", "flows/b/scripts/x"]) {
      const parent = writeFlow(hidden.split("/").slice(0, 2).join("/"));
      fs.mkdirSync(path.join(workspaceDir, hidden), { recursive: true });
      fs.writeFileSync(path.join(workspaceDir, hidden, "FLOW.md"), "no header\n");
      stubs.listFlows.mockResolvedValue([listed(path.basename(path.dirname(parent)), parent)]);
      expect(await refusal(deleteFlow({ workspaceId: WS, flowName: path.basename(path.dirname(parent)) })))
        .toBe("flow_folder_holds_other_flows");
      expect(fs.existsSync(path.join(workspaceDir, hidden, "FLOW.md"))).toBe(true);
    }
  });

  it("asks again at the moment of deleting: a run that started, or a FLOW.md that changed, stops it", async () => {
    const invoice = writeFlow("flows/invoice-intake");
    stubs.listFlows.mockResolvedValue([listed("invoice-intake", invoice)]);

    stubs.listRuns.mockReturnValueOnce([]).mockReturnValueOnce([{ id: "run-1", status: "running" }]);
    expect(await refusal(deleteFlow({ workspaceId: WS, flowName: "invoice-intake" }))).toBe("flow_running");
    expect(fs.existsSync(invoice)).toBe(true);

    stubs.listRuns.mockReset().mockImplementationOnce(() => {
      fs.writeFileSync(invoice, "# Flow: renamed\n");
      return [];
    }).mockReturnValue([]);
    expect(await refusal(deleteFlow({ workspaceId: WS, flowName: "invoice-intake" }))).toBe("flow_changed");
    expect(fs.existsSync(invoice)).toBe(true);
    expect(stubs.unregister).not.toHaveBeenCalled();
    expect(stubs.forgetFlowVaultPrincipals).not.toHaveBeenCalled();
  });

  it("can delete a flow the listing could not parse, which it names after its folder", async () => {
    const broken = writeFlow("flows/broken");
    fs.writeFileSync(broken, "not a flow at all\n");
    stubs.listFlows.mockResolvedValue([{ ...listed("broken", broken), parseError: "No # Flow: header" }]);
    await deleteFlow({ workspaceId: WS, flowName: "broken" });
    expect(fs.existsSync(path.join(workspaceDir, "flows/broken"))).toBe(false);
  });

  it("stops deleting a broken flow that became another flow at the last moment", async () => {
    const broken = writeFlow("flows/broken");
    fs.writeFileSync(broken, "not a flow at all\n");
    stubs.listFlows.mockResolvedValue([{ ...listed("broken", broken), parseError: "No # Flow: header" }]);
    stubs.listRuns.mockImplementationOnce(() => {
      fs.writeFileSync(broken, "# Flow: payroll\n");
      return [];
    }).mockReturnValue([]);
    expect(await refusal(deleteFlow({ workspaceId: WS, flowName: "broken" }))).toBe("flow_changed");
    expect(fs.existsSync(broken)).toBe(true);
  });
});
