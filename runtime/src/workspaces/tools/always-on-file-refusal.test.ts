import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Operator decision of 2026-09-25: workspace_write_file and workspace_edit_file
 * refuse an always-on file at a workspace root over the instruction limit, with
 * a distinct code and a sentence an agent can act on, and write nothing.
 * AGENTS.md at a Workspace root is already a protected structural file these
 * tools never write (an agent changes its own with `write` or `edit`), so the
 * startup files are what this guard meets here.
 */

let workspaceRoot = "";

vi.mock("../access.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requireWorkspaceFileAccess: async (workspaceId: string) => ({
    workspace: { id: workspaceId, localPath: workspaceRoot },
    basePath: undefined,
    entitlement: "workspace" as const,
  }),
}));

const { createWorkspaceEditFileTool, createWorkspaceWriteFileTool } = await import("./files.js");

const WORKSPACE_ID = "3d2b6f10-4c5e-4c0a-9a41-2f7b8e6d1a30";

function payload(result: unknown): Record<string, unknown> {
  const [block] = (result as { content: Array<{ text: string }> }).content;
  return JSON.parse(block?.text ?? "{}") as Record<string, unknown>;
}

beforeEach(() => {
  workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "always-on-refusal-"));
});

afterEach(() => {
  fs.rmSync(workspaceRoot, { recursive: true, force: true });
});

describe("workspace tools and always-on files", () => {
  it("refuses workspace_write_file of ROLE.md over the limit with instruction_file_too_large", async () => {
    const result = await createWorkspaceWriteFileTool().execute("w", {
      workspaceId: WORKSPACE_ID,
      path: "ROLE.md",
      content: "x".repeat(27_310),
    });

    expect(payload(result)).toEqual({
      status: "error",
      error: "instruction_file_too_large",
      message:
        "ROLE.md is 27,310 characters; the limit is 25,000. Shorten it by 2,310 characters " +
        "(move detail into a skill or a referenced file) and save again.",
    });
    expect(fs.existsSync(path.join(workspaceRoot, "ROLE.md"))).toBe(false);
  });

  it("refuses workspace_edit_file when the edit leaves ROLE.md over the limit", async () => {
    fs.writeFileSync(path.join(workspaceRoot, "ROLE.md"), "You write reports.\n");

    const result = await createWorkspaceEditFileTool().execute("e", {
      workspaceId: WORKSPACE_ID,
      path: "ROLE.md",
      old_string: "You write reports.",
      new_string: "r".repeat(25_500),
    });

    expect(payload(result)).toMatchObject({
      error: "instruction_file_too_large",
      message: expect.stringContaining("ROLE.md is 25,500 characters; the limit is 25,000. Shorten it by 500"),
    });
    expect(fs.readFileSync(path.join(workspaceRoot, "ROLE.md"), "utf8")).toBe("You write reports.\n");
  });

  it("writes an ordinary file of any length, and an always-on file within the limit", async () => {
    await createWorkspaceWriteFileTool().execute("w", {
      workspaceId: WORKSPACE_ID,
      path: "report.md",
      content: "x".repeat(30_000),
    });
    await createWorkspaceWriteFileTool().execute("w", {
      workspaceId: WORKSPACE_ID,
      path: "ROLE.md",
      content: "x".repeat(25_000),
    });

    expect(fs.readFileSync(path.join(workspaceRoot, "report.md"), "utf8")).toHaveLength(30_000);
    expect(fs.readFileSync(path.join(workspaceRoot, "ROLE.md"), "utf8").trim()).toHaveLength(25_000);
  });
});
