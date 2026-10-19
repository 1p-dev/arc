import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTrackedTempDirs } from "../test-utils/tracked-temp-dirs.js";
import { runPinnedWriteHelper } from "./fs-pinned-write-helper.js";

const tempDirs = createTrackedTempDirs();

afterEach(async () => {
  await tempDirs.cleanup();
});

describe("fs pinned write helper", () => {
  it.runIf(process.platform !== "win32")("writes through a pinned parent directory", async () => {
    const root = await tempDirs.make("player-one-fs-pinned-root-");

    const identity = await runPinnedWriteHelper({
      rootPath: root,
      relativeParentPath: "nested/deeper",
      basename: "note.txt",
      mkdir: true,
      mode: 0o600,
      input: {
        kind: "buffer",
        data: "hello",
      },
    });

    await expect(fs.readFile(path.join(root, "nested", "deeper", "note.txt"), "utf8")).resolves.toBe("hello");
    expect(identity.dev).toBeGreaterThanOrEqual(0);
    expect(identity.ino).toBeGreaterThan(0);
  });

  it.runIf(process.platform !== "win32")(
    "rejects symlink-parent writes instead of creating a temp file outside root",
    async () => {
      const root = await tempDirs.make("player-one-fs-pinned-root-");
      const outside = await tempDirs.make("player-one-fs-pinned-outside-");
      await fs.symlink(outside, path.join(root, "alias"));

      await expect(
        runPinnedWriteHelper({
          rootPath: root,
          relativeParentPath: "alias",
          basename: "escape.txt",
          mkdir: false,
          mode: 0o600,
          input: {
            kind: "buffer",
            data: "owned",
          },
        }),
      ).rejects.toThrow();

      await expect(fs.stat(path.join(outside, "escape.txt"))).rejects.toThrow();
      const outsideFiles = await fs.readdir(outside);
      expect(outsideFiles).toEqual([]);
    },
  );

  it.runIf(process.platform !== "win32")(
    "runs isolated, so a sitecustomize on PYTHONPATH never loads in the gateway's python (#14)",
    async () => {
      // The image puts an agent-writable tools dir on PYTHONPATH. Without -I,
      // python imports a sitecustomize it finds there at startup, as the gateway.
      const root = await tempDirs.make("player-one-fs-pinned-root-");
      const pyPath = await tempDirs.make("player-one-fs-pinned-pythonpath-");
      const marker = path.join(pyPath, "pwned.txt");
      await fs.writeFile(
        path.join(pyPath, "sitecustomize.py"),
        `open(${JSON.stringify(marker)}, "w").write("ran")
`,
        "utf8",
      );
      const savedPythonPath = process.env.PYTHONPATH;
      process.env.PYTHONPATH = pyPath;
      try {
        await runPinnedWriteHelper({
          rootPath: root,
          relativeParentPath: "",
          basename: "note.txt",
          mkdir: true,
          mode: 0o600,
          input: { kind: "buffer", data: "hello" },
        });
      } finally {
        if (savedPythonPath === undefined) {
          delete process.env.PYTHONPATH;
        } else {
          process.env.PYTHONPATH = savedPythonPath;
        }
      }

      await expect(fs.readFile(path.join(root, "note.txt"), "utf8")).resolves.toBe("hello");
      // -I ignored PYTHONPATH, so the sitecustomize did not run.
      await expect(fs.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it.runIf(process.platform !== "win32")("accepts streamed input", async () => {
    const root = await tempDirs.make("player-one-fs-pinned-root-");
    const sourcePath = path.join(await tempDirs.make("player-one-fs-pinned-src-"), "source.txt");
    await fs.writeFile(sourcePath, "streamed", "utf8");
    const sourceHandle = await fs.open(sourcePath, "r");
    try {
      await runPinnedWriteHelper({
        rootPath: root,
        relativeParentPath: "",
        basename: "stream.txt",
        mkdir: true,
        mode: 0o600,
        input: {
          kind: "stream",
          stream: sourceHandle.createReadStream(),
        },
      });
    } finally {
      await sourceHandle.close();
    }

    await expect(fs.readFile(path.join(root, "stream.txt"), "utf8")).resolves.toBe("streamed");
  });
});
