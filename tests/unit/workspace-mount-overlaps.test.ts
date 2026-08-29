import { describe, expect, it } from "vitest";

import {
  cleanMountPath,
  defaultLocalSubPathFor,
  describeMountConflict,
  findMountOverlaps,
  pathRelation,
  remoteContainerName,
  type MountPathInfo,
} from "../../plugin/src/tools/workspace-mounts.js";

/**
 * Overlap detection is what stops two shares syncing the same files through two
 * pairs. Overlapping root mounts were one of the attach-flow faults diagnosed on
 * 2026-07-04 (churn, ping-ponged changes), and the rule that came out of it is
 * asymmetric: an overlap inside ONE workspace is a rejection, while the same
 * remote folder reaching two workspaces is legitimate and only warned about.
 *
 * The naming helpers are pinned here too because they have a twin in the UI
 * (ui/src/components/workspace/cloudMountPaths.ts): the container folder a share
 * lands under is a user-visible path, and the two implementations have to agree.
 */

function mount(overrides: Partial<MountPathInfo> = {}): MountPathInfo {
  return {
    id: "mount-1",
    workspaceId: "ws-1",
    remoteId: "remote-1",
    remotePath: "Knowledge",
    localSubPath: "Google Drive/Knowledge",
    ...overrides,
  };
}

describe("mount paths are normalised, never traversed", () => {
  it("unifies separators, collapses slashes and strips the edges", () => {
    expect(cleanMountPath("\\Shared\\\\Docs\\")).toBe("Shared/Docs");
    expect(cleanMountPath("  /Shared//Docs//  ")).toBe("Shared/Docs");
    expect(cleanMountPath("Shared/Docs")).toBe("Shared/Docs");
  });

  it("reads nothing as the root rather than as a missing value", () => {
    expect(cleanMountPath("")).toBe("");
    expect(cleanMountPath("   ")).toBe("");
    expect(cleanMountPath("/")).toBe("");
    expect(cleanMountPath(null)).toBe("");
    expect(cleanMountPath(undefined)).toBe("");
  });

  it("refuses dot segments, because mount paths are compared verbatim", () => {
    expect(() => cleanMountPath("Shared/../Secrets")).toThrow(
      "Folder paths cannot contain '.' or '..' segments.",
    );
    expect(() => cleanMountPath("./Shared")).toThrow("'.' or '..'");
    expect(() => cleanMountPath("Shared/ /Docs")).toThrow("'.' or '..'");
  });
});

describe("path relations decide what counts as an overlap", () => {
  it("reads equal, nested and containing subtrees, and nothing else", () => {
    expect(pathRelation("a/b", "a/b")).toBe("same");
    expect(pathRelation("a/b/c", "a/b")).toBe("inside");
    expect(pathRelation("a/b", "a/b/c")).toBe("contains");
    expect(pathRelation("a/b", "a/c")).toBeNull();
    expect(pathRelation("ab", "a")).toBeNull();
  });

  it("treats the root as containing every path", () => {
    expect(pathRelation("", "")).toBe("same");
    expect(pathRelation("a/b", "")).toBe("inside");
    expect(pathRelation("", "a/b")).toBe("contains");
  });
});

