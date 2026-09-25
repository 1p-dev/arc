import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A backslash in a file name is not a path separator on POSIX.
 *
 * The 0.3.210 shakedown of ai.host.example.com (abnormality 4) wrote a file whose name
 * contained a backslash and found the write, the listing and the returned
 * `workspace://` link disagreeing about what it was called. The cause was one
 * line in the workspace path resolver: it folded every backslash to a slash on
 * every platform, so `a\b.txt` silently became the directory `a` holding
 * `b.txt` while the link still said `a\b.txt`.
 *
 * The serious half is authority, not cosmetics. `requireWorkspaceFileAccess`
 * resolves the caller's spelling with `path.resolve` and has never folded, so
 * the ACL was evaluated on `<root>/a\b.txt` while the write landed on
 * `<root>/a/b.txt`. A Memory root, whose read/write rights are decided by that
 * resolver, could therefore be written into by naming it with a backslash:
 * the check looked at a path outside the root and the write went inside it.
 *
 * These tests read the real seam -- the exported workspace file functions and
 * the `workspace_write_file` / `workspace_list_files` tools -- and pin both
 * halves: the name survives, and nothing a caller can spell escapes the root.
 */

const isWindows = process.platform === "win32";

let workspaceRoot = "";
let enclosing = "";

vi.mock("./access.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requireWorkspaceFileAccess: async (workspaceId: string) => ({
    workspace: { id: workspaceId, localPath: workspaceRoot },
    basePath: undefined,
    entitlement: "workspace" as const,
  }),
}));

const { listWorkspaceDirectory, toPosixSeparators, writeWorkspaceFileFromText } = await import("./files.js");
const { createWorkspaceListFilesTool, createWorkspaceWriteFileTool } = await import("./tools.js");

const WORKSPACE_ID = "8bb2c7cf-4b0e-4a4f-9c33-2f8b0c1c9a11";
/** One segment, containing a backslash. Legal on POSIX, a separator on Windows. */
const NAME = "a\\b.txt";

function ref() {
  return { provider: "local" as const, uri: workspaceRoot };
}

async function callTool(
  tool: { execute: (id: string, params: Record<string, unknown>) => Promise<unknown> },
  params: Record<string, unknown>,
) {
  const result = (await tool.execute("call-1", { workspaceId: WORKSPACE_ID, ...params })) as {
    content: Array<{ text: string }>;
  };
  return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

beforeEach(() => {
  enclosing = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ws-name-separators-")));
  workspaceRoot = path.join(enclosing, "workspace");
  fs.mkdirSync(workspaceRoot);
});

afterEach(() => {
  fs.rmSync(enclosing, { recursive: true, force: true });
});

describe("a backslash in a workspace file name", () => {
  it.skipIf(isWindows)("stays part of the name instead of inventing a directory", async () => {
    const result = await writeWorkspaceFileFromText(ref(), NAME, "planted\n");

    expect(result.path).toBe(NAME);
    expect(fs.existsSync(path.join(workspaceRoot, NAME))).toBe(true);
    expect(fs.existsSync(path.join(workspaceRoot, "a"))).toBe(false);
  });

  it.skipIf(isWindows)("lands on the path the access check authorised", async () => {
    // `requireWorkspaceFileAccess` decides Memory rights on
    // `path.resolve(root, relativePath)`. A write that lands anywhere else is
    // a write the ACL never saw.
    fs.mkdirSync(path.join(workspaceRoot, "notes"));

    await writeWorkspaceFileFromText(ref(), "notes\\secret.md", "planted\n");

    expect(fs.existsSync(path.join(workspaceRoot, "notes", "secret.md"))).toBe(false);
    expect(fs.existsSync(path.resolve(workspaceRoot, "notes\\secret.md"))).toBe(true);
  });

  it.skipIf(isWindows)("is listed under the name the write returned", async () => {
    await writeWorkspaceFileFromText(ref(), NAME, "planted\n");

    const listed = await listWorkspaceDirectory(ref(), undefined, false);

    expect(listed.entries.map((entry) => entry.path)).toEqual([NAME]);
    expect(listed.entries.map((entry) => entry.name)).toEqual([NAME]);
  });

  it.skipIf(isWindows)("agrees with itself across the write tool's path, its link and the listing", async () => {
    const written = await callTool(createWorkspaceWriteFileTool({}), { path: NAME, content: "planted\n" });

    expect(written.path).toBe(NAME);
    // The link escapes the backslash in its label and encodes it in its
    // destination, as it does every character Markdown or a URL gives meaning
    // to (#871).
    expect(written.workspaceLink).toBe(`[a\\\\b.txt](workspace://${WORKSPACE_ID}/a%5Cb.txt)`);

    const listed = (await callTool(createWorkspaceListFilesTool({}), {})) as unknown as Array<{ path: string }>;
    expect(listed.map((entry) => entry.path)).toEqual([NAME]);
  });
});

describe("no caller-supplied name escapes the workspace root", () => {
  it.skipIf(isWindows)("refuses a slash traversal", async () => {
    await expect(writeWorkspaceFileFromText(ref(), "../escape.txt", "x")).rejects.toThrow("invalid_workspace_path");
    await expect(writeWorkspaceFileFromText(ref(), "deep/../../escape.txt", "x")).rejects.toThrow(
      "invalid_workspace_path",
    );

    expect(fs.existsSync(path.join(enclosing, "escape.txt"))).toBe(false);
  });

  it.skipIf(isWindows)("contains a backslash traversal instead of following it", async () => {
    // On POSIX `..\..\escape.txt` is one ordinary file name, so the honest
    // answer is a file of that name inside the root -- never a write above it.
    const result = await writeWorkspaceFileFromText(ref(), "..\\..\\escape.txt", "planted\n");

    expect(result.path).toBe("..\\..\\escape.txt");
    expect(fs.existsSync(path.join(workspaceRoot, "..\\..\\escape.txt"))).toBe(true);
    expect(fs.existsSync(path.join(enclosing, "escape.txt"))).toBe(false);
    expect(fs.readdirSync(enclosing)).toEqual(["workspace"]);
  });

  it.skipIf(isWindows)("keeps an absolute name inside the root", async () => {
    const result = await writeWorkspaceFileFromText(ref(), "/absolute-escape.txt", "planted\n");

    expect(result.path).toBe("absolute-escape.txt");
    expect(fs.existsSync(path.join(workspaceRoot, "absolute-escape.txt"))).toBe(true);
    expect(fs.existsSync(path.join(enclosing, "absolute-escape.txt"))).toBe(false);
  });

  it("folds the backslash on Windows, where it really is a separator", () => {
    // The containment check resolves the folded spelling, so a Windows
    // traversal spelt with backslashes is still seen as a traversal.
    expect(toPosixSeparators("..\\..\\escape.txt", "win32")).toBe("../../escape.txt");
    expect(path.posix.normalize(toPosixSeparators("..\\..\\escape.txt", "win32")).startsWith("../")).toBe(true);
    expect(toPosixSeparators("a\\b.txt", "linux")).toBe("a\\b.txt");
    expect(toPosixSeparators("a\\b.txt", "darwin")).toBe("a\\b.txt");
  });
});
