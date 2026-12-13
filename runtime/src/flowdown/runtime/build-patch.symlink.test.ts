import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendReviewAmendment, writeFlowBuildInfo } from "./build-inputs.js";
import { snapshotFlowMdIfChanged } from "./build-patch.js";

let workspace = "";
let outside = "";

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "flow-build-patch-ws-"));
  outside = mkdtempSync(join(tmpdir(), "flow-build-patch-out-"));
});

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe("flowdown build-patch safe workspace file operations", () => {
  it.runIf(process.platform !== "win32")(
    "snapshotFlowMdIfChanged refuses a symlinked backups directory and writes nothing outside the workspace",
    () => {
      const flowDir = join(workspace, "flows", "demo");
      mkdirSync(flowDir, { recursive: true });
      writeFileSync(join(flowDir, "FLOW.md"), "# Flow: demo\n", "utf8");
      symlinkSync(outside, join(flowDir, "backups"));

      snapshotFlowMdIfChanged(flowDir);

      expect(readdirSync(outside)).toEqual([]);
    },
  );

  it.runIf(process.platform !== "win32")(
    "snapshotFlowMdIfChanged refuses a symlinked FLOW.md and copies nothing from outside the workspace",
    () => {
      const flowDir = join(workspace, "flows", "demo");
      mkdirSync(flowDir, { recursive: true });
      const outsideSecret = join(outside, "secret.md");
      writeFileSync(outsideSecret, "PRIVATE SECRET\n", "utf8");
      symlinkSync(outsideSecret, join(flowDir, "FLOW.md"));

      snapshotFlowMdIfChanged(flowDir);

      expect(readdirSync(flowDir)).toEqual(["FLOW.md"]);
    },
  );

  it("snapshotFlowMdIfChanged snapshots an ordinary FLOW.md once and stays idempotent", () => {
    const flowDir = join(workspace, "flows", "demo");
    mkdirSync(flowDir, { recursive: true });
    writeFileSync(join(flowDir, "FLOW.md"), "# Flow: demo\n", "utf8");

    snapshotFlowMdIfChanged(flowDir);
    const firstBackups = readdirSync(join(flowDir, "backups"));
    expect(firstBackups).toHaveLength(1);
    expect(readFileSync(join(flowDir, "backups", firstBackups[0]!), "utf8")).toBe("# Flow: demo\n");

    snapshotFlowMdIfChanged(flowDir);
    expect(readdirSync(join(flowDir, "backups"))).toEqual(firstBackups);
  });

  it.runIf(process.platform !== "win32")(
    "appendReviewAmendment and writeFlowBuildInfo never follow symlinks at REVIEW.md or build-info.json",
    () => {
      const flowDir = join(workspace, "flows", "demo");
      mkdirSync(flowDir, { recursive: true });
      const outsideReview = join(outside, "review.txt");
      const outsideInfo = join(outside, "info.json");
      writeFileSync(outsideReview, "untouched-review\n", "utf8");
      writeFileSync(outsideInfo, '{"untouched":true}\n', "utf8");
      symlinkSync(outsideReview, join(flowDir, "REVIEW.md"));
      symlinkSync(outsideInfo, join(flowDir, "build-info.json"));

      appendReviewAmendment(flowDir, "updated threshold", ["threshold"]);
      writeFlowBuildInfo(
        flowDir,
        {
          id: "b1",
          flowName: "demo",
          workspaceId: "ws-1",
          executionProjectId: null,
          shape: "state-machine",
          status: "built",
          createdAt: "2026-12-13T00:00:00.000Z",
          acceptedAt: "2026-12-13T00:00:00.000Z",
          runtimeVersion: "1.0.0",
          sourceHash: "abc",
          entryPointInputSchema: null,
        } as unknown as Parameters<typeof writeFlowBuildInfo>[1],
        null,
        "flow.patch",
      );

      expect(readFileSync(outsideReview, "utf8")).toBe("untouched-review\n");
      expect(readFileSync(outsideInfo, "utf8")).toBe('{"untouched":true}\n');
    },
  );
});
