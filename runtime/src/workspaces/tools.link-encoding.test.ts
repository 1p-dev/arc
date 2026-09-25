import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Every `workspace://` link a Workspace file tool returns stays a link (#871).
 *
 * On mai a reply showed `[Reopen preview: Roberta Myler - Consultancy
 * Profile.pdf](workspace://.../Roberta Myler - Consultancy Profile.pdf?preview=wide)`
 * as raw text: the tools pasted raw paths into link destinations, and a space
 * is not allowed in one, so Markdown dropped the whole link. The tools now
 * build their links through the grammar's one builder. Each tool's link is
 * checked here to be encoded, to parse back to the file the tool touched, and
 * to carry the name in its label.
 *
 * Real here: the Workspace file layer and the tools, on a temp directory.
 * Doubled: only the access check, which is not under test.
 */

let workspaceRoot = "";

vi.mock("./access.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requireWorkspaceFileAccess: async (workspaceId: string) => ({
    workspace: { id: workspaceId, name: "Consultancy", localPath: workspaceRoot },
    basePath: undefined,
    entitlement: "workspace" as const,
  }),
}));

const {
  createWorkspaceEditFileTool,
  createWorkspaceMoveFileTool,
  createWorkspacePreviewTool,
  createWorkspaceReadFileTool,
  createWorkspaceWriteFileTool,
} = await import("./tools.js");
const { parseWorkspaceMediaReference } = await import("./media-reference-grammar.js");

const WORKSPACE_ID = "e8151e04-a27f-4abb-aa7f-a253b0e27170";
const FOLDER = "roberta-profile";
const NAME = "Roberta Myler - Consultancy Profile #2 (v3) [draft] 100%.md";
const FILE = `${FOLDER}/${NAME}`;

async function callTool(
  tool: { execute: (id: string, params: Record<string, unknown>) => Promise<unknown> },
  params: Record<string, unknown>,
) {
  const result = (await tool.execute("call-1", { workspaceId: WORKSPACE_ID, ...params })) as {
    content: Array<{ text: string }>;
  };
  return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

/** The Markdown link's label and destination, split the way a renderer does. */
function splitLink(link: unknown): { label: string; url: string } {
  const match = /^\[((?:\\.|[^\\\]])*)\]\((\S+)\)$/.exec(String(link));
  expect(match, String(link)).not.toBeNull();
  return { label: match![1], url: match![2] };
}

beforeEach(() => {
  workspaceRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ws-link-encoding-")));
  fs.mkdirSync(path.join(workspaceRoot, FOLDER));
});

afterEach(() => {
  fs.rmSync(workspaceRoot, { recursive: true, force: true });
});

describe("the Workspace file tools' links (#871)", () => {
  it("write, read, edit, move and preview each return a link that names the file they touched", async () => {
    const written = await callTool(createWorkspaceWriteFileTool({}), { path: FILE, content: "first\n" });
    const read = await callTool(createWorkspaceReadFileTool({}), { path: FILE });
    const edited = await callTool(createWorkspaceEditFileTool({}), {
      path: FILE,
      old_string: "first",
      new_string: "second",
    });
    const preview = await callTool(createWorkspacePreviewTool({}), { path: FILE, mode: "wide" });
    const movedTo = `${FOLDER}/moved ${NAME}`;
    const moved = await callTool(createWorkspaceMoveFileTool({}), { path: FILE, destinationPath: movedTo });

    for (const [tool, link, expected] of [
      ["write", written.workspaceLink, FILE],
      ["read", read.workspaceLink, FILE],
      ["edit", edited.workspaceLink, FILE],
      ["preview", preview.reopenLink, FILE],
      ["move", moved.workspaceLink, movedTo],
    ] as const) {
      const { label, url } = splitLink(link);
      // No raw space, and the name's bracket, hash, parenthesis and percent encoded.
      expect(url, tool).not.toMatch(/[ #[\]()]/);
      expect(url, tool).toContain("%20%232%20%28v3%29%20%5Bdraft%5D%20100%25.md");
      expect(parseWorkspaceMediaReference(url), tool).toMatchObject({
        workspaceIdOrSlug: WORKSPACE_ID,
        relativePath: expected,
      });
      // The label reads as the name, its brackets escaped.
      expect(label.replace(/\\(.)/g, "$1"), tool).toContain(path.posix.basename(expected));
    }
    expect(splitLink(preview.reopenLink).url).toMatch(/\?preview=wide$/);
  });
});
