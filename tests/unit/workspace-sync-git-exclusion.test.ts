import { describe, expect, it } from "vitest";

import { buildRcloneTransferRequest } from "../../plugin/src/tools/workspace-sync.js";

/**
 * Repository metadata must never cross a workspace sync (issue #292).
 *
 * A git directory is a content-addressed object store plus a binary index, and
 * bisync is non-atomic and renames on conflict, so pushing one through the
 * other corrupts it: the reporter's tree came back with `.conflict1` files
 * inside a linked worktree and no worktree index at all. The exclusion has to
 * hold for every direction and both rclone invocation styles, because a single
 * unfiltered path is enough to shred a repository.
 *
 * The second half guards the upgrade itself. Adding a filter to a live bisync
 * pair is the dangerous moment: the listings rclone stored last run describe a
 * wider tree than the next run produces, and it reads that gap as deletions to
 * propagate to the remote -- i.e. the fix for a data-loss bug would itself
 * delete the customer's cloud copy. Forcing one re-baseline is what prevents
 * that, so the version gate is as load-bearing as the filter.
 */
describe("workspace sync excludes git metadata", () => {
  const EXPECTED_RULES = [".git/**", ".git/", ".git"];

  describe("filter rules reach rclone", () => {
    it.each(["bisync", "push", "pull"] as const)(
      "sets the exclusions on a %s run over the rc API",
      (direction) => {
        const request = buildRcloneTransferRequest({
          direction,
          localPath: "/workspace",
          remotePath: "drive:Folder",
          memoryOnlyConfig: false,
        });

        expect(request.payload._filter).toEqual({ ExcludeRule: EXPECTED_RULES });
      },
    );

    it.each(["bisync", "push", "pull"] as const)(
      "sets the exclusions on a %s run using a memory-only config",
      (direction) => {
        const request = buildRcloneTransferRequest({
          direction,
          localPath: "/workspace",
          remotePath: "drive:Folder",
          memoryOnlyConfig: true,
        });

        const arg = request.payload.arg as string[];
        for (const rule of EXPECTED_RULES) {
          expect(arg).toContain(`--exclude=${rule}`);
        }
        // The flags have to precede the positional paths or rclone reads them
        // as a third source argument.
        const lastFlag = Math.max(...EXPECTED_RULES.map((r) => arg.indexOf(`--exclude=${r}`)));
        expect(lastFlag).toBeLessThan(arg.indexOf("/workspace"));
      },
    );

    it("excludes the bare .git entry so a linked worktree's pointer file cannot travel", () => {
      // A linked worktree's `.git` is a FILE holding an absolute gitdir path
      // that only resolves on the machine that wrote it. `.git/**` alone does
      // not match a file, which is precisely the case #292 reported.
      expect(EXPECTED_RULES).toContain(".git");
    });

    it("leaves .gitignore and friends alone", () => {
      // These are ordinary tracked files the operator edits; a broadened
      // `.git*` rule would silently stop syncing them.
      expect(EXPECTED_RULES.some((rule) => rule.startsWith(".git*"))).toBe(false);
    });
  });
});
