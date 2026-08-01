import { describe, expect, it } from "vitest";

import { classifySyncError } from "../../plugin/src/tools/workspace-mounts.js";

describe("workspace mount error classification", () => {
  it("explains a Google Drive parent-folder permission failure", () => {
    const raw = "Failed to make directory: googleapi: Error 403: Insufficient permissions for the specified parent., insufficientParentPermissions";

    expect(classifySyncError(raw)).toEqual({
      kind: "permissions",
      message: "Failed: Google Drive is connected, but this account cannot create folders here. Give it Editor access, or Content manager or Manager access for a Shared Drive, then sync again.",
      detail: raw,
    });
  });

  it("explains an rclone job that disappeared before completion", () => {
    expect(classifySyncError("rclone_job_evicted_before_completion")).toEqual({
      kind: "service",
      message: "Failed: the cloud sync result was lost before completion could be confirmed. Use Sync now to retry. Repeated failures pause automatic sync.",
      detail: "rclone_job_evicted_before_completion",
    });
  });
});
