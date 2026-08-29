import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { renameWorkspacePath } from "../../easyclaw/src/workspaces/files.js";

/**
 * `renameWorkspacePath` checked its destination with a bare string prefix
 * (`destAbs.startsWith(root)`) while every mutation beside it resolved the real
 * path first. A string prefix cannot see a symlink, so a rename under a
 * symlinked parent moved a file that lives outside the workspace: the name read
 * as contained, the write was not. Nothing on the platform reaches that today
 * (the file browser never creates such a link, and the other tools refuse to),
 * which is why this is a mechanism tighten rather than an incident fix.
 *
 * These cases are the guard's own: each escape is refused AND the same fixture
 * is shown to be writable by the neighbouring operation that must still work,
 * so a guard stuck closed fails here just as loudly as one stuck open.
 */

let baseRoot: string;
const trees: string[] = [];

function makeTree(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(baseRoot, `${prefix}-`));
  trees.push(dir);
  return dir;
}

function refFor(dir: string) {
  return { provider: "local" as const, uri: dir };
}

beforeAll(() => {
  baseRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ws-rename-containment-")));
});

afterEach(() => {
  for (const dir of trees.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

afterAll(() => {
  fs.rmSync(baseRoot, { recursive: true, force: true });
});

describe("rename stays inside the physical workspace root", () => {
  it("refuses a rename whose parent directory is a symlink out of the workspace", async () => {
    const root = makeTree("parent-symlink");
    const outside = makeTree("parent-symlink-outside");
    fs.mkdirSync(path.join(outside, "elsewhere"));
    fs.writeFileSync(path.join(outside, "elsewhere", "victim.txt"), "outside\n");
    fs.symlinkSync(path.join(outside, "elsewhere"), path.join(root, "link"));

    // Control: the identical rename one directory across, inside the workspace,
    // succeeds on this same fixture. The refusal below is the guard, not a
    // fixture that cannot be renamed in the first place.
    fs.mkdirSync(path.join(root, "real"));
    fs.writeFileSync(path.join(root, "real", "victim.txt"), "inside\n");
    const renamed = await renameWorkspacePath(refFor(root), "real/victim.txt", "renamed.txt");
    expect(renamed.path).toBe("real/renamed.txt");

    await expect(
      renameWorkspacePath(refFor(root), "link/victim.txt", "renamed.txt"),
    ).rejects.toThrow("invalid_name");
    expect(fs.existsSync(path.join(outside, "elsewhere", "victim.txt"))).toBe(true);
    expect(fs.existsSync(path.join(outside, "elsewhere", "renamed.txt"))).toBe(false);
  });

  it("refuses a destination symlink that points outside, and still reads one that points inside as an occupied name", async () => {
    const root = makeTree("dest-symlink");
    const outside = makeTree("dest-symlink-outside");
    fs.writeFileSync(path.join(outside, "target.txt"), "outside\n");
    fs.writeFileSync(path.join(root, "source.txt"), "inside\n");
    fs.symlinkSync(path.join(outside, "target.txt"), path.join(root, "escape.txt"));
    fs.symlinkSync(path.join(root, "source.txt"), path.join(root, "kept.txt"));

    // The escaping destination is refused as an invalid NAME, not reported as an
    // occupied one: the guard runs before the existence check, so the reason
    // names the containment failure. Neither file moves.
    await expect(renameWorkspacePath(refFor(root), "source.txt", "escape.txt")).rejects.toThrow(
      "invalid_name",
    );
    expect(fs.readFileSync(path.join(outside, "target.txt"), "utf8")).toBe("outside\n");
    expect(fs.readFileSync(path.join(root, "source.txt"), "utf8")).toBe("inside\n");

    // A symlink that stays inside the root is contained, so it is still just a
    // name that is taken: the guard refuses escapes, not symlinks.
    await expect(renameWorkspacePath(refFor(root), "source.txt", "kept.txt")).rejects.toThrow(
      "name_exists",
    );
  });

  it("keeps the two parent-directory shapes apart", async () => {
    const root = makeTree("dotdot");
    fs.mkdirSync(path.join(root, "sub"));
    fs.writeFileSync(path.join(root, "top.txt"), "top\n");
    fs.writeFileSync(path.join(root, "sub", "nested.txt"), "nested\n");

    // At the root the destination leaves the workspace and the guard refuses it;
    // one level down the destination IS the root, which exists. The tighten must
    // not quietly unify the two answers.
    await expect(renameWorkspacePath(refFor(root), "top.txt", "..")).rejects.toThrow(
      "invalid_name",
    );
    await expect(renameWorkspacePath(refFor(root), "sub/nested.txt", "..")).rejects.toThrow(
      "name_exists",
    );
    expect(fs.existsSync(path.join(root, "sub", "nested.txt"))).toBe(true);
  });
});
