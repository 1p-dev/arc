import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureAcpSpawnCwd } from "./acp-spawn-cwd.js";

describe("ensureAcpSpawnCwd", () => {
  let tempRoot = "";

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "acp-spawn-cwd-"));
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it("creates missing nested directories and reports the created path", async () => {
    const requested = path.join(tempRoot, "workspaces", "main", "hello-world");

    const result = await ensureAcpSpawnCwd(requested);

    expect(result).toEqual({ ok: true, cwd: requested });
    const stat = await fs.stat(requested);
    expect(stat.isDirectory()).toBe(true);
  });

  it("is idempotent for an existing directory", async () => {
    const result = await ensureAcpSpawnCwd(tempRoot);

    expect(result).toEqual({ ok: true, cwd: tempRoot });
  });

  it("returns a plain error when the directory cannot be created", async () => {
    const blockingFile = path.join(tempRoot, "not-a-dir");
    await fs.writeFile(blockingFile, "x", "utf8");
    const requested = path.join(blockingFile, "child");

    const result = await ensureAcpSpawnCwd(requested);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain(`cwd could not be created: ${requested}`);
      expect(result.error).not.toContain("isolation");
    }
  });
});
