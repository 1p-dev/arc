import { describe, expect, it } from "vitest";
import {
  buildWorkspaceFileEtag,
  WORKSPACE_FILE_CACHE_CONTROL,
} from "../../easyclaw/src/workspaces/file-cache.js";

describe("workspace file HTTP caching", () => {
  it("requires revalidation because workspace files are mutable", () => {
    expect(WORKSPACE_FILE_CACHE_CONTROL).toBe("private, no-cache");
  });

  it("changes the validator after an in-place overwrite", () => {
    const before = buildWorkspaceFileEtag(113_224, 1_721_260_000_000);
    const after = buildWorkspaceFileEtag(113_922, 1_721_260_001_000);
    const sameSizeAfter = buildWorkspaceFileEtag(113_224, 1_721_260_001_000);

    expect(after).not.toBe(before);
    expect(sameSizeAfter).not.toBe(before);
  });
});
