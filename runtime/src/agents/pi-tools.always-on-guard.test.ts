import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHostWorkspaceEditTool, createHostWorkspaceWriteTool } from "./pi-tools.read.js";

/**
 * Operator decision of 2026-09-25: an agent's own write or edit that would
 * leave an always-on file in its workspace (AGENTS.md, ROLE.md and the other
 * startup files) over the instruction limit is refused before anything is
 * written, with the size, the limit and what to cut, so the agent fixes it.
 */

let workspace: string;

beforeEach(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), "always-on-guard-"));
});

afterEach(async () => {
  await fs.rm(workspace, { recursive: true, force: true });
});

const REFUSAL =
  "AGENTS.md is 27,310 characters; the limit is 25,000. Shorten it by 2,310 characters " +
  "(move detail into a skill or a referenced file) and save again.";

describe("an agent's own edits of an always-on file", () => {
  it("refuses a write of AGENTS.md over the limit, and writes nothing", async () => {
    const target = path.join(workspace, "AGENTS.md");

    await expect(
      createHostWorkspaceWriteTool(workspace).execute("w", { path: target, content: "x".repeat(27_310) }),
    ).rejects.toThrow(REFUSAL);
    await expect(fs.access(target)).rejects.toThrow();
  });

  it("refuses an edit that leaves AGENTS.md over the limit, and keeps the file as it was", async () => {
    const target = path.join(workspace, "AGENTS.md");
    await fs.writeFile(target, "Rule one.\n");

    await expect(
      createHostWorkspaceEditTool(workspace).execute("e", {
        path: target,
        oldText: "Rule one.",
        newText: "x".repeat(27_310),
      }),
    ).rejects.toThrow(REFUSAL);
    await expect(fs.readFile(target, "utf8")).resolves.toBe("Rule one.\n");
  });

  it("refuses ROLE.md the same way, and leaves every other file alone", async () => {
    await expect(
      createHostWorkspaceWriteTool(workspace).execute("w", {
        path: path.join(workspace, "ROLE.md"),
        content: "r".repeat(25_001),
      }),
    ).rejects.toThrow("ROLE.md is 25,001 characters; the limit is 25,000. Shorten it by 1 characters");

    const notes = path.join(workspace, "NOTES.md");
    const nested = path.join(workspace, "docs", "AGENTS.md");
    await createHostWorkspaceWriteTool(workspace).execute("w", { path: notes, content: "n".repeat(30_000) });
    await createHostWorkspaceWriteTool(workspace).execute("w", { path: nested, content: "n".repeat(30_000) });
    await expect(fs.readFile(notes, "utf8")).resolves.toHaveLength(30_000);
    await expect(fs.readFile(nested, "utf8")).resolves.toHaveLength(30_000);
  });

  it("writes an AGENTS.md at the limit", async () => {
    const target = path.join(workspace, "AGENTS.md");
    await createHostWorkspaceWriteTool(workspace).execute("w", { path: target, content: "x".repeat(25_000) });
    await expect(fs.readFile(target, "utf8")).resolves.toHaveLength(25_000);
  });
});
