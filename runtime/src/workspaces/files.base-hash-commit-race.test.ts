import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Second-check refusal right before the guarded rename.
 *
 * `commitGuardedWriteThroughPin` checks `baseHash` before staging and again
 * immediately before `renameSync`. Here an external writer mutates or deletes
 * the target file right after the staged `.writing` file is written (so the
 * first check passed). The second check must refuse without renaming over the
 * newer bytes, and the `finally` block must leave no `.writing` file behind.
 */

const fsHook = vi.hoisted(() => ({
  afterStagedWrite: undefined as undefined | ((stagedPath: string) => void),
}));

vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const writeFileSync = (...args: Parameters<typeof actual.writeFileSync>) => {
    actual.writeFileSync(...args);
    const target = typeof args[0] === "string" ? args[0] : "";
    if (target.endsWith(".writing")) {
      fsHook.afterStagedWrite?.(target);
    }
  };
  return { ...actual, writeFileSync, default: { ...actual, writeFileSync } };
});

const { writeWorkspaceFileFromBase64 } = await import("./files.js");
const { revalidateWorkspaceCommit } = await import("./tools/shared.js");

let workspaceRoot = "";

function sha256(text: string): string {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

beforeEach(() => {
  fsHook.afterStagedWrite = undefined;
  workspaceRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ws-base-hash-race-")));
});

afterEach(() => {
  fsHook.afterStagedWrite = undefined;
  fs.rmSync(workspaceRoot, { recursive: true, force: true });
});

describe("writeWorkspaceFileFromBase64 second baseHash check before rename", () => {
  it("keeps the competing file whole and leaves no temporary file when the target changes during staging", async () => {
    const file = path.join(workspaceRoot, "note.md");
    fs.writeFileSync(file, "before\n");
    let raced = false;
    fsHook.afterStagedWrite = () => {
      if (!raced) {
        raced = true;
        fs.writeFileSync(file, "other program wrote this\n");
      }
    };

    await expect(
      writeWorkspaceFileFromBase64(
        { provider: "local", uri: workspaceRoot },
        "note.md",
        Buffer.from("my edit\n").toString("base64"),
        true,
        revalidateWorkspaceCommit,
        { baseHash: sha256("before\n") },
      ),
    ).rejects.toThrow("workspace_file_changed");

    expect(raced).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe("other program wrote this\n");
    expect(fs.readdirSync(workspaceRoot)).toEqual(["note.md"]);
  });

  it("refuses workspace_file_gone and leaves no temporary file when the target is deleted during staging", async () => {
    const file = path.join(workspaceRoot, "note.md");
    fs.writeFileSync(file, "before\n");
    let raced = false;
    fsHook.afterStagedWrite = () => {
      if (!raced) {
        raced = true;
        fs.unlinkSync(file);
      }
    };

    await expect(
      writeWorkspaceFileFromBase64(
        { provider: "local", uri: workspaceRoot },
        "note.md",
        Buffer.from("my edit\n").toString("base64"),
        true,
        revalidateWorkspaceCommit,
        { baseHash: sha256("before\n") },
      ),
    ).rejects.toThrow("workspace_file_gone");

    expect(raced).toBe(true);
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.readdirSync(workspaceRoot)).toEqual([]);
  });

  it("enforces baseHash even when beforeCommit is omitted", async () => {
    const ref = { provider: "local" as const, uri: workspaceRoot };
    const file = path.join(workspaceRoot, "direct.md");
    fs.writeFileSync(file, "current\n");

    await expect(
      writeWorkspaceFileFromBase64(ref, "direct.md", Buffer.from("next\n").toString("base64"), true, undefined, {
        baseHash: sha256("stale\n"),
      }),
    ).rejects.toThrow("workspace_file_changed");
    expect(fs.readFileSync(file, "utf8")).toBe("current\n");

    await expect(
      writeWorkspaceFileFromBase64(ref, "direct.md", Buffer.from("next\n").toString("base64"), true, undefined, {
        baseHash: null,
      }),
    ).rejects.toThrow("workspace_file_exists");
    expect(fs.readFileSync(file, "utf8")).toBe("current\n");

    await expect(
      writeWorkspaceFileFromBase64(
        ref,
        "missing-parent/direct.md",
        Buffer.from("next\n").toString("base64"),
        true,
        undefined,
        { baseHash: sha256("before\n") },
      ),
    ).rejects.toThrow("workspace_file_gone");
    expect(fs.existsSync(path.join(workspaceRoot, "missing-parent"))).toBe(false);
  });
});
