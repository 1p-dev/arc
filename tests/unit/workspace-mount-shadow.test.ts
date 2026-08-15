import { describe, expect, it } from "vitest";

import { mountShadowWarning } from "../../plugin/src/tools/workspace-mount-shadow.js";

/**
 * The Zendesk 2307 shape: a job-scoped write names the mounted folder, so it
 * lands in <workspace>/jobs/<job>/<folder> while the sync watches
 * <workspace>/<folder>. Both spellings look the same to an agent.
 */
const WORKSPACE_ROOT = "/home/node/.openclaw/workspaces/projects/p1";
const JOB_BASE = "jobs/2026/Aug/content-pipeline";
const MOUNTS = [{ localSubPath: "Google Drive/Backlog" }];

describe("mountShadowWarning", () => {
  it("warns when a job-scoped write shadows a mounted folder", () => {
    const note = mountShadowWarning({
      workspaceRoot: WORKSPACE_ROOT,
      basePath: JOB_BASE,
      relativePath: "Google Drive/Backlog/clip.mp4",
      mounts: MOUNTS,
    });

    expect(note).toBeDefined();
    // Names both paths, so the agent can see the two are different.
    expect(note).toContain(`${WORKSPACE_ROOT}/Google Drive/Backlog`);
    expect(note).toContain(`${WORKSPACE_ROOT}/${JOB_BASE}/Google Drive/Backlog/clip.mp4`);
    expect(note).toMatch(/never upload/iu);
  });

  it("warns for a file written directly into the shadowed folder root", () => {
    expect(
      mountShadowWarning({
        workspaceRoot: WORKSPACE_ROOT,
        basePath: JOB_BASE,
        relativePath: "Google Drive/Backlog/zzz-hotfix-test.txt",
        mounts: MOUNTS,
      }),
    ).toBeDefined();
  });

  it("stays silent for a workspace-root write, which already is the mount", () => {
    expect(
      mountShadowWarning({
        workspaceRoot: WORKSPACE_ROOT,
        basePath: undefined,
        relativePath: "Google Drive/Backlog/clip.mp4",
        mounts: MOUNTS,
      }),
    ).toBeUndefined();
  });

  it("stays silent when the basePath is already inside the mount", () => {
    expect(
      mountShadowWarning({
        workspaceRoot: WORKSPACE_ROOT,
        basePath: "Google Drive/Backlog",
        relativePath: "clip.mp4",
        mounts: MOUNTS,
      }),
    ).toBeUndefined();
  });

  it("stays silent for an unrelated job path", () => {
    expect(
      mountShadowWarning({
        workspaceRoot: WORKSPACE_ROOT,
        basePath: JOB_BASE,
        relativePath: "notes/summary.md",
        mounts: MOUNTS,
      }),
    ).toBeUndefined();
  });

  it("does not fire on a partial folder-name match", () => {
    expect(
      mountShadowWarning({
        workspaceRoot: WORKSPACE_ROOT,
        basePath: JOB_BASE,
        // "Backlog Archive" is a different folder from "Backlog".
        relativePath: "Google Drive/Backlog Archive/clip.mp4",
        mounts: MOUNTS,
      }),
    ).toBeUndefined();
  });

  it("handles backslashes and redundant separators the same way", () => {
    expect(
      mountShadowWarning({
        workspaceRoot: WORKSPACE_ROOT,
        basePath: JOB_BASE,
        relativePath: "Google Drive\\\\Backlog//clip.mp4",
        mounts: MOUNTS,
      }),
    ).toBeDefined();
  });

  it("checks every mount, not just the first", () => {
    const note = mountShadowWarning({
      workspaceRoot: WORKSPACE_ROOT,
      basePath: JOB_BASE,
      relativePath: "Dropbox/Client Assets/logo.png",
      mounts: [{ localSubPath: "Google Drive/Backlog" }, { localSubPath: "Dropbox/Client Assets" }],
    });

    expect(note).toContain("Dropbox/Client Assets");
  });

  it("ignores a mount with no sub-path rather than warning on everything", () => {
    expect(
      mountShadowWarning({
        workspaceRoot: WORKSPACE_ROOT,
        basePath: JOB_BASE,
        relativePath: "anything/at/all.txt",
        mounts: [{ localSubPath: "" }],
      }),
    ).toBeUndefined();
  });
});
