import { describe, expect, it } from "vitest";
import { buildRcloneChildInvocation, buildRcloneTransferRequest } from "../../runtime/src/workspaces/sync.js";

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
 *
 * Prompt captures (#730) joined the same list on 2026-09-14, and the filter is
 * what keeps the local cleanup sweep away from the customer's cloud storage: a
 * filtered path is out of scope for bisync in BOTH directions, so a local
 * delete propagates nothing and a later re-baseline copies nothing back down.
 */
describe("workspace sync excludes git metadata and prompt captures", () => {
  const GIT_RULES = [".git/**", ".git/", ".git"];
  const CAPTURE_RULES = ["/captures/**", "/.prompt-capture.json"];
  const EXPECTED_RULES = [...GIT_RULES, ...CAPTURE_RULES];

  describe("filter rules reach rclone", () => {
    it.each(["bisync", "push", "pull"] as const)("sets the exclusions on a %s run over the rc API", (direction) => {
      const request = buildRcloneTransferRequest({
        direction,
        localPath: "/workspace",
        remotePath: "drive:Folder",
        memoryOnlyConfig: false,
      });

      expect(request.payload._filter).toEqual({ ExcludeRule: EXPECTED_RULES });
    });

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

    it.each(["bisync", "push", "pull"] as const)(
      "carries the same exclusions into a %s run as a child of the gateway",
      (direction) => {
        // rclone runs as a gateway child on every pod whose sidecar is gone, so
        // a filter that only reached the rc API would be no filter at all
        // there.
        const { args } = buildRcloneChildInvocation({
          direction,
          localPath: "/workspace",
          remotePath: "drive:Folder",
          memoryOnlyConfig: false,
          paths: {
            home: "/tmp/rclone-home",
            configPath: "/tmp/rclone.conf",
            cacheDir: "/tmp/cache",
            bisyncWorkdir: "/tmp/bisync",
          },
        });
        for (const rule of EXPECTED_RULES) {
          expect(args).toContain(`--exclude=${rule}`);
        }
        expect(Math.max(...EXPECTED_RULES.map((r) => args.indexOf(`--exclude=${r}`)))).toBeLessThan(
          args.indexOf("/workspace"),
        );
      },
    );
  });

  describe("prompt captures never reach the customer's drive", () => {
    it("excludes the capture directory and the agent-level file by their exact names", () => {
      // The names the old writer used at a workspace root. They are spelled out
      // rather than imported: nothing writes them any more, and the filter has
      // to keep matching the files already sitting in customers' workspaces.
      expect(EXPECTED_RULES).toContain("/captures/**");
      expect(EXPECTED_RULES).toContain("/.prompt-capture.json");
    });

    it("anchors them at the sync root, so a customer's own captures folder still syncs", () => {
      // An rclone pattern without a leading slash matches at the end of ANY
      // path element (rclone.org/filtering), so an unanchored `captures/**`
      // would also stop syncing `project/captures/` -- the customer's files,
      // quietly left behind. Only the root directory was ever ours. The `.git`
      // rules are deliberately NOT anchored: repository metadata is repository
      // metadata wherever it sits.
      for (const rule of CAPTURE_RULES) {
        expect(rule.startsWith("/")).toBe(true);
      }
      for (const rule of GIT_RULES) {
        expect(rule.startsWith("/")).toBe(false);
      }
    });
  });
});
