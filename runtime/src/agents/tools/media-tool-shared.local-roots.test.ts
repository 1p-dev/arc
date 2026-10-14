import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MANAGED_PLAYER_ONE_TMP_SUBDIRECTORY, resolveManagedPlayerOneTmpDir } from "../../infra/managed-temp.js";
import { getMediaScratchRoot } from "../../media/local-roots.js";
import { describeMediaToolLocalRoots } from "./media-tool-shared.js";

/**
 * Issue #423: the image and PDF tool descriptions hardcoded
 * "/tmp/player-one/managed/<job>" while the path-not-allowed remedy hardcoded
 * "/tmp/player-one". Both were wrong twice over -- they disagreed with each other, and
 * neither path is guaranteed to exist, since the temp root falls back to
 * os.tmpdir() and every other root hangs off resolveStateDir(), which differs
 * between bare metal and k8s. Both strings now render from the roots the tool
 * actually resolved.
 */
describe("describeMediaToolLocalRoots", () => {
  it("names every resolved root rather than a hardcoded path", () => {
    const roots = ["/srv/state/media", "/srv/state/workspace", "/srv/agent-workspace"];

    const described = describeMediaToolLocalRoots(roots);

    for (const root of roots) {
      expect(described).toContain(root);
    }
    // The literals the old text baked in, on an instance that has neither.
    expect(described).not.toContain("/tmp/player-one");
    expect(described).not.toContain("<job>");
  });

  it("offers the workspace:// route ahead of any filesystem path", () => {
    const scratchRoot = getMediaScratchRoot();

    const described = describeMediaToolLocalRoots([path.dirname(scratchRoot)]);

    expect(described).toContain("workspace://");
    expect(described).toContain("scratch media");
    expect(described.indexOf("workspace://")).toBeLessThan(described.indexOf("scratch media"));
  });

  it("points scratch media at a directory that is genuinely inside an allowed root", async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-roots-"));
    try {
      const scratchRoot = getMediaScratchRoot();
      // The scratch root sits inside the temp root rather than being it, so the
      // roots list has to carry its parent for the advice to be offered at all.
      const scratchParent = path.dirname(scratchRoot);

      const described = describeMediaToolLocalRoots([scratchParent, stateDir]);

      expect(described).toContain(scratchRoot);
      expect(path.relative(scratchParent, scratchRoot).startsWith("..")).toBe(false);
    } finally {
      await fs.rm(stateDir, { recursive: true, force: true });
    }
  });

  it("prefers the managed temp root, which the reaper prunes", () => {
    let managedRoot: string;
    try {
      managedRoot = resolveManagedPlayerOneTmpDir();
    } catch {
      // A host whose /tmp cannot carry a private runtime-owned root degrades to
      // the plain temp root by design, and there is nothing to assert there.
      return;
    }

    expect(getMediaScratchRoot()).toBe(managedRoot);
    expect(path.basename(managedRoot)).toBe(MANAGED_PLAYER_ONE_TMP_SUBDIRECTORY);
  });

  it("drops the scratch advice under a workspace-only policy", async () => {
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-ws-only-"));
    try {
      const described = describeMediaToolLocalRoots([workspaceDir]);

      expect(described).toContain(workspaceDir);
      expect(described).toContain("workspace://");
      // Sending the agent to a temp dir it is forbidden to read is the exact
      // failure the old remedy shipped.
      expect(described).not.toContain("scratch media");
      expect(described).not.toContain(getMediaScratchRoot());
    } finally {
      await fs.rm(workspaceDir, { recursive: true, force: true });
    }
  });

  it("tells the agent local paths are refused when no root is allowed", () => {
    const described = describeMediaToolLocalRoots([]);

    expect(described).toContain("workspace://");
    expect(described).toContain("not accepted");
  });
});
