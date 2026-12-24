import { describe, expect, it } from "vitest";
import { workspaceDeletedNotice, workspaceDeleteQuestion } from "@/lib/workspace-delete";

describe("workspace delete words", () => {
  it("asks with what goes and what stays", () => {
    const question = workspaceDeleteQuestion("Reports");
    expect(question).toContain('"Reports"');
    expect(question).toContain("search index");
    expect(question).toContain("files on disk are not deleted");
  });

  it("warns only when the search index was not confirmed removed", () => {
    const deleted = { deleted: true as const, id: "ws-1" };
    expect(workspaceDeletedNotice("Reports", deleted).tone).toBe("success");
    for (const outcome of ["deleted", "gone", "shared", "otherFolder"] as const) {
      expect(workspaceDeletedNotice("Reports", { ...deleted, foldProject: { outcome } }).tone, outcome).toBe("success");
    }
    const failed = workspaceDeletedNotice("Reports", { ...deleted, foldProject: { outcome: "failed", reason: "503" } });
    expect(failed.tone).toBe("warning");
    expect(failed.text).toContain("may still be stored");
  });
});
