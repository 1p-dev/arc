import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * The Workspace path guard, pinned before it moves into the runtime.
 *
 * Lexical containment is not physical containment: a path can stay under the
 * authorised Workspace string while a symlink resolves outside it. Every rule
 * below is a security boundary rather than a feature, so it is pinned at the
 * layer that owns it and must survive the move byte for byte.
 *
 * The module reads its base path and its inline byte ceiling ONCE, at load, so
 * anything that depends on either is exercised through a fresh import.
 */

let baseRoot: string;
let workspace: typeof import("../../runtime/src/workspaces/files.js");

const trees: string[] = [];

function makeTree(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(baseRoot, `${prefix}-`));
  trees.push(dir);
  return dir;
}

function refFor(dir: string) {
  return { provider: "local" as const, uri: dir };
}

beforeAll(async () => {
  baseRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ws-path-guards-")));
  process.env.WORKSPACE_BASE_PATH = baseRoot;
  workspace = await import("../../runtime/src/workspaces/files.js");
});

afterEach(() => {
  for (const dir of trees.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

afterAll(() => {
  fs.rmSync(baseRoot, { recursive: true, force: true });
});

describe("the workspace base comes from the canon, never from a literal", () => {
  it("honours the WORKSPACE_BASE_PATH override", () => {
    expect(workspace.resolveWorkspaceBase()).toBe(baseRoot);
  });

  it("puts a workspace created without a uri under that base", async () => {
    const ref = await workspace.initLocalWorkspace("job-under-the-base");
    trees.push(ref.uri);
    expect(ref.provider).toBe("local");
    expect(ref.uri).toBe(path.join(baseRoot, "job-under-the-base"));
    expect(fs.statSync(ref.uri).isDirectory()).toBe(true);
  });

  it("uses the supplied uri verbatim when one is given", async () => {
    const explicit = makeTree("explicit-uri");
    const ref = await workspace.initLocalWorkspace("ignored-job-id", explicit);
    expect(ref.uri).toBe(explicit);
  });
});

describe("lexical resolution clamps every input into the root", () => {
  it("serves only the local provider", async () => {
    await expect(
      workspace.assertWorkspacePathPhysicallyContained(
        { provider: "s3", uri: "bucket" },
        "any.txt",
      ),
    ).rejects.toThrow("unsupported_workspace_provider:s3");
  });

  it("rejects a parent-directory escape", async () => {
    const root = makeTree("escape");
    await expect(
      workspace.assertWorkspacePathPhysicallyContained(refFor(root), "../outside.txt"),
    ).rejects.toThrow("invalid_workspace_path");
  });

  it("rejects an escape that only appears after normalisation", async () => {
    const root = makeTree("escape-normalised");
    fs.mkdirSync(path.join(root, "sub"));
    await expect(
      workspace.assertWorkspacePathPhysicallyContained(refFor(root), "sub/../../outside.txt"),
    ).rejects.toThrow("invalid_workspace_path");
  });

  it("clamps an absolute-looking path into the workspace instead of escaping to it", async () => {
    const root = makeTree("absolute");
    fs.writeFileSync(path.join(root, "etc-lookalike.txt"), "inside\n");
    // "/etc-lookalike.txt" is read as a workspace-relative name, not as a host path.
    await expect(
      workspace.assertWorkspacePathPhysicallyContained(refFor(root), "/etc-lookalike.txt"),
    ).resolves.toBeUndefined();
    const listed = await workspace.listWorkspaceDirectory(refFor(root), "///");
    expect(listed.path).toBe("");
    expect(listed.entries.map((entry) => entry.name)).toEqual(["etc-lookalike.txt"]);
  });

  it("reads a backslash as a separator only where the OS does, and an empty path as the root", async () => {
    // This case used to pin the opposite: `a\b` folded to `a/b` on every
    // platform. The 0.3.210 shakedown of ai.host.example.com (abnormality 4) found what
    // that costs on POSIX -- the fold renames the caller's file behind their
    // back, and the ACL in access.ts, which resolves the caller's spelling with
    // `path.resolve` and never folded, was left checking a different path from
    // the one written. See runtime/src/workspaces/files.name-separators.test.ts.
    const root = makeTree("separators");
    fs.mkdirSync(path.join(root, "a", "b"), { recursive: true });
    fs.writeFileSync(path.join(root, "a", "b", "leaf.txt"), "leaf\n");

    if (process.platform === "win32") {
      const listed = await workspace.listWorkspaceDirectory(refFor(root), "a\\b");
      expect(listed.path).toBe("a/b");
      expect(listed.entries.map((entry) => entry.name)).toEqual(["leaf.txt"]);
    } else {
      // On POSIX `a\b` is one ordinary name, so it names a different place from
      // `a/b` -- and both are inside the root.
      fs.mkdirSync(path.join(root, "a\\b"));
      fs.writeFileSync(path.join(root, "a\\b", "literal.txt"), "literal\n");
      const listedLiteral = await workspace.listWorkspaceDirectory(refFor(root), "a\\b");
      expect(listedLiteral.path).toBe("a\\b");
      expect(listedLiteral.entries.map((entry) => entry.name)).toEqual(["literal.txt"]);
      const listedNested = await workspace.listWorkspaceDirectory(refFor(root), "a/b");
      expect(listedNested.path).toBe("a/b");
      expect(listedNested.entries.map((entry) => entry.name)).toEqual(["leaf.txt"]);
    }

    const atRoot = await workspace.listWorkspaceDirectory(refFor(root), undefined);
    expect(atRoot.path).toBe("");
    expect(atRoot.root).toBe(root);
  });
});

describe("physical containment resolves links before it decides", () => {
  it("refuses a file symlink whose target sits outside the root", async () => {
    const root = makeTree("symlink-file");
    const outside = makeTree("symlink-file-outside");
    fs.writeFileSync(path.join(outside, "secret.txt"), "not yours\n");
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "escape.txt"));
    await expect(
      workspace.assertWorkspacePathPhysicallyContained(refFor(root), "escape.txt"),
    ).rejects.toThrow("invalid_workspace_path");
  });

  it("refuses a path that reaches outside through a directory symlink", async () => {
    const root = makeTree("symlink-dir");
    const outside = makeTree("symlink-dir-outside");
    fs.writeFileSync(path.join(outside, "secret.txt"), "not yours\n");
    fs.symlinkSync(outside, path.join(root, "elsewhere"));
    await expect(
      workspace.assertWorkspacePathPhysicallyContained(refFor(root), "elsewhere/secret.txt"),
    ).rejects.toThrow("invalid_workspace_path");
  });

  it("accepts a symlink that stays inside the root unless symlinks are rejected outright", async () => {
    const root = makeTree("symlink-inside");
    fs.mkdirSync(path.join(root, "real"));
    fs.writeFileSync(path.join(root, "real", "leaf.txt"), "inside\n");
    fs.symlinkSync(path.join(root, "real"), path.join(root, "linked"));

    await expect(
      workspace.assertWorkspacePathPhysicallyContained(refFor(root), "linked/leaf.txt"),
    ).resolves.toBeUndefined();
    await expect(
      workspace.assertWorkspacePathPhysicallyContained(refFor(root), "linked/leaf.txt", {
        rejectSymlinks: true,
      }),
    ).rejects.toThrow("invalid_workspace_path");
  });

  it("never climbs past a broken symlink when the leaf may be missing", async () => {
    const root = makeTree("broken-symlink");
    const outside = makeTree("broken-symlink-outside");
    fs.symlinkSync(path.join(outside, "not-created-yet.txt"), path.join(root, "dangling.txt"));
    await expect(
      workspace.assertWorkspacePathPhysicallyContained(refFor(root), "dangling.txt", {
        allowMissing: true,
      }),
    ).rejects.toThrow("invalid_workspace_path");
  });

  it("treats the nearest existing ancestor as the boundary for a new write target", async () => {
    const root = makeTree("missing-leaf");
    const outside = makeTree("missing-leaf-outside");
    fs.symlinkSync(outside, path.join(root, "elsewhere"));

    await expect(
      workspace.assertWorkspacePathPhysicallyContained(refFor(root), "not/here/yet.txt", {
        allowMissing: true,
      }),
    ).resolves.toBeUndefined();
    await expect(
      workspace.assertWorkspacePathPhysicallyContained(refFor(root), "elsewhere/new.txt", {
        allowMissing: true,
      }),
    ).rejects.toThrow("invalid_workspace_path");
  });

  it("fails on a missing path when the caller did not allow one", async () => {
    const root = makeTree("missing-not-allowed");
    await expect(
      workspace.assertWorkspacePathPhysicallyContained(refFor(root), "absent.txt"),
    ).rejects.toThrow("ENOENT");
  });
});

describe("the inline byte ceiling fails open", () => {
  async function limitWith(value: string | undefined): Promise<number> {
    const previous = process.env.WORKSPACE_TOOL_INLINE_BYTE_LIMIT;
    if (value === undefined) delete process.env.WORKSPACE_TOOL_INLINE_BYTE_LIMIT;
    else process.env.WORKSPACE_TOOL_INLINE_BYTE_LIMIT = value;
    vi.resetModules();
    try {
      const fresh = await import("../../runtime/src/workspaces/files.js");
      return fresh.WORKSPACE_TOOL_INLINE_BYTE_LIMIT;
    } finally {
      if (previous === undefined) delete process.env.WORKSPACE_TOOL_INLINE_BYTE_LIMIT;
      else process.env.WORKSPACE_TOOL_INLINE_BYTE_LIMIT = previous;
      vi.resetModules();
    }
  }

  const fallback = 4 * 1024 * 1024;

  it("defaults to 4 MiB when nothing is set", async () => {
    expect(await limitWith(undefined)).toBe(fallback);
  });

  it("takes a valid override", async () => {
    expect(await limitWith("1048576")).toBe(1_048_576);
  });

  it("keeps the default for a malformed, zero or negative override", async () => {
    expect(await limitWith("not-a-number")).toBe(fallback);
    expect(await limitWith("0")).toBe(fallback);
    expect(await limitWith("-1")).toBe(fallback);
    expect(await limitWith("   ")).toBe(fallback);
  });

  it("floors a fractional override rather than rejecting it", async () => {
    expect(await limitWith("1024.9")).toBe(1_024);
  });
});
