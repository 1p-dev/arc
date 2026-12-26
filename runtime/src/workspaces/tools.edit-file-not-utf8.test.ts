import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** `workspace_edit_file` refuses a file that is not UTF-8 and leaves its bytes alone. */

let workspaceRoot = "";

vi.mock("./access.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requireWorkspaceFileAccess: async (workspaceId: string) => ({
    workspace: { id: workspaceId, localPath: workspaceRoot },
    basePath: undefined,
    entitlement: "workspace" as const,
  }),
}));

const { createWorkspaceEditFileTool } = await import("./tools.js");

async function edit(params: Record<string, unknown>) {
  return (await createWorkspaceEditFileTool({}).execute("call-1", {
    workspaceId: "3b0c7a52-91de-4f36-8a47-5de2c1f09b68",
    path: "notes.md",
    old_string: "beacon",
    new_string: "light",
    ...params,
  })) as { content: Array<{ text: string }>; details?: Record<string, unknown> };
}

describe("workspace_edit_file on a file that is not UTF-8", () => {
  beforeEach(() => {
    workspaceRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ws-edit-not-utf8-")));
  });

  afterEach(() => {
    fs.rmSync(workspaceRoot, { recursive: true, force: true });
  });

  it.each([{}, { replace_all: true }, { old_string: "not in the file" }])(
    "refuses with the reason and the way on, and writes nothing (%o)",
    async (params) => {
      const file = path.join(workspaceRoot, "notes.md");
      const bytes = Buffer.from("caf\u00e9\nbeacon\nna\u00efve\n", "latin1");
      fs.writeFileSync(file, bytes);

      const result = await edit(params);

      expect(result.details).toMatchObject({ status: "error", error: "file_not_utf8", refusal: true });
      expect(result.content[0]?.text).toContain("not valid UTF-8");
      expect(result.content[0]?.text).toContain("convert it to UTF-8 first");
      expect(result.content[0]?.text).not.toContain(workspaceRoot);
      expect(fs.readFileSync(file).equals(bytes)).toBe(true);
      expect(fs.readdirSync(workspaceRoot)).toEqual(["notes.md"]);
    },
  );

  it("still edits UTF-8 text, keeping a byte-order mark and every other byte", async () => {
    const file = path.join(workspaceRoot, "notes.md");
    fs.writeFileSync(file, "\uFEFFcaf\u00e9\r\nbeacon\r\n");

    await edit({});

    expect(fs.readFileSync(file).equals(Buffer.from("\uFEFFcaf\u00e9\r\nlight\r\n"))).toBe(true);
  });
});
