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
  createWorkspaceWriteFileTool,
} = await import("./tools.js");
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

  // INVERSION: a session with no project still has to name a workspace.
  it("still refuses without a workspaceId when the session has no project", async () => {
    const result = await write({ sessionKey: "agent:main:no-project" }, {});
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
    const context = { sessionKey: "agent:main:no-project" };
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
