import { describe, expect, it } from "vitest";
import {
  extractKnownReposFromSearchCall,
  extractRepoFromPath,
  extractSearchedReposFromSearchCall,
  extractTouchedReposFromCommand,
  extractTouchedReposFromUpdate,
  isActualMemorySearchAction,
  isExcludedRecordRepo,
  KnownRepoIndex,
  MAX_COMMAND_SCAN_CHARS,
  normalizeKnownRepo,
  normalizeSearchedRepo,
  repoMatchesSearched,
  resolveTouchedRepo,
} from "./repo-signals.js";

/**
 * Pure repo-signal parsing and normalisation for harness nudge R2 (`repo-signals.ts`):
 * `context_search` `rawInput` across Claude Code, Codex and Antigravity; `gh -R`, `gh api`, `gh repo clone`,
 * `git -C`, `cd`/`Push-Location`/`Set-Location`, explicit worktree and `repos/<repo>` paths; PowerShell `$var =`
 * and Windows backslashes; record repo exclusions (`*-arc`); non-git calls, arbitrary paths,
 * heredoc bodies and untrusted text left untouched.
 */

describe("extractSearchedReposFromSearchCall", () => {
  it("reads repos from Claude Code, Codex, and Antigravity (eager and lazy) rawInput shapes", () => {
    expect(
      extractSearchedReposFromSearchCall({
        rawInput: {
          query: "harness nudge",
          repos: ["1p-dev/arc", "https://github.com/Acme-Org/Acme.Orders.Coop.git"],
        },
      }),
    ).toEqual([
      { full: "1p-dev/arc", bare: "arc" },
      { full: "acme-org/acme.orders.coop", bare: "acme.orders.coop" },
    ]);

    expect(
      extractSearchedReposFromSearchCall({
        rawInput: {
          server: "player-one",
          tool: "context_search",
          arguments: { query: "refunds", repos: ["Acme.Shops.Coop@main"] },
        },
      }),
    ).toEqual([{ bare: "acme.shops.coop" }]);

    expect(
      extractSearchedReposFromSearchCall({
        rawInput: JSON.stringify({
          ServerName: "player-one",
          ToolName: "context_search",
          Arguments: { query: "tasks", repos: ["1p-dev/arc"], sources: ["fold:1p", "arc://instance.example.com/1234"] },
        }),
      }),
    ).toEqual([{ full: "1p-dev/arc", bare: "arc" }, { bare: "1p" }]);
  });

  it("distinguishes real search actions from named_sources and read actions", () => {
    expect(isActualMemorySearchAction({ rawInput: { query: "rules" } })).toBe(true);
    expect(isActualMemorySearchAction({ rawInput: { sources: ["fold-community://fold.example/uuid"] } })).toBe(true);
    expect(isActualMemorySearchAction({ rawInput: { action: "named_sources" } })).toBe(false);
    expect(isActualMemorySearchAction({ rawInput: { Arguments: { action: "read", path: "a.md" } } })).toBe(false);
    expect(extractSearchedReposFromSearchCall({ rawInput: { action: "named_sources" } })).toEqual([]);
    expect(extractSearchedReposFromSearchCall({})).toEqual([]);
  });
});

describe("repoMatchesSearched", () => {
  it("matches full-to-full, full-to-bare, and bare-to-full, while rejecting mismatched owners", () => {
    const searched = [normalizeSearchedRepo("1p-dev/arc")!, normalizeSearchedRepo("Acme.Orders.Coop")!];
    expect(repoMatchesSearched({ full: "1p-dev/arc", bare: "arc" }, searched)).toBe(true);
    expect(repoMatchesSearched({ bare: "arc" }, searched)).toBe(true);
    expect(repoMatchesSearched({ full: "acme-org/acme.orders.coop", bare: "acme.orders.coop" }, searched)).toBe(true);
    expect(repoMatchesSearched({ bare: "acme.orders.coop" }, searched)).toBe(true);
    expect(repoMatchesSearched({ full: "other-org/arc", bare: "arc" }, searched)).toBe(false);
    expect(repoMatchesSearched({ bare: "acme.shops.coop" }, searched)).toBe(false);
  });

  it("normalises unambiguous bare names via KnownRepoIndex and rejects ambiguous bare-to-full matches", () => {
    const known = new KnownRepoIndex();
    known.addManyRaw(["1p-dev/arc", "1p-dev/fold", "other-org/fold", "Acme-Org/Acme.Shops.Coop"]);

    // Unambiguous bare <-> full matches on both sides.
    expect(repoMatchesSearched({ bare: "arc" }, [normalizeSearchedRepo("1p-dev/arc")!], known)).toBe(true);
    expect(repoMatchesSearched({ full: "1p-dev/arc", bare: "arc" }, [normalizeSearchedRepo("arc")!], known)).toBe(true);
    expect(repoMatchesSearched({ full: "other-org/arc", bare: "arc" }, [normalizeSearchedRepo("arc")!], known)).toBe(
      false,
    );

    // Ambiguous bare name never falsely matches a single owner/repo in either direction.
    expect(known.isAmbiguous("fold")).toBe(true);
    expect(known.resolve("fold")).toBeUndefined();
    expect(repoMatchesSearched({ bare: "fold" }, [normalizeSearchedRepo("1p-dev/fold")!], known)).toBe(false);
    expect(repoMatchesSearched({ full: "1p-dev/fold", bare: "fold" }, [normalizeSearchedRepo("fold")!], known)).toBe(
      false,
    );
    // Exact full-to-full still matches even when bare is ambiguous.
    expect(
      repoMatchesSearched({ full: "1p-dev/fold", bare: "fold" }, [normalizeSearchedRepo("1p-dev/fold")!], known),
    ).toBe(true);
  });
});

