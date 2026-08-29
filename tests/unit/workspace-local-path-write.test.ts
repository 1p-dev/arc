import * as nodeFs from "node:fs/promises";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { writeWorkspaceFileFromLocalPath } from "../../easyclaw/src/workspaces/files.js";

let directory = "";
let workspacePath = "";
let sourcePath = "";

beforeEach(async () => {
  directory = await nodeFs.mkdtemp(nodePath.join(nodeOs.tmpdir(), "workspace-local-upload-"));
  workspacePath = nodePath.join(directory, "workspace");
  sourcePath = nodePath.join(directory, "upload.part");
  await nodeFs.mkdir(workspacePath, { recursive: true });
});

afterEach(async () => {
  await nodeFs.rm(directory, { recursive: true, force: true });
});

function workspaceRef() {
  return { provider: "local" as const, uri: workspacePath };
}

describe("workspace local-path upload commit", () => {
  it("publishes a missing destination completely and without a staging artefact", async () => {
    const bytes = Buffer.from("complete upload bytes");
    await nodeFs.writeFile(sourcePath, bytes);

    const result = await writeWorkspaceFileFromLocalPath(
      workspaceRef(),
      "recordings/note.webm",
      sourcePath,
      false,
    );

    const targetPath = nodePath.join(workspacePath, "recordings", "note.webm");
    expect(await nodeFs.readFile(targetPath)).toEqual(bytes);
    expect(await nodeFs.readFile(sourcePath)).toEqual(bytes);
    expect(result).toMatchObject({
      root: workspacePath,
      path: "recordings/note.webm",
      fileName: "note.webm",
      size: bytes.length,
    });
    expect(await nodeFs.readdir(nodePath.dirname(targetPath))).toEqual(["note.webm"]);
  });

  it("accepts an identical committed destination without writing it again", async () => {
    const bytes = Buffer.from("already committed bytes");
    const targetPath = nodePath.join(workspacePath, "recordings", "note.webm");
    await nodeFs.mkdir(nodePath.dirname(targetPath), { recursive: true });
    await Promise.all([
      nodeFs.writeFile(sourcePath, bytes),
      nodeFs.writeFile(targetPath, bytes),
    ]);
    const preservedTime = new Date("2020-01-02T03:04:05.000Z");
    await nodeFs.utimes(targetPath, preservedTime, preservedTime);
    const before = await nodeFs.stat(targetPath);

    const result = await writeWorkspaceFileFromLocalPath(
      workspaceRef(),
      "recordings/note.webm",
      sourcePath,
      false,
    );

    const after = await nodeFs.stat(targetPath);
    expect(await nodeFs.readFile(targetPath)).toEqual(bytes);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(result.modifiedAt).toBe(after.mtime.toISOString());
  });

  it("never overwrites a differing destination during no-overwrite recovery", async () => {
    const uploaded = Buffer.from("uploaded bytes");
    const userData = Buffer.from("newer user data");
    const targetPath = nodePath.join(workspacePath, "recordings", "note.webm");
    await nodeFs.mkdir(nodePath.dirname(targetPath), { recursive: true });
    await Promise.all([
      nodeFs.writeFile(sourcePath, uploaded),
      nodeFs.writeFile(targetPath, userData),
    ]);
    const before = await nodeFs.stat(targetPath);

    await expect(
      writeWorkspaceFileFromLocalPath(
        workspaceRef(),
        "recordings/note.webm",
        sourcePath,
        false,
      ),
    ).rejects.toThrow("workspace_file_exists");

    const after = await nodeFs.stat(targetPath);
    expect(await nodeFs.readFile(targetPath)).toEqual(userData);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(await nodeFs.readdir(nodePath.dirname(targetPath))).toEqual(["note.webm"]);
  });

  it("keeps explicit overwrite behaviour while replacing through a complete staging file", async () => {
    const uploaded = Buffer.from("replacement bytes");
    const targetPath = nodePath.join(workspacePath, "recordings", "note.webm");
    await nodeFs.mkdir(nodePath.dirname(targetPath), { recursive: true });
    await Promise.all([
      nodeFs.writeFile(sourcePath, uploaded),
      nodeFs.writeFile(targetPath, "old bytes"),
    ]);

    const result = await writeWorkspaceFileFromLocalPath(
      workspaceRef(),
      "recordings/note.webm",
      sourcePath,
      true,
    );

    expect(await nodeFs.readFile(targetPath)).toEqual(uploaded);
    expect(result.size).toBe(uploaded.length);
    expect(await nodeFs.readdir(nodePath.dirname(targetPath))).toEqual(["note.webm"]);
  });

  it.each([false, true])(
    "rejects a destination beneath a symlink or junction that leaves the workspace (overwrite=%s)",
    async (overwrite) => {
      const outsidePath = nodePath.join(directory, "outside");
      const linkedParent = nodePath.join(workspacePath, "recordings");
      await Promise.all([
        nodeFs.mkdir(outsidePath, { recursive: true }),
        nodeFs.writeFile(sourcePath, "uploaded bytes"),
      ]);
      await nodeFs.symlink(
        outsidePath,
        linkedParent,
        process.platform === "win32" ? "junction" : "dir",
      );

      await expect(
        writeWorkspaceFileFromLocalPath(
          workspaceRef(),
          "recordings/note.webm",
          sourcePath,
          overwrite,
        ),
      ).rejects.toThrow("invalid_workspace_path");

      expect(await nodeFs.readdir(outsidePath)).toEqual([]);
    },
  );

  it.each([false, true])(
    "rejects a parent symlink or junction rebind immediately before publication (overwrite=%s)",
    async (overwrite) => {
      const parentPath = nodePath.join(workspacePath, "recordings");
      const displacedParentPath = nodePath.join(workspacePath, "recordings-before-rebind");
      const outsidePath = nodePath.join(directory, "outside");
      await Promise.all([
        nodeFs.mkdir(parentPath, { recursive: true }),
        nodeFs.mkdir(outsidePath, { recursive: true }),
        nodeFs.writeFile(sourcePath, "uploaded bytes"),
      ]);
      let sentinelPath = "";

      await expect(
        writeWorkspaceFileFromLocalPath(
          workspaceRef(),
          "recordings/note.webm",
          sourcePath,
          overwrite,
          async () => {
            const stagingName = (await nodeFs.readdir(parentPath)).find((name) =>
              name.endsWith(".uploading"),
            );
            if (!stagingName) throw new Error("missing_test_staging_file");
            await nodeFs.rename(parentPath, displacedParentPath);
            sentinelPath = nodePath.join(outsidePath, stagingName);
            await nodeFs.writeFile(sentinelPath, "outside sentinel");
            await nodeFs.symlink(
              outsidePath,
              parentPath,
              process.platform === "win32" ? "junction" : "dir",
            );
          },
        ),
      ).rejects.toThrow("invalid_workspace_path");

      await expect(nodeFs.access(nodePath.join(outsidePath, "note.webm"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(await nodeFs.readFile(sentinelPath, "utf8")).toBe("outside sentinel");
    },
  );

  it("rejects replacement by a different physical parent inside the workspace", async () => {
    const parentPath = nodePath.join(workspacePath, "recordings");
    const displacedParentPath = nodePath.join(workspacePath, "recordings-before-rebind");
    await Promise.all([
      nodeFs.mkdir(parentPath, { recursive: true }),
      nodeFs.writeFile(sourcePath, "uploaded bytes"),
    ]);

    await expect(
      writeWorkspaceFileFromLocalPath(
        workspaceRef(),
        "recordings/note.webm",
        sourcePath,
        false,
        async () => {
          await nodeFs.rename(parentPath, displacedParentPath);
          await nodeFs.mkdir(parentPath);
        },
      ),
    ).rejects.toThrow("workspace_directory_parent_changed");

    await expect(nodeFs.access(nodePath.join(parentPath, "note.webm"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(
      nodeFs.access(nodePath.join(displacedParentPath, "note.webm")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });
});
