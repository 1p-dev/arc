import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readonlyRefId } from "./file-id.js";

const requireWorkspaceFileAccess = vi.hoisted(() => vi.fn());

vi.mock("../../workspaces/access.js", () => ({
  requireWorkspaceFileAccess: (...args: unknown[]) => requireWorkspaceFileAccess(...args),
}));

const { admitReadonlyFiles, admitReadonlyFilesWithAliases } = await import("./files.js");

let root = "";
const caller = { agentId: "general", sessionKey: "agent:general:dashboard:chat" };

beforeEach(() => {
  requireWorkspaceFileAccess.mockReset();
  root = fs.mkdtempSync(path.join(os.tmpdir(), "readonly-files-"));
  fs.writeFileSync(path.join(root, "report.md"), "# Report\n", "utf8");
  requireWorkspaceFileAccess.mockImplementation(async (workspaceIdOrSlug: string) => {
    if (workspaceIdOrSlug !== "ws-canonical-id" && workspaceIdOrSlug !== "my-workspace-slug") {
      throw new Error("workspace_not_found_or_inaccessible");
    }
    return {
      workspace: {
        id: "ws-canonical-id",
        slug: "my-workspace-slug",
        kind: "standalone",
        localPath: root,
      },
    };
  });
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("admitReadonlyFiles canonicalises workspace ids", () => {
  it("collapses a workspace id pick and a workspace slug pick for the same file into one canonical entry", async () => {
    const admitted = await admitReadonlyFiles(
      [
        { workspaceId: "ws-canonical-id", path: "report.md" },
        { workspaceId: "my-workspace-slug", path: "report.md" },
      ],
      caller,
    );

    expect(admitted).toEqual([{ workspaceId: "ws-canonical-id", path: "report.md" }]);
  });

  it("produces the same readonlyFileId whether the file was referenced by workspace slug or id", async () => {
    const [fromId] = await admitReadonlyFiles([{ workspaceId: "ws-canonical-id", path: "report.md" }], caller);
    const [fromSlug] = await admitReadonlyFiles([{ workspaceId: "my-workspace-slug", path: "report.md" }], caller);

    expect(fromId).toEqual({ workspaceId: "ws-canonical-id", path: "report.md" });
    expect(fromSlug).toEqual(fromId);
    expect(readonlyRefId("copy-1", fromSlug)).toBe(readonlyRefId("copy-1", fromId));
  });

  it("reports as-given to canonical aliases for slug picks even when the canonical id is admitted first", async () => {
    const result = await admitReadonlyFilesWithAliases(
      [
        { workspaceId: "ws-canonical-id", path: "report.md" },
        { workspaceId: "my-workspace-slug", path: "report.md" },
      ],
      caller,
    );

    expect(result).toEqual({
      admitted: [{ workspaceId: "ws-canonical-id", path: "report.md" }],
      aliases: [
        {
          from: { workspaceId: "my-workspace-slug", path: "report.md" },
          to: { workspaceId: "ws-canonical-id", path: "report.md" },
        },
      ],
    });
  });
});
