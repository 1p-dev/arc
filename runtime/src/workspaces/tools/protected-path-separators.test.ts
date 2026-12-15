import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The protected-path guard reads the same name the writer does.
 *
 * `299847619` gave every resolver in `workspaces/files.ts` the
 * platform-conditional `toPosixSeparators` and left the authority guards
 * folding unconditionally. The 0.3.212 shakedown of tenant-1a2b3c4e found the
 * consequence (abnormality 1): `workspace_write_file {path:"engram\\x.txt"}` was
 * refused `"engram/x.txt" is inside "engram"` -- a path that neither existed nor
 * would have been created, because on POSIX that name is one ordinary file at
 * the workspace root, outside the protected tree entirely.
 *
 * It fails CLOSED, so it was never a hole; it is a correctness and
 * message-honesty defect, and the fix is the one the commit set out to make:
 * the permission decision and the write resolve one name.
 *
 * These tests drive the shipped tools, so the sentence asserted here is the
 * sentence the caller reads.
 */

const isWindows = process.platform === "win32";

let workspaceRoot = "";

vi.mock("../access.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requireWorkspaceFileAccess: async (workspaceId: string) => ({
    workspace: { id: workspaceId, localPath: workspaceRoot },
    basePath: undefined,
    entitlement: "workspace" as const,
  }),
}));

const { structuralPathRefusal } = await import("./shared.js");
const { createWorkspaceDeleteFileTool, createWorkspaceWriteFileTool } = await import("./files.js");
const { matchProtectedEntry } = await import("../files.js");

const WORKSPACE_ID = "0c9a4d51-8f2e-4a77-9d02-6f0d3f5b2c14";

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
  workspaceRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ws-protected-separators-")));
  fs.mkdirSync(path.join(workspaceRoot, "engram"));
});

afterEach(() => {
  fs.rmSync(workspaceRoot, { recursive: true, force: true });
});

describe("the protected-path guard and the write resolver read one name", () => {
  it.skipIf(isWindows)("refuses the protected tree by its real spelling, and says which path", async () => {
    const refused = await callTool(createWorkspaceWriteFileTool({}), {
      path: "engram/note.txt",
      content: "planted\n",
    });

    expect(refused.status).toBe("error");
    expect(refused.error).toBe("protected_path");
    expect(String(refused.message)).toContain('"engram/note.txt" is inside "engram"');
    expect(fs.existsSync(path.join(workspaceRoot, "engram", "note.txt"))).toBe(false);
  });

  it.skipIf(isWindows)("writes a backslash name to the root, where the guard agrees it belongs", async () => {
    // On POSIX `engram\note.txt` is ONE ordinary file name at the workspace
    // root. The write resolver has said so since 299847619; the guard used to
    // fold it into the protected tree and refuse a file that was never in play.
    const written = await callTool(createWorkspaceWriteFileTool({}), {
      path: "engram\\note.txt",
      content: "planted\n",
    });

    expect(written.status).not.toBe("error");
    expect(written.path).toBe("engram\\note.txt");
    expect(fs.existsSync(path.resolve(workspaceRoot, "engram\\note.txt"))).toBe(true);
    expect(fs.readdirSync(path.join(workspaceRoot, "engram"))).toEqual([]);
  });

  it.skipIf(isWindows)("names the path the caller gave when it does refuse", async () => {
    // The message-honesty half. A refusal that names a path the caller never
    // typed, and that the writer would never have created, teaches the model
    // the wrong rule.
    const refusal = structuralPathRefusal({
      resolved: {
        workspaceId: WORKSPACE_ID,
        workspaceRoot,
        workspace: { id: WORKSPACE_ID, localPath: workspaceRoot } as never,
        ref: { provider: "local", uri: workspaceRoot },
      },
      relPath: "engram/inbox/note.md", // identity-scan-ok: synthetic protected workspace path
      verb: "write",
      toolName: "workspace_write_file",
    });

    expect(refusal?.message).toContain('"engram/inbox/note.md"'); // identity-scan-ok: synthetic protected path
    expect(refusal?.message).not.toContain("\\");
  });

  it.skipIf(isWindows)("does not fold a backslash name into the protected tree", async () => {
    const refusal = structuralPathRefusal({
      resolved: {
        workspaceId: WORKSPACE_ID,
        workspaceRoot,
        workspace: { id: WORKSPACE_ID, localPath: workspaceRoot } as never,
        ref: { provider: "local", uri: workspaceRoot },
      },
      relPath: "engram\\note.md",
      verb: "write",
      toolName: "workspace_write_file",
    });

    expect(refusal).toBeNull();
  });

  it.skipIf(isWindows)("gives the recursive delete the same reading as the single-file guard", async () => {
    fs.mkdirSync(path.resolve(workspaceRoot, "engram\\tree"));

    const refused = await callTool(createWorkspaceDeleteFileTool({}), {
      path: "engram",
      recursive: true,
      confirm: "engram",
    });
    expect(refused.status).toBe("error");
    expect(refused.error).toBe("protected_path");

    const deleted = await callTool(createWorkspaceDeleteFileTool({}), {
      path: "engram\\tree",
      recursive: true,
      confirm: "engram\\tree",
    });
    expect(deleted.deleted).toBe(true);
    expect(deleted.path).toBe("engram\\tree");
    expect(fs.existsSync(path.join(workspaceRoot, "engram"))).toBe(true);
  });
});

describe("on Windows the backslash really is a separator", () => {
  const platform = process.platform;

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: platform, configurable: true });
  });

  it("matches the protected tree spelt with backslashes", () => {
    // Candidate and entry go through ONE normalisation, so the win32 fold can
    // never apply to one and not the other. Read by moving the platform the
    // fold follows, because this box is not Windows.
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    expect(matchProtectedEntry(["engram"], "engram\\note.md")).toBe("engram");
    expect(matchProtectedEntry(["engram"], "engram/note.md")).toBe("engram");

    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    expect(matchProtectedEntry(["engram"], "engram\\note.md")).toBeNull();
    expect(matchProtectedEntry(["engram"], "engram/note.md")).toBe("engram");
  });
});
