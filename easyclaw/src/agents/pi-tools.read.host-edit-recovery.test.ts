/**
 * Tests for edit tool post-write recovery: when the upstream library throws after
 * having already written the file (e.g. generateDiffString fails), we catch and
 * if the file on disk contains the intended newText we return success (#32333).
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { wrapHostEditToolWithPostWriteRecovery } from "./pi-tools.host-edit.js";
import type { AnyAgentTool } from "./pi-tools.types.js";

const POST_WRITE_ERROR = "Simulated post-write failure (e.g. generateDiffString)";

function createThrowingHostEditTool(root: string, beforeThrow?: () => Promise<void>): AnyAgentTool {
  const base = {
    name: "edit",
    description: "test edit tool",
    parameters: { type: "object", properties: {} },
    execute: vi.fn(async () => {
      await beforeThrow?.();
      throw new Error(POST_WRITE_ERROR);
    }),
  } as unknown as AnyAgentTool;
  return wrapHostEditToolWithPostWriteRecovery(base, root);
}

describe("host edit post-write recovery", () => {
  let tmpDir = "";

  afterEach(async () => {
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true });
      tmpDir = "";
    }
  });

  it("returns success when upstream throws but file has newText and no longer has oldText", async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-edit-recovery-"));
    const filePath = path.join(tmpDir, "MEMORY.md");
    const oldText = "# Memory";
    const newText = "Blog Writing";
    await fs.writeFile(filePath, `\n\n${oldText}\n`, "utf-8");

    const tool = createThrowingHostEditTool(tmpDir, async () => {
      await fs.writeFile(filePath, `\n\n${newText}\n`, "utf-8");
    });
    const result = await tool.execute("call-1", { path: filePath, oldText, newText }, undefined);

    expect(result).toBeDefined();
    const content = Array.isArray((result as { content?: unknown }).content)
      ? (result as { content: Array<{ type?: string; text?: string }> }).content
      : [];
    const textBlock = content.find((b) => b?.type === "text" && typeof b.text === "string");
    expect(textBlock?.text).toContain("Successfully replaced text");
  });

  it("rethrows when file on disk does not contain newText", async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-edit-recovery-"));
    const filePath = path.join(tmpDir, "other.md");
    await fs.writeFile(filePath, "unchanged content", "utf-8");

    const tool = createThrowingHostEditTool(tmpDir);
    await expect(
      tool.execute("call-1", { path: filePath, oldText: "x", newText: "never-written" }, undefined),
    ).rejects.toThrow("Simulated post-write failure");
  });

  it("rethrows when file still contains oldText (pre-write failure; avoid false success)", async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-edit-recovery-"));
    const filePath = path.join(tmpDir, "pre-write-fail.md");
    const oldText = "replace me";
    const newText = "new content";
    await fs.writeFile(filePath, `before ${oldText} after ${newText}`, "utf-8");

    const tool = createThrowingHostEditTool(tmpDir);
    await expect(
      tool.execute("call-1", { path: filePath, oldText, newText }, undefined),
    ).rejects.toThrow("Simulated post-write failure");
  });

  it("rethrows when oldText was absent and newText already existed before execution", async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-edit-recovery-"));
    const filePath = path.join(tmpDir, "already-final.md");
    await fs.writeFile(filePath, "new content", "utf-8");

    const tool = createThrowingHostEditTool(tmpDir);
    await expect(
      tool.execute(
        "call-ambiguous",
        { path: filePath, oldText: "missing content", newText: "new content" },
        undefined,
      ),
    ).rejects.toThrow("Simulated post-write failure");
  });

  it("rethrows when a post-write failure also changed CRLF line endings", async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-edit-recovery-"));
    const filePath = path.join(tmpDir, "line-endings.md");
    await fs.writeFile(filePath, "old heading\r\nfooter\r\n", "utf-8");

    const tool = createThrowingHostEditTool(tmpDir, async () => {
      await fs.writeFile(filePath, "new heading\nfooter\n", "utf-8");
    });
    await expect(
      tool.execute(
        "call-line-endings",
        { path: filePath, oldText: "old heading", newText: "new heading" },
        undefined,
      ),
    ).rejects.toThrow("Simulated post-write failure");
  });

  it("recovers a completed batched edit", async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-edit-recovery-"));
    const filePath = path.join(tmpDir, "batch.md");
    await fs.writeFile(filePath, "old heading\nold footer\n", "utf-8");

    const tool = createThrowingHostEditTool(tmpDir, async () => {
      await fs.writeFile(filePath, "new heading\nnew footer\n", "utf-8");
    });
    const result = await tool.execute(
      "call-batch",
      {
        path: filePath,
        edits: [
          { oldText: "old heading", newText: "new heading" },
          { oldText: "old footer", newText: "new footer" },
        ],
      },
      undefined,
    );

    const content = (result as { content: Array<{ type?: string; text?: string }> }).content;
    expect(content[0]?.text).toContain("Successfully replaced 2 blocks");
  });
});
