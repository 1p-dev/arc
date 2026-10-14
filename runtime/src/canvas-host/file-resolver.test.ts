import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { normalizeUrlPath, resolveFileWithinRoot } from "./file-resolver.js";

// The canvas host's static file server. Its traversal and symlink refusals were
// only ever exercised through the A2UI scaffold test, which went with the Canvas
// A2UI bundle (operator ruling 2026-08-30); they are a security boundary for the
// canvas root that stays, so they are pinned here against the module itself.
describe("canvas host file resolver", () => {
  let root = "";
  let outside = "";

  beforeAll(async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-canvas-resolver-"));
    root = path.join(dir, "root");
    outside = path.join(dir, "secret.txt");
    await fs.mkdir(path.join(root, "sub"), { recursive: true });
    await fs.writeFile(path.join(root, "index.html"), "<html>root</html>", "utf8");
    await fs.writeFile(path.join(root, "app.js"), "console.log(1);", "utf8");
    await fs.writeFile(path.join(root, "sub", "index.html"), "<html>sub</html>", "utf8");
    await fs.writeFile(outside, "top secret", "utf8");
    await fs.symlink(outside, path.join(root, "escape.txt"));
    root = await fs.realpath(root);
  });

  afterAll(async () => {
    await fs.rm(path.dirname(root), { recursive: true, force: true });
  });

  async function read(urlPath: string): Promise<string | null> {
    const result = await resolveFileWithinRoot(root, urlPath);
    if (!result) {
      return null;
    }
    try {
      return await result.handle.readFile({ encoding: "utf8" });
    } finally {
      await result.handle.close().catch(() => {});
    }
  }

  it("normalises a url path to a rooted, decoded, collapsed path", () => {
    expect(normalizeUrlPath("/a/./b")).toBe("/a/b");
    expect(normalizeUrlPath("a/b")).toBe("/a/b");
    expect(normalizeUrlPath("")).toBe("/");
    expect(normalizeUrlPath("/a%2Fb")).toBe("/a/b");
    expect(normalizeUrlPath("/a/b/..")).toBe("/a");
  });

  it("serves a file, and a directory or trailing slash as its index", async () => {
    // The control: these are the reads the refusals below must not be confused
    // with. If the fixture were unreadable every refusal case would pass vacuously.
    await expect(read("/app.js")).resolves.toBe("console.log(1);");
    await expect(read("/")).resolves.toBe("<html>root</html>");
    await expect(read("/sub/")).resolves.toBe("<html>sub</html>");
    await expect(read("/sub")).resolves.toBe("<html>sub</html>");
  });

  it("refuses a path that climbs out of the root, encoded or not", async () => {
    await expect(read("/../secret.txt")).resolves.toBeNull();
    await expect(read("/%2e%2e%2fsecret.txt")).resolves.toBeNull();
    await expect(read("/sub/../../secret.txt")).resolves.toBeNull();
  });

  it("refuses a symlink even when it resolves to a readable file", async () => {
    // Proof the target really is readable, so the refusal is the resolver's.
    await expect(fs.readFile(outside, "utf8")).resolves.toBe("top secret");
    await expect(read("/escape.txt")).resolves.toBeNull();
  });

  it("answers null for a file that is not there", async () => {
    await expect(read("/nope.js")).resolves.toBeNull();
    await expect(read("/nowhere/")).resolves.toBeNull();
  });
});
