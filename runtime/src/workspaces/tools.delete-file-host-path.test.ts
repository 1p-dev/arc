import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `workspace_delete_file` must not tell the agent where the instance keeps its
 * files.
 *
 * The 0.3.201 shakedown's N7: deleting a file that is not there answered
 *
 *     ENOENT: no such file or directory, lstat
 *     '/home/node/.openclaw/workspaces/projects/d8109a7a-.../missing.md'
 *
 * -- the absolute host path AND the project UUID, from an ordinary typo. The
 * 0.3.197 lane (22832161c) fixed this class on the write path and built
 * `workspaceFailureMessage` for it; `fda22d4df` closed `workspace_edit_file`'s
 * three branches the same way. The sibling delete tool was in neither, and its
 * catch-all still returned `(error as Error).message` verbatim -- the exact
 * shape that carried the host path in the first place.
 *
 * The reading is `not.toContain(workspaceRoot)` against a real temp directory,
 * which is what the workspace root actually is here, so the assertion could see
 * the leak if it were there. The recursive form shares the same catch, so both
 * halves of the tool are read.
 */

let workspaceRoot = "";
let basePath: string | undefined;

vi.mock("./access.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requireWorkspaceFileAccess: async (workspaceId: string) => ({
    workspace: { id: workspaceId, localPath: workspaceRoot },
    basePath,
    entitlement: "workspace" as const,
  }),
}));

const { createWorkspaceDeleteFileTool } = await import("./tools.js");

// The Testing project's real id from the shakedown, so a leak of the resolved
// path would carry a UUID this test can name.
const WORKSPACE_ID = "d8109a7a-21a3-4cf5-8804-9a915da9cff2";

async function deleteFile(params: Record<string, unknown>): Promise<string> {
  const result = await createWorkspaceDeleteFileTool({}).execute("call-1", {
    workspaceId: WORKSPACE_ID,
    ...params,
  });
  return JSON.stringify(result);
}

describe("workspace_delete_file failures name no host path", () => {
  beforeEach(() => {
    basePath = undefined;
    workspaceRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ws-delete-hostpath-")));
  });

  it("does not leak the host path or the workspace id when the file is missing", async () => {
    const text = await deleteFile({ path: "missing.md" });

    expect(text).toContain("workspace_delete_file_failed");
    expect(text).not.toContain(workspaceRoot);
    expect(text).not.toContain(WORKSPACE_ID);
    expect(text).not.toContain("lstat");
    // What the caller can actually act on: its own path, and the reason.
    expect(text).toContain("missing.md");
    expect(text).toContain("does not exist");
    expect(text).toContain("ENOENT");
  });

  it("does not leak it under a basePath either, where the leak carries the job path too", async () => {
    basePath = "jobs/lighthouse";
    fs.mkdirSync(path.join(workspaceRoot, basePath), { recursive: true });

    const text = await deleteFile({ path: "missing.md", basePath });

    expect(text).not.toContain(workspaceRoot);
    expect(text).not.toContain(WORKSPACE_ID);
    expect(text).toContain("missing.md");
  });

  it("does not leak it on the recursive form, which shares the same catch", async () => {
    const text = await deleteFile({ path: "missing-tree", recursive: true, confirm: "missing-tree" });

    expect(text).not.toContain(workspaceRoot);
    expect(text).not.toContain(WORKSPACE_ID);
    expect(text).toContain("missing-tree");
  });

  it("keeps the refusals that already named only the caller's path", async () => {
    // The control: a branch that was always clean, so a blanket rewrite of the
    // catch-all cannot be mistaken for this fix.
    fs.mkdirSync(path.join(workspaceRoot, "reports"));

    const text = await deleteFile({ path: "reports" });

    expect(text).toContain("is not a regular file");
    // The JSON envelope escapes the quotes around the confirm value.
    expect(text).toContain("recursive: true with confirm:");
    expect(text).toContain("reports");
    expect(text).not.toContain(workspaceRoot);
  });

  it("still deletes a file that is there, so the guard is not the whole tool", async () => {
    const file = path.join(workspaceRoot, "notes.md");
    fs.writeFileSync(file, "the lighthouse cuts the night\n");

    const text = await deleteFile({ path: "notes.md" });

    expect(text).toContain("File deleted: notes.md");
    expect(fs.existsSync(file)).toBe(false);
  });
});
