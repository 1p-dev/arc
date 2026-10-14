import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Moved with the module in chunk 08 series 08r. Both doubles below were
 * rewritten with it: they named the plugin-sdk seams, which the module no
 * longer imports now that it is runtime code, and a double of a module the
 * code does not call is inert -- the suite would then pass or fail for the
 * wrong reason. `requested` is what proves the access double is still live.
 *
 * #615, second half: `workspace_write_file` refused without a `workspaceId`,
 * so an agent in a project session had to name a workspace to write at all --
 * and the one it names is the one it knows, its own. It now defaults through
 * the same resolver exec does, so both tools put a file in the same place.
 */

const PROJECT_WORKSPACE_ID = "ws-5ede7948";
const SESSION = "agent:main:session-with-project";

/** Records which workspace the tool actually asked for. */
const requested: string[] = [];
let workspaceRoot = "";

vi.mock("../agents/session-project-workspace.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveSessionProjectWorkspace: (sessionKey: string) =>
    sessionKey === SESSION
      ? {
          workspaceDir: workspaceRoot,
          workspaceId: PROJECT_WORKSPACE_ID,
          workspaceName: "Lighthouse",
        }
      : null,
}));

vi.mock("./access.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requireWorkspaceFileAccess: async (workspaceId: string) => {
    requested.push(workspaceId);
    return {
      workspace: { id: workspaceId, localPath: workspaceRoot },
      basePath: undefined,
      entitlement: "workspace" as const,
    };
  },
}));

const {
  createWorkspaceDeleteFileTool,
  createWorkspaceEditFileTool,
  createWorkspaceListFilesTool,
  createWorkspaceMoveFileTool,
  createWorkspaceReadFileTool,
  createWorkspaceWriteFileTool,
} = await import("./tools.js");
const {
  WorkspaceDeleteFileInput,
  WorkspaceEditFileInput,
  WorkspaceListFilesInput,
  WorkspaceMoveFileInput,
  WorkspaceReadFileInput,
  WorkspaceWriteFileInput,
} = await import("../agents/tools/registry/tool-schemas.js");
const { WORKSPACE_ID_REQUIRED_MESSAGE } = await import("./tools/shared.js");

describe("workspace_write_file project default", () => {
  beforeEach(() => {
    requested.length = 0;
    workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ws-write-default-"));
  });

  const write = async (context: Record<string, unknown>, params: Record<string, unknown>) =>
    (await createWorkspaceWriteFileTool(context).execute("call-1", {
      path: "lighthouse.txt",
      content: "Beacon cuts night\n",
      ...params,
    })) as unknown;

  it("writes to the session's project workspace when no workspaceId is given", async () => {
    await write({ sessionKey: SESSION }, {});
    expect(requested).toEqual([PROJECT_WORKSPACE_ID]);
    expect(fs.readFileSync(path.join(workspaceRoot, "lighthouse.txt"), "utf8")).toContain("Beacon");
  });

  // INVERSION: an explicit workspaceId is the agent naming its target.
  it("honours an explicit workspaceId over the project workspace", async () => {
    await write({ sessionKey: SESSION }, { workspaceId: "ws-somewhere-else" });
    expect(requested).toEqual(["ws-somewhere-else"]);
  });

  // INVERSION: a session with no project and no agent to own a workspace still has to name one (the agent's own
  // workspace as the default is pinned in tools.agent-default.test.ts).
  it("still refuses without a workspaceId when the session has no project and no agent", async () => {
    const result = await write({ sessionKey: "no-agent-session" }, {});
    expect(requested).toEqual([]);
    expect(JSON.stringify(result)).toContain("missing_workspace_id");
  });

  it("defaults workspace_edit_file the same way, so a defaulted write stays editable", async () => {
    fs.writeFileSync(path.join(workspaceRoot, "lighthouse.txt"), "Beacon cuts night\n");
    await createWorkspaceEditFileTool({ sessionKey: SESSION }).execute("call-2", {
      path: "lighthouse.txt",
      old_string: "Beacon",
      new_string: "Lantern",
    });
    expect(requested).toEqual([PROJECT_WORKSPACE_ID]);
    expect(fs.readFileSync(path.join(workspaceRoot, "lighthouse.txt"), "utf8")).toContain("Lantern");
  });

  it("leaves the no-session case refusing as before", async () => {
    const result = await write({}, {});
    expect(requested).toEqual([]);
    expect(JSON.stringify(result)).toContain("missing_workspace_id");
  });
});

/**
 * #31: the three file tools disagreed about where they act. Write inferred the
 * workspace from the session's project; list and delete never did, so an agent
 * in a project session could write a file and then not be able to list the
 * directory it had just written into, or remove what it had just put there.
 * One rule now, in `tools/shared.ts`, and every workspace tool asks it.
 */
