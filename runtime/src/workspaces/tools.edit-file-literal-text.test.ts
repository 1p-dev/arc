import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `workspace_edit_file` writes `new_string` exactly as given, including the
 * sequences `String.prototype.replace` expands in a replacement string.
 */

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

const WORKSPACE_ID = "3b0c7a52-91de-4f36-8a47-5de2c1f09b68";

async function edit(params: Record<string, unknown>): Promise<string> {
  const result = await createWorkspaceEditFileTool({}).execute("call-1", {
    workspaceId: WORKSPACE_ID,
    path: "notes.md",
    ...params,
  });
  return JSON.stringify(result);
}

describe("workspace_edit_file writes the new text as given", () => {
  beforeEach(() => {
    workspaceRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ws-edit-literal-")));
  });

  afterEach(() => {
    fs.rmSync(workspaceRoot, { recursive: true, force: true });
  });

  for (const sequence of ["$'", "$`", "$&", "$$", "$1"]) {
    it(`keeps ${sequence} in a single replacement`, async () => {
      const file = path.join(workspaceRoot, "notes.md");
      fs.writeFileSync(file, "before\nbeacon\nafter\n");

      const text = await edit({ old_string: "beacon", new_string: `grep '\\.ts${sequence} end` });

      expect(text).toContain("1 replacement");
      expect(fs.readFileSync(file, "utf8")).toBe(`before\ngrep '\\.ts${sequence} end\nafter\n`);
    });

    it(`keeps ${sequence} with replace_all`, async () => {
      const file = path.join(workspaceRoot, "notes.md");
      fs.writeFileSync(file, "beacon\nmiddle\nbeacon\n");

      const text = await edit({ old_string: "beacon", new_string: `a${sequence}b`, replace_all: true });

      expect(text).toContain("2 replacements");
      expect(fs.readFileSync(file, "utf8")).toBe(`a${sequence}b\nmiddle\na${sequence}b\n`);
    });
  }
});