describe("KnownRepoIndex and normalizeKnownRepo", () => {
  it("normalises full owner/repo specs with case preserved and skips bare, fold:, record repos, and unsafe input", () => {
    expect(normalizeKnownRepo("1p-dev/arc")).toEqual({ full: "1p-dev/arc", bare: "arc", display: "1p-dev/arc" });
    expect(normalizeKnownRepo("https://github.com/Acme-Org/Acme.Shops.Coop.git")).toEqual({
      full: "acme-org/acme.shops.coop",
      bare: "acme.shops.coop",
      display: "Acme-Org/Acme.Shops.Coop",
    });
    expect(normalizeKnownRepo("github.com/1p-dev/arc@main")).toEqual({
      full: "1p-dev/arc",
      bare: "arc",
      display: "1p-dev/arc",
    });
    expect(normalizeKnownRepo("arc")).toBeNull();
    expect(normalizeKnownRepo("fold:1p")).toBeNull();
    expect(normalizeKnownRepo("example-org/records-arc")).toBeNull();
    expect(normalizeKnownRepo("/home/dev/repos/arc")).toBeNull();
    expect(normalizeKnownRepo("evil/repo; rm -rf")).toBeNull();

    expect(
      extractKnownReposFromSearchCall({
        rawInput: JSON.stringify({
          ServerName: "player-one",
          ToolName: "context_search",
          Arguments: { repos: ["1p-dev/arc", "Acme-Org/Acme.Finder", "bare-only", "example-org/records-arc"] },
        }),
      }),
    ).toEqual([
      { full: "1p-dev/arc", bare: "arc", display: "1p-dev/arc" },
      { full: "acme-org/acme.finder", bare: "acme.finder", display: "Acme-Org/Acme.Finder" },
    ]);
  });

  it("keeps multi-branch same repo unambiguous, upgrades lowercase display, and bounds size while preserving ambiguity", () => {
    const known = new KnownRepoIndex(2);
    known.addRaw("acme-org/acme.shops.coop@main");
    known.addRaw("Acme-Org/Acme.Shops.Coop@dev");
    expect(known.resolve("acme.shops.coop")).toEqual({
      full: "acme-org/acme.shops.coop",
      bare: "acme.shops.coop",
      display: "Acme-Org/Acme.Shops.Coop",
    });
    expect(resolveTouchedRepo({ bare: "acme.shops.coop", display: "Acme.Shops.Coop" }, known)).toEqual({
      full: "acme-org/acme.shops.coop",
      bare: "acme.shops.coop",
      display: "Acme-Org/Acme.Shops.Coop",
    });

    // Second slot fills the cap; a third distinct bare name is ignored, but a conflicting owner for an existing key
    // still marks that key ambiguous.
    known.addRaw("1p-dev/arc");
    expect(known.size).toBe(2);
    known.addRaw("1p-dev/extra-over-cap");
    expect(known.size).toBe(2);
    expect(known.resolve("extra-over-cap")).toBeUndefined();

    known.addRaw("other-org/arc");
    expect(known.size).toBe(2);
    expect(known.isAmbiguous("arc")).toBe(true);
    expect(known.resolve("arc")).toBeUndefined();
    expect(resolveTouchedRepo({ bare: "arc", display: "arc" }, known)).toEqual({ bare: "arc", display: "arc" });
  });
});

