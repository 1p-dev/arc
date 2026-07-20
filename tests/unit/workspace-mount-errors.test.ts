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
});