describe("overlaps inside a workspace are conflicts, across workspaces they are warnings", () => {
  it("rejects a local folder that nests with an existing share in the same workspace", () => {
    const existing = [mount({ localSubPath: "Google Drive/Knowledge" })];
    const result = findMountOverlaps(
      {
        workspaceId: "ws-1",
        remoteId: "remote-2",
        remotePath: "Other",
        localSubPath: "Google Drive/Knowledge/Sub",
      },
      existing,
    );
    expect(result.conflicts).toEqual([
      { mount: existing[0], side: "local", relation: "inside" },
    ]);
    expect(result.crossWorkspaceOverlaps).toEqual([]);
  });

  it("rejects the same remote folder twice in one workspace", () => {
    const existing = [mount({ remotePath: "Knowledge", localSubPath: "Elsewhere" })];
    const result = findMountOverlaps(
      {
        workspaceId: "ws-1",
        remoteId: "remote-1",
        remotePath: "Knowledge/Deep",
        localSubPath: "Somewhere/Else",
      },
      existing,
    );
    expect(result.conflicts).toEqual([
      { mount: existing[0], side: "remote", relation: "inside" },
    ]);
  });

  it("reports the same remote folder in ANOTHER workspace as a warning, not a rejection", () => {
    const existing = [mount({ workspaceId: "ws-2" })];
    const result = findMountOverlaps(
      {
        workspaceId: "ws-1",
        remoteId: "remote-1",
        remotePath: "Knowledge",
        localSubPath: "Google Drive/Knowledge",
      },
      existing,
    );
    expect(result.conflicts).toEqual([]);
    expect(result.crossWorkspaceOverlaps).toEqual([
      { mount: existing[0], side: "remote", relation: "same" },
    ]);
  });

  it("names the local side once when both sides overlap, so the message is the actionable one", () => {
    const existing = [mount()];
    const result = findMountOverlaps(
      {
        workspaceId: "ws-1",
        remoteId: "remote-1",
        remotePath: "Knowledge",
        localSubPath: "Google Drive/Knowledge",
      },
      existing,
    );
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0]?.side).toBe("local");
  });

  it("leaves disjoint shares alone, on either side", () => {
    const existing = [mount({ remotePath: "Knowledge", localSubPath: "Google Drive/Knowledge" })];
    const result = findMountOverlaps(
      {
        workspaceId: "ws-1",
        remoteId: "remote-2",
        remotePath: "Finance",
        localSubPath: "Dropbox/Finance",
      },
      existing,
    );
    expect(result).toEqual({ conflicts: [], crossWorkspaceOverlaps: [] });
  });

  it("ignores a different remote account at the same cloud path", () => {
    const existing = [mount({ remoteId: "remote-9", localSubPath: "Elsewhere" })];
    const result = findMountOverlaps(
      {
        workspaceId: "ws-1",
        remoteId: "remote-1",
        remotePath: "Knowledge",
        localSubPath: "Google Drive/Knowledge",
      },
      existing,
    );
    expect(result).toEqual({ conflicts: [], crossWorkspaceOverlaps: [] });
  });
});

describe("a rejected mount says which share it collided with", () => {
  it("describes the three local relations by the existing share's name", () => {
    const existing = mount({ label: "Team Drive", localSubPath: "Google Drive/Knowledge" });
    expect(describeMountConflict({ mount: existing, side: "local", relation: "same" })).toContain(
      'already synced to the cloud folder "Team Drive"',
    );
    expect(describeMountConflict({ mount: existing, side: "local", relation: "inside" })).toContain(
      'is inside "Google Drive/Knowledge"',
    );
    expect(
      describeMountConflict({ mount: existing, side: "local", relation: "contains" }),
    ).toContain('contains "Google Drive/Knowledge"');
  });

  it("describes the remote relations by the cloud path, and calls an empty path the root", () => {
    const atRoot = mount({ remotePath: "", localSubPath: "" });
    expect(describeMountConflict({ mount: atRoot, side: "remote", relation: "same" })).toContain(
      "The cloud folder the root folder is already synced into this workspace",
    );
    expect(describeMountConflict({ mount: atRoot, side: "remote", relation: "inside" })).toContain(
      "is inside the root folder",
    );
    expect(
      describeMountConflict({ mount: mount({ remotePath: "Knowledge" }), side: "remote", relation: "contains" }),
    ).toContain('contains "Knowledge"');
  });
});

describe("a share lands under a named container, never on the workspace root", () => {
  it("names the container from the label, else the provider label, else the provider", () => {
    expect(remoteContainerName({ label: "Team Drive", provider: "gdrive" })).toBe("Team Drive");
    expect(remoteContainerName({ label: null, provider: "gdrive" })).toBe("Google Drive");
    expect(remoteContainerName({ label: "", provider: "dropbox" })).toBe("Dropbox");
    expect(remoteContainerName({ provider: "wasabi" })).toBe("wasabi");
  });

  it("keeps the container a single path segment", () => {
    expect(remoteContainerName({ label: "Team/Drive\\Shared", provider: "gdrive" })).toBe(
      "Team-Drive-Shared",
    );
    expect(remoteContainerName({ label: "   ", provider: "" })).toBe("Cloud Drive");
  });

  it("mirrors the cloud path underneath the container", () => {
    const remote = { label: null, provider: "gdrive" };
    expect(defaultLocalSubPathFor(remote, "Knowledge/Docs")).toBe("Google Drive/Knowledge/Docs");
    expect(defaultLocalSubPathFor(remote, "")).toBe("Google Drive");
  });
});