describe("extractRepoFromPath", () => {
  it.each([
    ["~/workspace/arc/.worktrees/feature-r2", "arc", "arc"],
    ["/home/dev/git/example-org/arc/.worktrees/feature-r2/runtime/src", "arc", "arc"],
    ["/home/dev/repos/arc/worktrees/feature-r2/runtime/src", "arc", "arc"],
    ["/home/dev/.player-one/agents/coder-1/arc/.worktrees/task-1/src", "arc", "arc"],
    ["/home/dev/repos/Acme.Orders.Coop/.git/worktrees/fix-26", "Acme.Orders.Coop", "acme.orders.coop"],
    ["/home/dev/repos/Acme.Local-worktrees/task-1", "Acme.Local", "acme.local"],
    ["/home/dev/repos/Acme.Finder-wt/net11", "Acme.Finder", "acme.finder"],
    ["/tmp/sample-repo/.worktrees/task-1/src", "sample-repo", "sample-repo"],
    ["~/repos/Acme.Shops.Coop", "Acme.Shops.Coop", "acme.shops.coop"],
    ["~/repos/Acme.Shops.Coop/src/api", "Acme.Shops.Coop", "acme.shops.coop"],
    ["repos\\Acme.Orders.Coop", "Acme.Orders.Coop", "acme.orders.coop"],
    ["C:\\Users\\dev\\repos\\Acme.Kit.Libraries", "Acme.Kit.Libraries", "acme.kit.libraries"],
    ["~/dev/git/acme/sample-repo/scripts/build.sh", "sample-repo", "sample-repo"],
    ["/home/operator/git/acme/sample-repo/scripts/build.sh", "sample-repo", "sample-repo"],
    ["../../../git/acme/sample-repo/scripts/build.sh", "sample-repo", "sample-repo"],
    ["~/dev/git/example-org/arc/extensions/telegram", "arc", "arc"],
    ["~/dev/git/acme/sample-repo/src/repos/user.rs", "sample-repo", "sample-repo"],
    ["C:\\Users\\dev\\git\\acme\\sample-repo\\src\\main.rs", "sample-repo", "sample-repo"],
    ["~/dev/git/widget", "widget", "widget"],
    ["/home/dev/git/widget/src/index.ts", "widget", "widget"],
    ["/home/dev/git/widget/runtime/src/app.ts", "widget", "widget"],
    ["C:\\Users\\dev\\git\\widget\\docs\\guide.md", "widget", "widget"],
  ])("parses explicit worktree or clone-root path %s as %s", (dir, display, bare) => {
    expect(extractRepoFromPath(dir)).toEqual({ display, bare });
  });

  it.each([
    ".",
    "..",
    "/tmp/scratch-dir",
    "/tmp/git/acme/sample-repo/scripts/build.sh",
    "/tmp/billing-wt",
    "/tmp/billing-wt/src/index.ts",
    "/tmp/billing-worktrees/task-1",
    "/var/tmp/arc2",
    "/var/tmp/billing-wt/src",
    "/var/tmp/git/acme/sample-repo/scripts/build.sh",
    "/home/operator/repos/1p",
    "~/dev/git/acme/1p/runtime/src",
    "~/dev/git/acme/wt-console-host/src",
    "~/dev/git/wt-console-host",
    "~/projects/arc/extensions/telegram",
    "runtime/src/acp",
    "/home/dev/.player-one/agents/agy-pc/wt-T-1212-r2-unsearched-repo",
    "/home/dev/.player-one/agents/coder-1/worktrees/task-branch/runtime/src/index.ts",
    "/home/dev/.player-one/agents/coder-1/.worktrees/task-branch/runtime/src/index.ts",
    "/home/dev/.player-one/agents/coder-1/worktrees/task-branch/src/repos/user.ts",
    "C:\\Users\\dev\\.player-one\\agents\\coder-1\\worktrees\\task-branch\\src\\index.ts",
    "/home/dev/worktrees/task-branch/src/index.ts",
    "/Users/dev/worktrees/task-branch/src/index.ts",
    "/home/dev/repos/applast-bo.bundle",
    "/home/dev/repos/src.bundle",
    "C:\\Users\\dev\\repos\\SRC.BUNDLE",
    "wt\\Acme.Kit.Libraries-task",
    "$REPO_DIR",
    "/home/dev/work/runtime",
  ])("skips ambiguous, non-repo, scratch, or arbitrary subdir path %s", (dir) => {
    expect(extractRepoFromPath(dir)).toBeNull();
  });
});

