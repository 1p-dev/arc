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

  it("explains a reaped rclone job without calling it a failure", () => {
    // Both spellings mean "the job finished and its result expired before it
    // was read": the new one on rows the fix writes, the old one on rows that
    // predate it. Neither is a failure -- rclone only reaps finished jobs.
    const expected = {
      kind: "service",
      message: "Result unconfirmed — the sync finished but its outcome expired before it could be read (usually a restart). The next sync settles it.",
    };
    expect(classifySyncError("rclone_job_reaped_outcome_unknown")).toEqual({
      ...expected,
      detail: "rclone_job_reaped_outcome_unknown",
    });
    expect(classifySyncError("rclone_job_evicted_before_completion")).toEqual({
      ...expected,
      detail: "rclone_job_evicted_before_completion",
    });
  });
});
