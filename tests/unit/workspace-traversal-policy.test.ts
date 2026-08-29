import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  inspectWorkspaceTree,
  listWorkspaceDirectory,
  searchWorkspace,
} from "../../easyclaw/src/workspaces/files.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("Workspace traversal policy", () => {
  it("prunes a denied nested tree before listing metadata or reading search content", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-traversal-policy-"));
    roots.push(root);
    fs.mkdirSync(path.join(root, "nested", "deep"), { recursive: true });
    fs.writeFileSync(path.join(root, "visible.md"), "public text\n");
    fs.writeFileSync(path.join(root, "nested", "deep", "secret.md"), "private canary\n");
    const ref = { provider: "local" as const, uri: root };

    const listedPaths: string[] = [];
    const listed = await listWorkspaceDirectory(ref, undefined, false, {
      allowEntry: async (relativePath) => {
        listedPaths.push(relativePath);
        return relativePath !== "nested";
      },
    });
    expect(listed.entries.map((entry) => entry.path)).toEqual(["visible.md"]);
    expect(listedPaths).toContain("nested");
    expect(listedPaths.some((entry) => entry.startsWith("nested/"))).toBe(false);

    const searchedPaths: string[] = [];
    const searched = await searchWorkspace(ref, "private canary", undefined, 10, {
      allowEntry: async (relativePath) => {
        searchedPaths.push(relativePath);
        return relativePath !== "nested";
      },
    });
    expect(searched.hits).toEqual([]);
    expect(searchedPaths).toContain("nested");
    expect(searchedPaths.some((entry) => entry.startsWith("nested/"))).toBe(false);
  });

  it("summarises one pass and reports only removable branches deepest-first", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-tree-inspection-"));
    roots.push(root);
    fs.mkdirSync(path.join(root, "empty", "a", "b"), { recursive: true });
    fs.mkdirSync(path.join(root, "also", "z"), { recursive: true });
    fs.mkdirSync(path.join(root, "nonempty"));
    fs.writeFileSync(path.join(root, "nonempty", "memory.md"), "kept\n");
    fs.mkdirSync(path.join(root, ".hidden-empty"));
    fs.mkdirSync(path.join(root, "denied", "empty"), { recursive: true });
    const ref = { provider: "local" as const, uri: root };
    const checkedPaths: string[] = [];

    const result = await inspectWorkspaceTree(ref, undefined, {
      allowEntry: async (relativePath) => {
        checkedPaths.push(relativePath);
        return relativePath !== "denied";
      },
    });

    expect(result.removableEmptyDirectories).toEqual([
      "empty/a/b",
      "also/z",
      "empty/a",
      "also",
      "empty",
    ]);
    expect(result.counts).toMatchObject({
      entries: 9,
      files: 1,
      directories: 8,
      hidden: 1,
      excluded: 1,
      removableEmptyDirectories: 5,
    });
    expect(result.truncated).toBe(false);
    expect(result.emptyDirectoriesTruncated).toBe(false);
    expect(checkedPaths).toContain("denied");
    expect(checkedPaths.some((entry) => entry.startsWith("denied/"))).toBe(false);
    expect(checkedPaths).not.toContain(".hidden-empty");
  });

  it("never follows symbolic links and rejects a symbolic-link target", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-tree-symlink-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-tree-outside-"));
    roots.push(root, outside);
    fs.writeFileSync(path.join(outside, "outside.md"), "must not be inspected\n");
    const link = path.join(root, "linked");
    fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
    const ref = { provider: "local" as const, uri: root };

    const result = await inspectWorkspaceTree(ref);

    expect(result.counts).toMatchObject({
      entries: 1,
      files: 0,
      directories: 0,
      symbolicLinks: 1,
      removableEmptyDirectories: 0,
    });
    expect(result.removableEmptyDirectories).toEqual([]);
    await expect(inspectWorkspaceTree(ref, "linked")).rejects.toThrow("invalid_workspace_path");
  });

  it("caps traversal and returned empty-directory paths without false ancestors", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-tree-limits-"));
    roots.push(root);
    fs.mkdirSync(path.join(root, "a", "b", "c"), { recursive: true });
    const ref = { provider: "local" as const, uri: root };

    const truncated = await inspectWorkspaceTree(ref, undefined, { maxEntries: 2 });
    expect(truncated.truncated).toBe(true);
    expect(truncated.counts.entries).toBe(2);
    expect(truncated.counts.removableEmptyDirectories).toBe(0);
    expect(truncated.removableEmptyDirectories).toEqual([]);

    fs.rmSync(path.join(root, "a"), { recursive: true, force: true });
    fs.mkdirSync(path.join(root, "a"));
    fs.mkdirSync(path.join(root, "b"));
    fs.mkdirSync(path.join(root, "c"));
    const outputCapped = await inspectWorkspaceTree(ref, undefined, {
      maxEmptyDirectories: 2,
    });
    expect(outputCapped.counts.removableEmptyDirectories).toBe(3);
    expect(outputCapped.removableEmptyDirectories).toEqual(["a", "b"]);
    expect(outputCapped.emptyDirectoriesTruncated).toBe(true);
  });
});
