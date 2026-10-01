import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { chatAttachmentLocationHint } from "./chat-attachment-location.js";
import { createHostWorkspaceReadTool, workspaceIdPathHint } from "./pi-tools.read.js";

describe("workspaceIdPathHint", () => {
  it("names the mistake for a path built from a workspace id", () => {
    // The observed failure: given a reference carrying both a workspaceId and
    // a workspace-relative path, the model joins them onto the real workspaces
    // directory. Nothing escapes the sandbox root there, so the boundary check
    // never sees it and the file is simply missing.
    expect(
      workspaceIdPathHint(
        "/home/operator/.openclaw/workspaces/e8151e04-a27f-4abb-aa7f-a253b0e27170/attachments/x.pdf",
      ),
    ).toMatch(/workspace id is not a directory name/);
  });

  it("catches the fabricated absolute form too", () => {
    expect(workspaceIdPathHint("/workspaces/e8151e04-a27f-4abb-aa7f-a253b0e27170/a.png")).toBeDefined();
  });

  it("catches a short id", () => {
    expect(workspaceIdPathHint("/workspaces/e8151e04/a.png")).toBeDefined();
  });

  it("leaves a real agent workspace alone", () => {
    // `workspaces/main` is a legitimate directory. A missing file under it is
    // an ordinary miss and must not collect advice about ids.
    expect(workspaceIdPathHint("/home/operator/.openclaw/workspaces/main/notes.md")).toBeUndefined();
  });

  it("leaves an ordinary path alone", () => {
    expect(workspaceIdPathHint("attachments/2026/aug/11/x.pdf")).toBeUndefined();
    expect(workspaceIdPathHint("/etc/passwd")).toBeUndefined();
  });
});

describe("a read that misses a chat attachment", () => {
  it("says where this chat's attachments are, so the next try is the right path", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "read-attachment-hint-"));
    try {
      const tool = createHostWorkspaceReadTool(root);
      const missed = await tool
        .execute("t1", { path: "media/inbound/report.pdf" }, undefined)
        .then((result) => JSON.stringify(result))
        .catch((error: unknown) => (error instanceof Error ? error.message : String(error)));

      expect(missed).toContain(path.join(root, "media", "inbound"));
      expect(missed).toContain(path.join(root, "attachments"));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("opens the path a message gives, relative to the workspace", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "read-attachment-hint-"));
    try {
      await fs.mkdir(path.join(root, "media", "inbound"), { recursive: true });
      await fs.writeFile(
        path.join(root, "media", "inbound", "notes---6f1c2d3e-0000-4000-8000-000000000001.txt"),
        "minutes",
      );
      const tool = createHostWorkspaceReadTool(root);

      const result = await tool.execute(
        "t1",
        { path: "media/inbound/notes---6f1c2d3e-0000-4000-8000-000000000001.txt" },
        undefined,
      );

      expect(JSON.stringify(result)).toContain("minutes");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("leaves a miss anywhere else as it was", () => {
    expect(chatAttachmentLocationHint("notes/today.md", "/ws")).toBeUndefined();
    expect(chatAttachmentLocationHint("/ws/media/inbound/x.pdf", "/ws")).toContain("/ws/media/inbound");
    expect(chatAttachmentLocationHint("attachments/2026/oct/02/x.jpg")).toBeDefined();
  });
});
