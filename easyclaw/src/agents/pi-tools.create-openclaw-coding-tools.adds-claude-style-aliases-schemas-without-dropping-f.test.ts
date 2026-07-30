import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "@sinclair/typebox";
import { describe, expect, it, vi } from "vitest";
import "./test-helpers/fast-coding-tools.js";
import { __testing, createOpenClawCodingTools } from "./pi-tools.js";
import { expectReadWriteEditTools } from "./test-helpers/pi-tools-fs-helpers.js";

describe("createOpenClawCodingTools", () => {
  it("accepts Claude Code parameter aliases for read/write/edit", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-alias-"));
    try {
      const tools = createOpenClawCodingTools({ workspaceDir: tmpDir });
      const { readTool, writeTool, editTool } = expectReadWriteEditTools(tools);

      const filePath = "alias-test.txt";
      await writeTool?.execute("tool-alias-1", {
        file_path: filePath,
        content: "hello world",
      });

      await editTool?.execute("tool-alias-2", {
        file_path: filePath,
        old_string: "world",
        new_string: "universe",
      });

      const result = await readTool?.execute("tool-alias-3", {
        file_path: filePath,
      });

      const textBlocks = result?.content?.filter((block) => block.type === "text") as
        | Array<{ text?: string }>
        | undefined;
      const combinedText = textBlocks?.map((block) => block.text ?? "").join("\n");
      expect(combinedText).toContain("hello universe");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("coerces structured content blocks for write", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-structured-write-"));
    try {
      const tools = createOpenClawCodingTools({ workspaceDir: tmpDir });
      const writeTool = tools.find((tool) => tool.name === "write");
      expect(writeTool).toBeDefined();

      const args = {
        path: "structured-write.js",
        content: [
          { type: "text", text: "const path = require('path');\n" },
          { type: "input_text", text: "const root = path.join(process.env.HOME, 'clawd');\n" },
        ],
      };
      expect(writeTool?.prepareArguments?.(args)).toEqual({
        path: "structured-write.js",
        content:
          "const path = require('path');\nconst root = path.join(process.env.HOME, 'clawd');\n",
      });
      await writeTool?.execute("tool-structured-write", args);

      const written = await fs.readFile(path.join(tmpDir, "structured-write.js"), "utf8");
      expect(written).toBe(
        "const path = require('path');\nconst root = path.join(process.env.HOME, 'clawd');\n",
      );
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("allows write to create an empty file", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-empty-write-"));
    try {
      const tools = createOpenClawCodingTools({ workspaceDir: tmpDir });
      const writeTool = tools.find((tool) => tool.name === "write");
      expect(writeTool).toBeDefined();

      await writeTool?.execute("tool-empty-write", {
        path: "empty.txt",
        content: "",
      });

      await expect(fs.readFile(path.join(tmpDir, "empty.txt"), "utf8")).resolves.toBe("");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("coerces structured old/new text blocks for edit", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-structured-edit-"));
    try {
      const filePath = path.join(tmpDir, "structured-edit.js");
      await fs.writeFile(filePath, "const value = 'old';\n", "utf8");

      const tools = createOpenClawCodingTools({ workspaceDir: tmpDir });
      const editTool = tools.find((tool) => tool.name === "edit");
      expect(editTool).toBeDefined();

      await editTool?.execute("tool-structured-edit", {
        file_path: "structured-edit.js",
        old_string: [{ type: "text", text: "old" }],
        new_string: [{ kind: "text", value: "new" }],
      });

      const edited = await fs.readFile(filePath, "utf8");
      expect(edited).toBe("const value = 'new';\n");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("executes the canonical batched edit schema without legacy top-level fields", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-batched-edit-"));
    try {
      const filePath = path.join(tmpDir, "batched-edit.txt");
      await fs.writeFile(filePath, "alpha beta gamma\n", "utf8");

      const tools = createOpenClawCodingTools({ workspaceDir: tmpDir });
      const editTool = tools.find((tool) => tool.name === "edit");
      expect(editTool).toBeDefined();

      await editTool?.execute("tool-batched-edit", {
        path: "batched-edit.txt",
        edits: [
          { oldText: "alpha", newText: "one" },
          { oldText: "gamma", newText: "three" },
        ],
      });

      await expect(fs.readFile(filePath, "utf8")).resolves.toBe("one beta three\n");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("deduplicates callers that supply both batched and legacy edit fields", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-dual-edit-"));
    try {
      const filePath = path.join(tmpDir, "dual-edit.txt");
      await fs.writeFile(filePath, "before\n", "utf8");

      const tools = createOpenClawCodingTools({ workspaceDir: tmpDir });
      const editTool = tools.find((tool) => tool.name === "edit");
      expect(editTool).toBeDefined();

      const args = {
        path: "dual-edit.txt",
        oldText: "before",
        newText: "after",
        edits: [{ oldText: "before", newText: "after" }],
      };
      expect(editTool?.prepareArguments?.(args)).toEqual({
        path: "dual-edit.txt",
        edits: [{ oldText: "before", newText: "after" }],
      });
      await editTool?.execute("tool-dual-edit", args);

      await expect(fs.readFile(filePath, "utf8")).resolves.toBe("after\n");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("does not repeat underlying argument preparation during execution", async () => {
    const prepareArguments = vi.fn((args: unknown) => ({
      ...(args as Record<string, unknown>),
      prepared: true,
    }));
    const execute = vi.fn(async (_id, args) => args);
    const tool = {
      name: "write",
      label: "write",
      description: "test",
      parameters: Type.Object({ path: Type.String(), content: Type.String() }),
      prepareArguments,
      execute,
    } as unknown as AgentTool;
    const wrapped = __testing.wrapToolParamNormalization(tool);
    const prepared = wrapped.prepareArguments?.({ file_path: "foo.txt", content: "x" });

    await wrapped.execute("tool-prepare-once", prepared);

    expect(prepareArguments).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledWith(
      "tool-prepare-once",
      { path: "foo.txt", content: "x", prepared: true },
      undefined,
      undefined,
    );
  });
});