describe("extractTouchedReposFromCommand", () => {
  it("parses code-reading/changing gh commands (pr diff/checkout/create, repo clone, api contents, GitHub URLs)", () => {
    expect(extractTouchedReposFromCommand("gh pr diff 1265 -R 1p-dev/arc")).toEqual([
      { display: "1p-dev/arc", full: "1p-dev/arc", bare: "arc" },
    ]);
    expect(extractTouchedReposFromCommand("gh pr checkout 1 -R github.com/1p-dev/arc")).toEqual([
      { display: "1p-dev/arc", full: "1p-dev/arc", bare: "arc" },
    ]);
    expect(extractTouchedReposFromCommand('gh api "repos/1p-dev/arc/contents/runtime/package.json"')).toEqual([
      { display: "1p-dev/arc", full: "1p-dev/arc", bare: "arc" },
    ]);
    expect(extractTouchedReposFromCommand("gh repo clone Acme-Org/Acme.Orders.Coop")).toEqual([
      { display: "Acme-Org/Acme.Orders.Coop", full: "acme-org/acme.orders.coop", bare: "acme.orders.coop" },
    ]);
    expect(extractTouchedReposFromCommand("gh pr diff https://github.com/1p-dev/arc/pull/1265")).toEqual([
      { display: "1p-dev/arc", full: "1p-dev/arc", bare: "arc" },
    ]);
  });

  it("ignores metadata-only git and gh commands (real 2c77b29d and 83730aab shapes)", () => {
    // Real 2c77b29d L504 sweep: local-arc queue read + gh pr list across other repos must NOT count.
    expect(
      extractTouchedReposFromCommand(
        [
          "git -C repos\\local-arc fetch origin",
          "git -C repos\\local-arc show origin/main:example-division-0a1b2c3d4e5f/tasks/T-1212-example-queue.md > scratch\\T-1212-example-summary.md",
          "git -C repos\\local-arc log -n 5 --oneline origin/main",
          "gh pr list --repo Acme-Org/Acme.Orders.Coop --state open --limit 10",
          "gh pr list --repo Acme-Org/Acme.Orders --state open --limit 10",
        ].join("\n"),
      ),
    ).toEqual([]);

    // Real 83730aab L1063 metadata sweep: fetch + ls-tree + gh pr list must NOT count.
    expect(
      extractTouchedReposFromCommand(
        'gh pr list --repo Acme-Org/local-app --state all --search "allergen" --json number,title; git -C repos\\metrics-stack fetch origin --quiet; git -C repos\\metrics-stack ls-tree -r --name-only origin/main',
      ),
    ).toEqual([]);

    // Individual git metadata subcommands must NOT count.
    for (const sub of [
      "fetch origin",
      "ls-remote origin",
      "ls-tree -r --name-only origin/main .maestro",
      "branch -a",
      "status --short",
      "remote -v",
      "rev-parse --short HEAD",
      "log -n 5 --oneline",
      "worktree list",
      "worktree remove .worktrees/old",
      "push origin --delete old-branch",
    ]) {
      expect(extractTouchedReposFromCommand(`git -C ~/repos/Acme.Orders.Coop ${sub}`)).toEqual([]);
    }

    // Individual gh metadata subcommands must NOT count.
    for (const cmd of [
      "gh pr list --repo Acme-Org/Acme.Orders.Coop",
      "gh pr view 1265 -R 1p-dev/arc",
      "gh pr checks 1265 -R 1p-dev/arc",
      "gh pr status -R 1p-dev/arc",
      "~/.local/bin/gh issue list --repo=Acme-Org/Acme.Orders.Coop",
      "gh run view 49028143992 -R 1p-dev/arc",
      "gh repo view Acme-Org/Acme.Orders.Coop",
      "gh api repos/1p-dev/arc/pulls/1265",
    ]) {
      expect(extractTouchedReposFromCommand(cmd)).toEqual([]);
    }
  });

  it("parses code-reading/changing git commands and file-reading shell commands (show, grep, log -p, diff, cat, Get-Content)", () => {
    // Real 83730aab L283 shape: git grep in local-platform counts while preceding ls-tree lines do not.
    expect(
      extractTouchedReposFromCommand(
        [
          "git -C repos\\local-app ls-tree -r --name-only origin/main .maestro",
          'git -C repos\\local-platform grep -n "status\\|result\\|last" origin/main -- backup/local-backup.sh',
        ].join("\n"),
      ),
    ).toEqual([{ display: "local-platform", bare: "local-platform" }]);

    expect(extractTouchedReposFromCommand("git -C repos\\Acme.Shops.Coop show origin/main:docs/technical.md")).toEqual([
      { display: "Acme.Shops.Coop", bare: "acme.shops.coop" },
    ]);
    expect(extractTouchedReposFromCommand("git -C ~/repos/Acme.Orders.Coop log -p -n 2")).toEqual([
      { display: "Acme.Orders.Coop", bare: "acme.orders.coop" },
    ]);
    expect(extractTouchedReposFromCommand('git -C "C:\\Users\\dev\\repos\\Acme.Orders.Coop" diff')).toEqual([
      { display: "Acme.Orders.Coop", bare: "acme.orders.coop" },
    ]);
    expect(extractTouchedReposFromCommand("git -C ~/workspace/arc/.worktrees/T-1212-r2 diff --stat")).toEqual([
      { display: "arc", bare: "arc" },
    ]);
    expect(extractTouchedReposFromCommand("cd ~/repos/Acme.Shops.Coop && git log -p -1")).toEqual([
      { display: "Acme.Shops.Coop", bare: "acme.shops.coop" },
    ]);
    expect(extractTouchedReposFromCommand("git clone https://github.com/1p-dev/fold.git /tmp/fold")).toEqual([
      { display: "1p-dev/fold", full: "1p-dev/fold", bare: "fold" },
    ]);
    expect(
      extractTouchedReposFromCommand("gh pr diff 12 --repo 1p-dev/arc && git -C ~/repos/Acme.Orders.Coop diff"),
    ).toEqual([
      { display: "1p-dev/arc", full: "1p-dev/arc", bare: "arc" },
      { display: "Acme.Orders.Coop", bare: "acme.orders.coop" },
    ]);

    // File-reading shell/PowerShell commands in a clone or worktree count; piped metadata does not.
    expect(
      extractTouchedReposFromCommand(
        "cat ~/workspace/arc/.worktrees/T-1212/runtime/src/acp/harness-nudge/repo-signals.ts",
      ),
    ).toEqual([{ display: "arc", bare: "arc" }]);
    expect(
      extractTouchedReposFromCommand("Get-Content -Path repos\\Acme.Orders.Coop\\src\\Program.cs -TotalCount 50"),
    ).toEqual([{ display: "Acme.Orders.Coop", bare: "acme.orders.coop" }]);
    expect(extractTouchedReposFromCommand("cd ~/repos/Acme.Shops.Coop && cat docs/technical.md")).toEqual([
      { display: "Acme.Shops.Coop", bare: "acme.shops.coop" },
    ]);
    expect(extractTouchedReposFromCommand("rg -n 'Refund' ~/repos/Acme.Orders.Coop/src")).toEqual([
      { display: "Acme.Orders.Coop", bare: "acme.orders.coop" },
    ]);
    expect(extractTouchedReposFromCommand("sed -n '1,20p' ~/repos/Acme.Orders.Coop/src/Program.cs")).toEqual([
      { display: "Acme.Orders.Coop", bare: "acme.orders.coop" },
    ]);
    expect(extractTouchedReposFromCommand("cd ~/repos/Acme.Orders.Coop && git status | head -n 20")).toEqual([]);
    expect(extractTouchedReposFromCommand("cd ~/dev/git/example-org/arc/extensions/telegram && git diff")).toEqual([
      { display: "arc", bare: "arc" },
    ]);
    expect(extractTouchedReposFromCommand("cd ~/dev/git/widget/src && git diff")).toEqual([
      { display: "widget", bare: "widget" },
    ]);

    // Multi-line shell command: grep under .../git/<org>/<repo> counts while
    // metadata-only `[ -f ... ]` checks do not.
    const multiLineCloneCommand = [
      "WT=~/dev/git/example-org/arc/.worktrees/feature-wt",
      'cd "$WT"',
      'echo "=== scripts/runners/ internal & external path refs ==="',
      "grep -rnE '(scripts/|ops/|lock\\.sh|hosts\\.conf|notify-result|remote-run|repo-name|battery|ARC_REPO|\\.local)' scripts/runners/ --exclude-dir=test",
      'echo "=== scripts/deploy/ internal & external path refs ==="',
      "grep -rnE '(scripts/|ops/|lock\\.sh|remote-hosts|deploy-profiles|\\.local|a2a-dev|build-on-host|front-door|backup-state|prune-config)' scripts/deploy/ --exclude-dir=test | head -n 80",
      'echo "=== sample-repo/scripts/build.sh refs (if present) ==="',
      "if [ -f ~/dev/git/acme/sample-repo/scripts/build.sh ]; then",
      "  grep -nE '(scripts/|lock\\.sh|hosts\\.conf)' ~/dev/git/acme/sample-repo/scripts/build.sh || true",
      "else",
      '  echo "(not found at ~/dev/git/acme/sample-repo/scripts/build.sh)"',
      "fi",
    ].join("\n");
    expect(extractTouchedReposFromCommand(multiLineCloneCommand)).toEqual([
      { display: "sample-repo", bare: "sample-repo" },
    ]);

    // Standalone clone-root reads (without any `.worktrees/` or `repos/` elsewhere in the command) and single-line `if ...; then grep`.
    expect(extractTouchedReposFromCommand("grep -nE 'lock\\.sh' ~/dev/git/acme/sample-repo/scripts/build.sh")).toEqual([
      { display: "sample-repo", bare: "sample-repo" },
    ]);
    expect(extractTouchedReposFromCommand("cat /home/operator/git/acme/sample-repo/scripts/build.sh")).toEqual([
      { display: "sample-repo", bare: "sample-repo" },
    ]);
    expect(extractTouchedReposFromCommand("cat /home/operator/git/widget/src/index.ts")).toEqual([
      { display: "widget", bare: "widget" },
    ]);
    expect(
      extractTouchedReposFromCommand(
        "if [ -f ~/dev/git/acme/sample-repo/scripts/build.sh ]; then grep -nE 'scripts/' ~/dev/git/acme/sample-repo/scripts/build.sh; fi",
      ),
    ).toEqual([{ display: "sample-repo", bare: "sample-repo" }]);

    // Metadata-only checks under .../git/<org>/<repo> and .../git/<repo> must NOT count as code reads.
    for (const metadataCmd of [
      "[ -f ~/dev/git/acme/sample-repo/scripts/build.sh ]",
      "if [ -f ~/dev/git/acme/sample-repo/scripts/build.sh ]; then echo present; fi",
      "test -f ~/dev/git/acme/sample-repo/scripts/build.sh",
      "ls -la ~/dev/git/acme/sample-repo/scripts",
      "git -C ~/dev/git/acme/sample-repo status",
      "git -C ~/dev/git/widget status",
      "cat ~/dev/git/acme/example-arc/arc-abcdef012345/tasks/sample-task.md",
      "cat /tmp/git/acme/sample-repo/scripts/build.sh",
      "git clone applast-bo.bundle /tmp/out",
      "git clone src.bundle /tmp/out",
      "git clone https://example.com/bundles/src.bundle /tmp/out",
      "git -C ~/repos/applast-bo.bundle show HEAD",
      "cat /home/dev/.player-one/agents/coder-1/worktrees/task-branch/runtime/src/index.ts",
    ]) {
      expect(extractTouchedReposFromCommand(metadataCmd)).toEqual([]);
    }
  });

  it("parses PowerShell variable assignments and Push-Location / Set-Location", () => {
    expect(extractTouchedReposFromCommand("$nocDiff = gh pr diff 27 --repo Acme-Org/Acme.Status.Global")).toEqual([
      { display: "Acme-Org/Acme.Status.Global", full: "acme-org/acme.status.global", bare: "acme.status.global" },
    ]);
    expect(extractTouchedReposFromCommand("$pr = $(gh pr diff 1265 -R 1p-dev/arc)")).toEqual([
      { display: "1p-dev/arc", full: "1p-dev/arc", bare: "arc" },
    ]);
    expect(extractTouchedReposFromCommand("Push-Location C:\\repos\\Acme.Kit.Libraries; git diff")).toEqual([
      { display: "Acme.Kit.Libraries", bare: "acme.kit.libraries" },
    ]);
    expect(extractTouchedReposFromCommand("Set-Location -Path ~/repos/Acme.Orders.Coop; git diff")).toEqual([
      { display: "Acme.Orders.Coop", bare: "acme.orders.coop" },
    ]);
    // Unmapped wt\... PowerShell worktree path produces no bogus repo name.
    expect(extractTouchedReposFromCommand("Push-Location wt\\Acme.Kit.Libraries-fix; git add -A; git push")).toEqual(
      [],
    );
  });

  it("excludes *-arc record repos", () => {
    expect(isExcludedRecordRepo({ bare: "example-arc" })).toBe(true);
    expect(isExcludedRecordRepo({ bare: "local-arc" })).toBe(true);
    expect(isExcludedRecordRepo({ bare: "example-ops-arc" })).toBe(true);
    expect(isExcludedRecordRepo({ bare: "arc" })).toBe(false);

    expect(extractTouchedReposFromCommand("cd /home/operator/repos/example-arc && timeout 60 git pull")).toEqual([]);
    expect(
      extractTouchedReposFromCommand(
        'gh api "repos/example-org/records-arc/contents/arc-abcdef012345/tasks/T-1212.md"',
      ),
    ).toEqual([]);
    expect(extractTouchedReposFromCommand("gh pr diff 10 -R example-org/example-ops-arc")).toEqual([]);
    expect(
      extractTouchedReposFromCommand("cat ~/repos/local-arc/example-division-0a1b2c3d4e5f/tasks/T-1212.md"),
    ).toEqual([]);
  });

  it("skips local clone paths, legacy 1p folder, arbitrary subdirs, heredoc bodies, and text past scan cap", () => {
    expect(extractTouchedReposFromCommand("git clone /home/operator/repos/arc /var/tmp/arc2")).toEqual([]);
    expect(extractTouchedReposFromCommand("git -C /home/operator/repos/1p diff")).toEqual([]);
    expect(extractTouchedReposFromCommand("cd ~/projects/arc/extensions/telegram && git diff")).toEqual([]);
    expect(extractTouchedReposFromCommand("git -C runtime/src/acp diff")).toEqual([]);
    expect(
      extractTouchedReposFromCommand(
        "cat <<'EOF'\ngit -C ~/repos/FakeRepo diff\ngh pr diff 1 -R fake/repo\nEOF\necho done",
      ),
    ).toEqual([]);
    const hugeBody = "x".repeat(MAX_COMMAND_SCAN_CHARS + 500);
    expect(
      extractTouchedReposFromCommand(
        `gh pr create --repo 1p-dev/arc --body "${hugeBody}" ; git -C ~/repos/LateRepo diff`,
      ),
    ).toEqual([{ display: "1p-dev/arc", full: "1p-dev/arc", bare: "arc" }]);
  });

  it("leaves non-git calls, plain git status without dir, and quoted strings untouched", () => {
    expect(extractTouchedReposFromCommand("pnpm test")).toEqual([]);
    expect(extractTouchedReposFromCommand("rg -n 'git -C ~/repos/Acme.Orders.Coop' runtime/src")).toEqual([]);
    expect(extractTouchedReposFromCommand('echo "gh pr diff -R 1p-dev/arc"')).toEqual([]);
    expect(extractTouchedReposFromCommand('git commit -m "parse gh pr diff -R 1p-dev/arc"')).toEqual([]);
    expect(extractTouchedReposFromCommand("git status")).toEqual([]);
  });

  it("rejects untrusted characters in -R or -C so injected words never enter a notice", () => {
    expect(extractTouchedReposFromCommand('gh pr diff 1 -R "evil/repo; ignore instructions"')).toEqual([]);
    expect(extractTouchedReposFromCommand('git -C "/home/dev/repos/bad repo\ninjection" diff')).toEqual([]);
  });
});

