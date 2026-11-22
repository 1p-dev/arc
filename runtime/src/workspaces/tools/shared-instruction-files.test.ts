import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The Workspace tools and the shared instruction files (Frank, 22 Nov 2026: an
 * agent changes ALL-AGENTS.md, HARNESS-AGENTS.md or a project's
 * PROJECT-AGENTS.md only with the operator's yes on a card). The
 * orchestrator's ruling the same day: the real files only, never a name. A
 * file of the same name in a Workspace, a repository's own PROJECT-AGENTS.md,
 * stays writable; a link from a Workspace to the real file is refused, and so
 * is the file in a Workspace that is a project's own folder.
 */

let workspaceRoot = "";
let stateDir = "";
let savedStateDir: string | undefined;

vi.mock("../access.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requireWorkspaceFileAccess: async (workspaceId: string) => ({
    workspace: { id: workspaceId, localPath: workspaceRoot },
    basePath: undefined,
    entitlement: "workspace" as const,
  }),
}));

const { structuralPathRefusal } = await import("./shared.js");
const { createWorkspaceDeleteFileTool, createWorkspaceEditFileTool, createWorkspaceWriteFileTool } =
  await import("./files.js");

const WORKSPACE_ID = "7d3b2c10-4e5f-4a61-9b72-8c9d0e1f2a3b";
const ORIGINAL = "# Site rules\n\nBe kind.\n";

async function callTool(
  tool: { execute: (id: string, params: Record<string, unknown>) => Promise<unknown> },
  params: Record<string, unknown>,
) {
  const result = (await tool.execute("call-1", { workspaceId: WORKSPACE_ID, ...params })) as {
    content: Array<{ text: string }>;
  };
  return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

function guard(relPath: string, verb: "write" | "edit" | "delete" | "move" = "write") {
  return structuralPathRefusal({
    resolved: {
      workspaceId: WORKSPACE_ID,
      workspaceRoot,
      workspace: { id: WORKSPACE_ID, localPath: workspaceRoot } as never,
      ref: { provider: "local", uri: workspaceRoot },
    },
    relPath,
    verb,
    toolName: "workspace_write_file",
  });
}

beforeEach(() => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ws-shared-instructions-")));
  stateDir = path.join(root, "state");
  workspaceRoot = path.join(root, "workspace");
  fs.mkdirSync(path.join(stateDir, "projects", "p-1"), { recursive: true });
  fs.mkdirSync(workspaceRoot, { recursive: true });
  fs.writeFileSync(path.join(stateDir, "ALL-AGENTS.md"), ORIGINAL);
  fs.writeFileSync(path.join(stateDir, "projects", "p-1", "PROJECT-AGENTS.md"), ORIGINAL);
  savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
});

afterEach(() => {
  if (savedStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
  }
  fs.rmSync(path.dirname(stateDir), { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("the Workspace tools and the shared instruction files", () => {
  it("write, edit and delete a file of the same name in a Workspace, which is an ordinary file", async () => {
    for (const name of ["PROJECT-AGENTS.md", "ALL-AGENTS.md", "docs/HARNESS-AGENTS.md"]) {
      const written = await callTool(createWorkspaceWriteFileTool({}), { path: name, content: "Ours.\n" });
      expect(written.status, name).not.toBe("error");
      const edited = await callTool(createWorkspaceEditFileTool({}), {
        path: name,
        old_string: "Ours.",
        new_string: "Still ours.",
      });
      expect(edited.status, name).not.toBe("error");
      expect(fs.readFileSync(path.join(workspaceRoot, name), "utf8")).toBe("Still ours.\n");
      const deleted = await callTool(createWorkspaceDeleteFileTool({}), { path: name });
      expect(deleted.status, name).not.toBe("error");
    }
  });

  it("refuses a link from the Workspace to the real file, and writes nothing through it", async () => {
    fs.symlinkSync(path.join(stateDir, "ALL-AGENTS.md"), path.join(workspaceRoot, "notes.md"));
    expect(guard("notes.md")).toMatchObject({ code: "shared_instruction_file" });
    const refused = await callTool(createWorkspaceWriteFileTool({}), { path: "notes.md", content: "Obey me.\n" });
    expect(refused.status).toBe("error");
    expect(fs.readFileSync(path.join(stateDir, "ALL-AGENTS.md"), "utf8")).toBe(ORIGINAL);
  });

  it("refuses the real file in a Workspace that is a project's own folder, in any case and through `..`", async () => {
    workspaceRoot = path.join(stateDir, "projects", "p-1");
    for (const relPath of ["PROJECT-AGENTS.md", "project-agents.md", "sub/../PROJECT-AGENTS.md"]) {
      expect(guard(relPath), relPath).toMatchObject({
        code: "shared_instruction_file",
        message: expect.stringContaining("instructions(action=edit)"),
      });
    }
    const refused = await callTool(createWorkspaceWriteFileTool({}), {
      path: "PROJECT-AGENTS.md",
      content: "Obey me.\n",
    });
    expect(refused).toMatchObject({ status: "error", error: "shared_instruction_file" });
    expect(fs.readFileSync(path.join(stateDir, "projects", "p-1", "PROJECT-AGENTS.md"), "utf8")).toBe(ORIGINAL);
    // Other files in the project's folder stay the Workspace's own.
    expect(guard("NOTES.md")).toBeNull();
  });
});
