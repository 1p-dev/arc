import { describe, expect, it } from "vitest";
import { workspaceIdPathHint } from "./pi-tools.read.js";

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