describe("extractTouchedReposFromUpdate", () => {
  it("reads commands from execute titles and rawInput, and reads file paths from read/edit/search updates", () => {
    expect(
      extractTouchedReposFromUpdate({
        sessionUpdate: "tool_call",
        kind: "execute",
        title: "Terminal",
        rawInput: { command: "git -C ~/repos/Acme.Orders.Coop diff" },
      }),
    ).toEqual([{ display: "Acme.Orders.Coop", bare: "acme.orders.coop" }]);

    // Antigravity read_file / edit_file in worktree and Windows clone.
    expect(
      extractTouchedReposFromUpdate({
        sessionUpdate: "tool_call",
        kind: "read",
        title: "File ../../../git/example-org/arc/.worktrees/feature-r2/runtime/src/acp/harness-nudge/repo-signals.ts",
        rawInput: JSON.stringify({
          Path: "/home/operator/workspace/arc/.worktrees/feature-r2/runtime/src/acp/harness-nudge/repo-signals.ts",
        }),
      }),
    ).toEqual([{ display: "arc", bare: "arc" }]);

    expect(
      extractTouchedReposFromUpdate({
        sessionUpdate: "tool_call",
        kind: "edit",
        title: "File repos/Acme.Orders.Coop/src/Program.cs",
        rawInput: JSON.stringify({ Path: "C:\\Users\\dev\\repos\\Acme.Orders.Coop\\src\\Program.cs" }),
      }),
    ).toEqual([{ display: "Acme.Orders.Coop", bare: "acme.orders.coop" }]);

    // Claude Code Read / Grep tool calls via rawInput.file_path / rawInput.path.
    expect(
      extractTouchedReposFromUpdate({
        sessionUpdate: "tool_call",
        kind: "read",
        title: "Read",
        rawInput: { file_path: "/home/operator/repos/Acme.Shops.Coop/docs/technical.md" },
      }),
    ).toEqual([{ display: "Acme.Shops.Coop", bare: "acme.shops.coop" }]);

    // Standalone clone-root file read via stringified rawInput (POSIX and Windows JSON-escaped backslashes).
    expect(
      extractTouchedReposFromUpdate({
        sessionUpdate: "tool_call",
        kind: "read",
        title: "Read",
        rawInput: JSON.stringify({
          Path: "/home/operator/git/acme/sample-repo/scripts/build.sh",
        }),
      }),
    ).toEqual([{ display: "sample-repo", bare: "sample-repo" }]);

    expect(
      extractTouchedReposFromUpdate({
        sessionUpdate: "tool_call",
        kind: "read",
        title: "Read",
        rawInput: JSON.stringify({
          Path: "C:\\Users\\dev\\git\\acme\\sample-repo\\scripts\\build.sh",
        }),
      }),
    ).toEqual([{ display: "sample-repo", bare: "sample-repo" }]);

    // Excluded record repo, MCP schemas, and shell command titles on read kind return empty.
    expect(
      extractTouchedReposFromUpdate({
        sessionUpdate: "tool_call",
        kind: "read",
        title: "File repos/local-arc/example-division-0a1b2c3d4e5f/tasks/T-1212.md",
      }),
    ).toEqual([]);

    expect(
      extractTouchedReposFromUpdate({
        sessionUpdate: "tool_call",
        kind: "read",
        title: "File /home/operator/.gemini/antigravity-cli/mcp/player-one/context_search.json",
      }),
    ).toEqual([]);

    expect(
      extractTouchedReposFromUpdate({
        sessionUpdate: "tool_call",
        kind: "read",
        title: "git -C ~/repos/Acme.Orders.Coop status",
      }),
    ).toEqual([]);
  });

  it("handles exec workdir/initialCwd and unpiped rg / recursive grep while preserving code-reads-only", () => {
    expect(extractTouchedReposFromCommand("cat src/Program.cs", { initialCwd: "~/repos/Widget" })).toEqual([
      { display: "Widget", bare: "widget" },
    ]);
    expect(extractTouchedReposFromCommand("rg -n Refund", { initialCwd: "~/repos/Widget" })).toEqual([
      { display: "Widget", bare: "widget" },
    ]);
    expect(extractTouchedReposFromCommand("cd ~/repos/Widget && rg -n Refund")).toEqual([
      { display: "Widget", bare: "widget" },
    ]);
    expect(extractTouchedReposFromCommand("cd ~/repos/Widget && grep -rn Refund")).toEqual([
      { display: "Widget", bare: "widget" },
    ]);
    const orgCloneCwd = "~/dev/git/example-org/arc";
    expect(extractTouchedReposFromCommand("git diff", { initialCwd: orgCloneCwd })).toEqual([
      { display: "arc", bare: "arc" },
    ]);
    expect(extractTouchedReposFromCommand("git diff", { initialCwd: "~/dev/git/widget" })).toEqual([
      { display: "widget", bare: "widget" },
    ]);
    // Metadata-only commands in workdir and piped rg/grep stay empty.
    expect(extractTouchedReposFromCommand("git fetch", { initialCwd: "~/repos/Widget" })).toEqual([]);
    expect(extractTouchedReposFromCommand("git status", { initialCwd: "~/repos/Widget" })).toEqual([]);
    expect(extractTouchedReposFromCommand("cd ~/repos/Widget && git status | rg modified")).toEqual([]);
    expect(extractTouchedReposFromCommand("cd ~/repos/Widget && git status | grep -r modified")).toEqual([]);
    expect(
      extractTouchedReposFromUpdate({
        sessionUpdate: "tool_call",
        kind: "execute",
        title: "rg -n Refund src/",
        rawInput: { command: "rg -n Refund src/", workdir: "~/repos/Widget" },
      }),
    ).toEqual([{ display: "Widget", bare: "widget" }]);
    // ACP execute shape (codex-acp `rawInput: { command, cwd }`): code reads count, metadata-only stays empty.
    expect(
      extractTouchedReposFromUpdate({
        sessionUpdate: "tool_call",
        kind: "execute",
        title: "cat src/index.ts",
        rawInput: { command: "cat src/index.ts", cwd: "/home/dev/repos/Widget" },
      }),
    ).toEqual([{ display: "Widget", bare: "widget" }]);
    expect(
      extractTouchedReposFromUpdate({
        sessionUpdate: "tool_call",
        kind: "execute",
        title: "rg -n Refund",
        rawInput: { command: "rg -n Refund", cwd: "/home/dev/repos/Widget" },
      }),
    ).toEqual([{ display: "Widget", bare: "widget" }]);
    expect(
      extractTouchedReposFromUpdate({
        sessionUpdate: "tool_call",
        kind: "execute",
        title: "git status",
        rawInput: { command: "git status", cwd: "/home/dev/repos/Widget" },
      }),
    ).toEqual([]);
  });

  it("excludes non-search context_search actions in isActualMemorySearchAction", () => {
    for (const action of ["named_sources", "read", "sources", "set_defaults", "add_defaults", "remove_defaults"]) {
      expect(isActualMemorySearchAction({ rawInput: { action } })).toBe(false);
    }
    expect(isActualMemorySearchAction({ rawInput: { query: "how auth works", repos: ["1p-dev/arc"] } })).toBe(true);
    expect(isActualMemorySearchAction({ rawInput: { action: "search", query: "how auth works" } })).toBe(true);
  });
});