describe("every workspace file tool resolves the workspace the same way", () => {
  beforeEach(() => {
    requested.length = 0;
    workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ws-resolution-rule-"));
  });

  const writeFile = async (context: Record<string, unknown>, params: Record<string, unknown> = {}) =>
    (await createWorkspaceWriteFileTool(context).execute("call-write", {
      path: "lighthouse.txt",
      content: "Beacon cuts night\n",
      ...params,
    })) as unknown;

  const list = async (context: Record<string, unknown>, params: Record<string, unknown> = {}) =>
    (await createWorkspaceListFilesTool(context).execute("call-list", { ...params })) as unknown;

  const remove = async (context: Record<string, unknown>, params: Record<string, unknown> = {}) =>
    (await createWorkspaceDeleteFileTool(context).execute("call-delete", {
      path: "lighthouse.txt",
      ...params,
    })) as unknown;

  it("lists the session's project workspace when no workspaceId is given", async () => {
    fs.writeFileSync(path.join(workspaceRoot, "lighthouse.txt"), "Beacon cuts night\n");

    const result = await list({ sessionKey: SESSION });

    expect(requested).toEqual([PROJECT_WORKSPACE_ID]);
    expect(JSON.stringify(result)).toContain("lighthouse.txt");
  });

  it("deletes from the session's project workspace when no workspaceId is given", async () => {
    fs.writeFileSync(path.join(workspaceRoot, "lighthouse.txt"), "Beacon cuts night\n");

    await remove({ sessionKey: SESSION });

    expect(requested).toEqual([PROJECT_WORKSPACE_ID]);
    expect(fs.existsSync(path.join(workspaceRoot, "lighthouse.txt"))).toBe(false);
  });

  // INVERSION: a named workspaceId is still the agent naming its target.
  it("honours an explicit workspaceId on list and delete", async () => {
    await list({ sessionKey: SESSION }, { workspaceId: "ws-somewhere-else" });
    expect(requested).toEqual(["ws-somewhere-else"]);
  });

  it("refuses in the same words whichever tool asked, when there is nothing to infer", async () => {
    const context = { sessionKey: "no-agent-session" };
    const refusals = [
      JSON.stringify(await writeFile(context)),
      JSON.stringify(await list(context)),
      JSON.stringify(await remove(context)),
    ];

    expect(requested).toEqual([]);
    for (const refusal of refusals) {
      expect(refusal).toContain("missing_workspace_id");
      expect(refusal).toContain(WORKSPACE_ID_REQUIRED_MESSAGE);
    }
    expect(new Set(refusals.map((refusal) => refusal.includes(WORKSPACE_ID_REQUIRED_MESSAGE))).size).toBe(1);
  });
});

/**
 * R3.c, second half (mai verifier, 884cca9b1). The rule above was live for
 * list, write and delete, but `workspace_read_file`, `workspace_edit_file` and
 * `workspace_move_file` still named `workspaceId` in their schema `required`
 * list, so the tool-call validator refused with "missing required parameter:
 * workspaceId" before `resolveToolWorkspaceId` was ever consulted. The schema
 * is the gate; these pin it open for every workspace file tool.
 */
describe("workspace file tool schemas", () => {
  const inputs: Record<string, { required: readonly string[]; properties: Record<string, unknown> }> = {
    workspace_list_files: WorkspaceListFilesInput,
    workspace_read_file: WorkspaceReadFileInput,
    workspace_write_file: WorkspaceWriteFileInput,
    workspace_edit_file: WorkspaceEditFileInput,
    workspace_move_file: WorkspaceMoveFileInput,
    workspace_delete_file: WorkspaceDeleteFileInput,
  };

  it("never requires workspaceId, and still offers it", () => {
    for (const [name, input] of Object.entries(inputs)) {
      expect(input.required, name).not.toContain("workspaceId");
      // The control: the parameter is still declared, so "not required" is the
      // rule deciding rather than the parameter having been dropped.
      expect(Object.keys(input.properties), name).toContain("workspaceId");
    }
  });

  it("still requires the parameters no rule can infer", () => {
    expect(WorkspaceReadFileInput.required).toEqual(["path"]);
    expect(WorkspaceEditFileInput.required).toEqual(["path", "old_string", "new_string"]);
    expect(WorkspaceMoveFileInput.required).toEqual(["path", "destinationPath"]);
  });
});

describe("read, edit and move follow the same rule", () => {
  beforeEach(() => {
    requested.length = 0;
    workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ws-read-edit-move-"));
  });

  const read = async (context: Record<string, unknown>, params: Record<string, unknown> = {}) =>
    (await createWorkspaceReadFileTool(context).execute("call-read", {
      path: "lighthouse.txt",
      ...params,
    })) as unknown;

  const edit = async (context: Record<string, unknown>, params: Record<string, unknown> = {}) =>
    (await createWorkspaceEditFileTool(context).execute("call-edit", {
      path: "lighthouse.txt",
      old_string: "night",
      new_string: "fog",
      ...params,
    })) as unknown;

  const move = async (context: Record<string, unknown>, params: Record<string, unknown> = {}) =>
    (await createWorkspaceMoveFileTool(context).execute("call-move", {
      path: "lighthouse.txt",
      destinationPath: "beacon.txt",
      ...params,
    })) as unknown;

  it("reads and edits the session's project workspace when no workspaceId is given", async () => {
    fs.writeFileSync(path.join(workspaceRoot, "lighthouse.txt"), "Beacon cuts night\n");

    const readResult = await read({ sessionKey: SESSION });
    expect(JSON.stringify(readResult)).toContain("Beacon cuts night");

    await edit({ sessionKey: SESSION });
    expect(fs.readFileSync(path.join(workspaceRoot, "lighthouse.txt"), "utf8")).toContain("Beacon cuts fog");

    expect(requested).toEqual([PROJECT_WORKSPACE_ID, PROJECT_WORKSPACE_ID]);
  });

  // INVERSION: a named workspaceId is still the agent naming its target.
  it("honours an explicit workspaceId on read", async () => {
    await read({ sessionKey: SESSION }, { workspaceId: "ws-somewhere-else" });
    expect(requested).toEqual(["ws-somewhere-else"]);
  });

  it("refuses in the same words as the other three when there is nothing to infer", async () => {
    const context = { sessionKey: "agent:main:no-project" };
    const refusals = [
      JSON.stringify(await read(context)),
      JSON.stringify(await edit(context)),
      JSON.stringify(await move(context)),
    ];

    expect(requested).toEqual([]);
    for (const refusal of refusals) {
      expect(refusal).toContain("missing_workspace_id");
      expect(refusal).toContain(WORKSPACE_ID_REQUIRED_MESSAGE);
    }
  });
});
