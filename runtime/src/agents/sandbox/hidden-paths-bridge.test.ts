import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHostSandboxFsBridge } from "../test-helpers/host-sandbox-fs-bridge.js";
import { SandboxPathEscapeError, type SandboxFsBridge } from "./fs-bridge.js";
import { hidePathsFromFsBridge } from "./hidden-paths-bridge.js";

/**
 * A guard that hides paths judges each one where its symlinks lead. When the
 * backend cannot answer that (a remote command failed, timed out, or could not
 * search a directory on the way), the path is hidden for that operation and a
 * listing lists nothing: following on the lexical check alone is what the
 * second check exists to prevent (A4 review, round 2). The bridge's own escape
 * refusal is not "no answer": the operation repeats it.
 */
describe("a path the backend cannot place", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "hidden-paths-"));
    fs.mkdirSync(path.join(root, "KNOWLEDGE"));
    fs.writeFileSync(path.join(root, "KNOWLEDGE", "hours.md"), "open nine to five\n");
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** The host bridge, with a `canonicalPath` that throws `error` and a ranged read. */
  function bridgeWhoseCanonicalPathThrows(error: Error): SandboxFsBridge {
    const base = createHostSandboxFsBridge(root);
    return {
      ...base,
      readFileRange: async (params) =>
        (await base.readFile(params)).subarray(params.offset, params.offset + params.length),
      canonicalPath: async () => {
        throw error;
      },
    };
  }

  it("is hidden from every read and from a listing when the answer fails", async () => {
    const guarded = hidePathsFromFsBridge(
      bridgeWhoseCanonicalPathThrows(new Error("ssh: connect timed out")),
      () => false,
    );

    await expect(guarded.readFile({ filePath: "KNOWLEDGE/hours.md", cwd: root })).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(
      guarded.readFileRange!({ filePath: "KNOWLEDGE/hours.md", cwd: root, offset: 0, length: 4 }),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await expect(guarded.stat({ filePath: "KNOWLEDGE/hours.md", cwd: root })).resolves.toBeNull();
    await expect(guarded.listFiles!({ dir: "KNOWLEDGE", cwd: root, maxFiles: 10 })).resolves.toEqual([]);
  });

  it("is left to the operation when the answer is the bridge's own escape refusal", async () => {
    const guarded = hidePathsFromFsBridge(
      bridgeWhoseCanonicalPathThrows(new SandboxPathEscapeError("Sandbox path escapes allowed mounts; cannot resolve")),
      () => false,
    );

    // The operation runs and answers for itself: here the file is real, so it reads.
    await expect(guarded.readFile({ filePath: "KNOWLEDGE/hours.md", cwd: root })).resolves.toEqual(
      Buffer.from("open nine to five\n"),
    );
  });

  it("is judged in full when a caller says noFollow to a backend that follows links anyway", async () => {
    fs.writeFileSync(path.join(root, "secret.txt"), "another chat's file");
    fs.symlinkSync("secret.txt", path.join(root, "KNOWLEDGE", "notes.md"));
    fs.symlinkSync(root, path.join(root, "KNOWLEDGE", "up"));
    // Hidden where it really is, so only the link-resolved spelling names it.
    const guarded = hidePathsFromFsBridge(
      createHostSandboxFsBridge(root),
      (resolved) => resolved.containerPath === "/workspace/secret.txt",
    );

    await expect(guarded.readFile({ filePath: "KNOWLEDGE/notes.md", cwd: root, noFollow: true })).rejects.toMatchObject(
      { code: "ENOENT" },
    );
    await expect(guarded.stat({ filePath: "KNOWLEDGE/notes.md", cwd: root, noFollow: true })).resolves.toBeNull();
    expect(await guarded.listFiles!({ dir: "KNOWLEDGE/up", cwd: root, maxFiles: 10, noFollow: true })).not.toContain(
      "secret.txt",
    );
  });

  it("prunes excluded subtrees before applying the file limit on host listings", async () => {
    const skipped = path.join(root, "attachments");
    fs.mkdirSync(skipped, { recursive: true });
    for (let i = 0; i < 15; i += 1) {
      fs.writeFileSync(path.join(skipped, `item-${i}.txt`), "x");
    }
    const guarded = hidePathsFromFsBridge(
      createHostSandboxFsBridge(root),
      (resolved) => resolved.relativePath.startsWith("attachments/"),
      (listedBase) => (listedBase.relativePath === "" ? { skipDirs: ["attachments"] } : undefined),
    );

    const listed = await guarded.listFiles!({ dir: ".", cwd: root, maxFiles: 5 });

    expect(listed).toEqual(["KNOWLEDGE/hours.md"]);
  });
});
