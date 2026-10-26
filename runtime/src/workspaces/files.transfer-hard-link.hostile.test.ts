import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { locateWorkspaceFile } from "../gateway/player-one-http/workspace-pdf-assets.js";
import { resolveWorkspaceFileForTransfer } from "./files.js";

/**
 * The transfer reader never hands on a file through a hard link.
 *
 * `resolveWorkspaceFileForTransfer` is the reader the PDF asset route and the
 * workspace media references use: it returns a checked path that the caller
 * then streams, stages or copies. A hard link has no link to see on any
 * component and its real path is the name inside the root, so the symlink and
 * real-path checks both pass while the inode is a file outside the workspace
 * (`engram/memory.md`, the live config) that an agent's shell linked in. The
 * guarded download refused that in 3c19fd4edf (sharing security code review
 * FB-A1); this pins the same refusal on the transfer reader, through the
 * reader and through the PDF asset route that maps it to a status.
 */

let enclosing = "";
let workspaceRoot = "";
let outside = "";

beforeEach(() => {
  enclosing = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ws-transfer-hard-link-")));
  workspaceRoot = path.join(enclosing, "workspace");
  fs.mkdirSync(path.join(workspaceRoot, "docs"), { recursive: true });
  outside = path.join(enclosing, "memory.md");
  fs.writeFileSync(outside, "outside the workspace");
  fs.linkSync(outside, path.join(workspaceRoot, "linked.md"));
  fs.linkSync(outside, path.join(workspaceRoot, "docs", "nested-linked.md"));
  fs.writeFileSync(path.join(workspaceRoot, "docs", "ordinary.md"), "inside the workspace");
});

afterEach(() => {
  fs.rmSync(enclosing, { recursive: true, force: true });
});

const ref = (): { provider: "local"; uri: string } => ({ provider: "local", uri: workspaceRoot });

describe("the transfer reader and a hard link", () => {
  it.each(["linked.md", "docs/nested-linked.md"])(
    "a workspace file hard-linked to a file outside the workspace is refused by name: %s",
    async (relativePath) => {
      await expect(resolveWorkspaceFileForTransfer(ref(), relativePath)).rejects.toThrow("invalid_workspace_path");
      await expect(locateWorkspaceFile(workspaceRoot, relativePath)).resolves.toEqual({ ok: false, status: 403 });
      expect(fs.readFileSync(outside, "utf-8")).toBe("outside the workspace");
    },
  );

  it("an ordinary file still reads", async () => {
    const resolved = await resolveWorkspaceFileForTransfer(ref(), "docs/ordinary.md");
    expect(resolved).toMatchObject({
      path: "docs/ordinary.md",
      absolutePath: path.join(workspaceRoot, "docs", "ordinary.md"),
      fileName: "ordinary.md",
      size: "inside the workspace".length,
    });
    await expect(locateWorkspaceFile(workspaceRoot, "docs/ordinary.md")).resolves.toMatchObject({
      ok: true,
      fileName: "ordinary.md",
    });
  });
});
