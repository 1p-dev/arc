import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `workspace_edit_file` must not tell the agent where the instance keeps its
 * files.
 *
 * The 0.3.198 shakedown's 14.2: an ordinary typo in `old_string` answered
 * `old_string not found in 'notes.md' (resolved base:
 * /home/node/.openclaw/workspaces/projects/<uuid>)`. Its own `not_unique`
 * sibling names nothing but the relative path, so the tool leaked on one branch
 * and not the other. The 0.3.197 lane fixed the same class on the write path
 * (22832161c) and this branch was not in it.
 *
 * The reading is `not.toContain(workspaceRoot)` against a real temp directory,
 * which is what the resolved base actually is here, so the assertion could see
 * the leak if it were there. The `not_unique` branch is the control that was
 * always clean.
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

const { createWorkspaceEditFileTool } = await import("./tools.js");

const WORKSPACE_ID = "6288bb42-08c8-4888-831d-f2bd9904dad6";

async function edit(params: Record<string, unknown>): Promise<string> {
  const result = await createWorkspaceEditFileTool({}).execute("call-1", {
    workspaceId: WORKSPACE_ID,
    ...params,
  });
  return JSON.stringify(result);
}

describe("workspace_edit_file failures name no host path", () => {
  beforeEach(() => {
    basePath = undefined;
    workspaceRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ws-edit-hostpath-")));
  });

  it("does not leak the resolved base when old_string is not found", async () => {
    fs.writeFileSync(path.join(workspaceRoot, "notes.md"), "the lighthouse cuts the night\n");

    const text = await edit({ path: "notes.md", old_string: "beacon", new_string: "lantern" });

    expect(text).toContain("not_found");
    expect(text).toContain("old_string not found in 'notes.md'");
    expect(text).not.toContain(workspaceRoot);
    expect(text).not.toContain("resolved base");
    // The advice that made the host path look useful survives without it.
    expect(text).toContain("basePath");
  });

  it("names the basePath the caller gave instead, when there is one", async () => {
    basePath = "jobs/lighthouse";
    fs.mkdirSync(path.join(workspaceRoot, basePath), { recursive: true });
    fs.writeFileSync(path.join(workspaceRoot, basePath, "notes.md"), "the lighthouse cuts the night\n");

    const text = await edit({ path: "notes.md", basePath, old_string: "beacon", new_string: "lantern" });

    expect(text).toContain("under basePath 'jobs/lighthouse'");
    expect(text).not.toContain(workspaceRoot);
  });

  it("does not leak it on a read failure either", async () => {
    fs.mkdirSync(path.join(workspaceRoot, "notes.md"));

    const text = await edit({ path: "notes.md", old_string: "beacon", new_string: "lantern" });

    expect(text).not.toContain(workspaceRoot);
    expect(text).toContain("notes.md");
  });

  it("keeps the not_unique sibling as it was: relative path, no base", async () => {
    fs.writeFileSync(path.join(workspaceRoot, "notes.md"), "beacon\nbeacon\n");

    const text = await edit({ path: "notes.md", old_string: "beacon", new_string: "lantern" });

    expect(text).toContain("not_unique");
    expect(text).toContain("occurs 2 times in 'notes.md'");
    expect(text).not.toContain(workspaceRoot);
  });

  it("still edits the file when the string is there, so the guard is not the whole tool", async () => {
    const file = path.join(workspaceRoot, "notes.md");
    fs.writeFileSync(file, "the beacon cuts the night\n");

    const text = await edit({ path: "notes.md", old_string: "beacon", new_string: "lantern" });

    expect(text).toContain("1 replacement");
    expect(fs.readFileSync(file, "utf8")).toContain("lantern");
  });
});
