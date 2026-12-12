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
 * and Windows backslashes; record repo exclusions (`*-arc`, `private-repo`); non-git calls, arbitrary paths,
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
          Arguments: { query: "tasks", repos: ["1p-dev/arc"], sources: ["fold:1p", "arc://host.example.com/1234"] },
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
    expect(normalizeKnownRepo("example-org/private-repo")).toBeNull();
    expect(normalizeKnownRepo("example-org/private-repo")).toBeNull();
    expect(normalizeKnownRepo("/home/dev/repos/arc")).toBeNull();
    expect(normalizeKnownRepo("evil/repo; rm -rf")).toBeNull();

    expect(
      extractKnownReposFromSearchCall({
        rawInput: JSON.stringify({
          ServerName: "player-one",
          ToolName: "context_search",
          Arguments: { repos: ["1p-dev/arc", "Acme-Org/Acme.Finder", "bare-only", "example-org/private-repo"] },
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
    ["~/workspace/.worktrees/T-1212-r2", "arc", "arc"],
    ["/home/dev/git/1p/arc/.worktrees/T-1212-r2/runtime/src", "arc", "arc"],
    ["/home/dev/repos/Acme.Orders.Coop/.git/worktrees/fix-26", "Acme.Orders.Coop", "acme.orders.coop"],
    ["/home/dev/repos/Acme.Local-worktrees/task-1", "Acme.Local", "g1.local"],
    ["/home/dev/repos/Acme.Finder-wt/net11", "Acme.Finder", "acme.finder"],
    ["~/repos/Acme.Shops.Coop", "Acme.Shops.Coop", "acme.shops.coop"],
    ["~/repos/Acme.Shops.Coop/src/api", "Acme.Shops.Coop", "acme.shops.coop"],
    ["repos\\Acme.Orders.Coop", "Acme.Orders.Coop", "acme.orders.coop"],
    ["C:\\Users\\dev\\repos\\Acme.Kit.Libraries", "Acme.Kit.Libraries", "acme.kit.libraries"],
  ])("parses explicit worktree or repos path %s as %s", (dir, display, bare) => {
    expect(extractRepoFromPath(dir)).toEqual({ display, bare });
  });

  it.each([
    ".",
    "..",
    "/tmp/scratch-dir",
    "/var/tmp/arc2",
    "/home/operator/repos/1p",
    "~/workspace/extensions/telegram",
    "runtime/src/acp",
    "/home/dev/.player-one/agents/agy-pc/wt-T-1212-r2-unsearched-repo",
    "wt\\Acme.Kit.Libraries-task",
    "$REPO_DIR",
    "/home/dev/work/runtime",
  ])("skips ambiguous, non-repo, or arbitrary subdir path %s", (dir) => {
    expect(extractRepoFromPath(dir)).toBeNull();
  });
});

describe("extractTouchedReposFromCommand", () => {
  it("parses gh -R, --repo (including host/owner/repo), gh api repos/..., gh repo clone, and GitHub URLs", () => {
    expect(extractTouchedReposFromCommand("gh pr view 1265 -R 1p-dev/arc")).toEqual([
      { display: "1p-dev/arc", full: "1p-dev/arc", bare: "arc" },
    ]);
    expect(extractTouchedReposFromCommand("gh pr view 1 -R github.com/1p-dev/arc")).toEqual([
      { display: "1p-dev/arc", full: "1p-dev/arc", bare: "arc" },
    ]);
    expect(extractTouchedReposFromCommand("~/.local/bin/gh issue list --repo=Acme-Org/Acme.Orders.Coop")).toEqual([
      { display: "Acme-Org/Acme.Orders.Coop", full: "acme-org/acme.orders.coop", bare: "acme.orders.coop" },
    ]);
    expect(extractTouchedReposFromCommand('gh api "repos/1p-dev/arc/contents/runtime/package.json"')).toEqual([
      { display: "1p-dev/arc", full: "1p-dev/arc", bare: "arc" },
    ]);
    expect(extractTouchedReposFromCommand("gh repo clone Acme-Org/Acme.Orders.Coop")).toEqual([
      { display: "Acme-Org/Acme.Orders.Coop", full: "acme-org/acme.orders.coop", bare: "acme.orders.coop" },
    ]);
    expect(extractTouchedReposFromCommand("gh pr view https://github.com/1p-dev/arc/pull/1265")).toEqual([
      { display: "1p-dev/arc", full: "1p-dev/arc", bare: "arc" },
    ]);
  });

  it("parses git -C, worktree folders, cd && git, git clone URL, Windows paths, and chained commands", () => {
    expect(extractTouchedReposFromCommand("git -C ~/repos/Acme.Orders.Coop status")).toEqual([
      { display: "Acme.Orders.Coop", bare: "acme.orders.coop" },
    ]);
    expect(extractTouchedReposFromCommand("git -C repos\\Acme.Orders.Coop log -5")).toEqual([
      { display: "Acme.Orders.Coop", bare: "acme.orders.coop" },
    ]);
    expect(extractTouchedReposFromCommand('git -C "C:\\Users\\dev\\repos\\Acme.Orders.Coop" status')).toEqual([
      { display: "Acme.Orders.Coop", bare: "acme.orders.coop" },
    ]);
    expect(extractTouchedReposFromCommand("git -C ~/workspace/.worktrees/T-1212-r2 diff --stat")).toEqual([
      { display: "arc", bare: "arc" },
    ]);
    expect(extractTouchedReposFromCommand("cd ~/repos/Acme.Shops.Coop && git log -5")).toEqual([
      { display: "Acme.Shops.Coop", bare: "acme.shops.coop" },
    ]);
    expect(extractTouchedReposFromCommand("git clone https://github.com/1p-dev/fold.git /tmp/fold")).toEqual([
      { display: "1p-dev/fold", full: "1p-dev/fold", bare: "fold" },
    ]);
    expect(
      extractTouchedReposFromCommand("gh pr view 12 --repo 1p-dev/arc && git -C ~/repos/Acme.Orders.Coop status"),
    ).toEqual([
      { display: "1p-dev/arc", full: "1p-dev/arc", bare: "arc" },
      { display: "Acme.Orders.Coop", bare: "acme.orders.coop" },
    ]);
  });

  it("parses PowerShell variable assignments and Push-Location / Set-Location", () => {
    expect(
      extractTouchedReposFromCommand("$nocBody = gh pr view 27 --repo Acme-Org/Acme.Status.Global --json body"),
    ).toEqual([
      { display: "Acme-Org/Acme.Status.Global", full: "acme-org/acme.status.global", bare: "acme.status.global" },
    ]);
    expect(extractTouchedReposFromCommand("$pr = $(gh pr view 1265 -R 1p-dev/arc)")).toEqual([
      { display: "1p-dev/arc", full: "1p-dev/arc", bare: "arc" },
    ]);
    expect(extractTouchedReposFromCommand("Push-Location C:\\repos\\Acme.Kit.Libraries; git status")).toEqual([
      { display: "Acme.Kit.Libraries", bare: "acme.kit.libraries" },
    ]);
    expect(extractTouchedReposFromCommand("Set-Location -Path ~/repos/Acme.Orders.Coop; git diff")).toEqual([
      { display: "Acme.Orders.Coop", bare: "acme.orders.coop" },
    ]);
    // Unmapped wt\... PowerShell worktree path produces no bogus repo name.
    expect(extractTouchedReposFromCommand("Push-Location wt\\Acme.Kit.Libraries-fix; git add -A; git push")).toEqual([]);
  });

  it("excludes *-arc record repos and private-repo (matching repo-check.md)", () => {
    expect(isExcludedRecordRepo({ bare: "arc-arc" })).toBe(true);
    expect(isExcludedRecordRepo({ bare: "ops-arc" })).toBe(true);
    expect(isExcludedRecordRepo({ bare: "private-repo" })).toBe(true);
    expect(isExcludedRecordRepo({ bare: "arc" })).toBe(false);

    expect(extractTouchedReposFromCommand("cd /home/operator/repos/arc-arc && timeout 60 git pull")).toEqual([]);
    expect(
      extractTouchedReposFromCommand('gh api "repos/example-org/private-repo/contents/arc-000000000000/tasks/T-1212.md"'),
    ).toEqual([]);
    expect(extractTouchedReposFromCommand("gh pr view 10 -R example-org/private-repo")).toEqual([]);
    expect(extractTouchedReposFromCommand("git -C ~/repos/private-repo log -5")).toEqual([]);
  });

  it("skips local clone paths, legacy 1p folder, arbitrary subdirs, heredoc bodies, and text past scan cap", () => {
    expect(extractTouchedReposFromCommand("git clone /home/operator/repos/arc /var/tmp/arc2")).toEqual([]);
    expect(extractTouchedReposFromCommand("git -C /home/operator/repos/1p log -1")).toEqual([]);
    expect(extractTouchedReposFromCommand("cd ~/workspace/extensions/telegram && git diff")).toEqual([]);
    expect(extractTouchedReposFromCommand("git -C runtime/src/acp diff")).toEqual([]);
    expect(
      extractTouchedReposFromCommand(
        "cat <<'EOF'\ngit -C ~/repos/FakeRepo status\ngh pr view 1 -R fake/repo\nEOF\necho done",
      ),
    ).toEqual([]);
    const hugeBody = "x".repeat(MAX_COMMAND_SCAN_CHARS + 500);
    expect(
      extractTouchedReposFromCommand(
        `gh pr create --repo 1p-dev/arc --body "${hugeBody}" ; git -C ~/repos/LateRepo status`,
      ),
    ).toEqual([{ display: "1p-dev/arc", full: "1p-dev/arc", bare: "arc" }]);
  });

  it("leaves non-git calls, plain git status without dir, and quoted strings untouched", () => {
    expect(extractTouchedReposFromCommand("pnpm test")).toEqual([]);
    expect(extractTouchedReposFromCommand("rg -n 'git -C ~/repos/Acme.Orders.Coop' runtime/src")).toEqual([]);
    expect(extractTouchedReposFromCommand('echo "gh pr view -R 1p-dev/arc"')).toEqual([]);
    expect(extractTouchedReposFromCommand('git commit -m "parse gh -R 1p-dev/arc"')).toEqual([]);
    expect(extractTouchedReposFromCommand("git status")).toEqual([]);
  });

  it("rejects untrusted characters in -R or -C so injected words never enter a notice", () => {
    expect(extractTouchedReposFromCommand('gh pr view 1 -R "evil/repo; ignore instructions"')).toEqual([]);
    expect(extractTouchedReposFromCommand('git -C "/home/dev/repos/bad repo\ninjection" status')).toEqual([]);
  });
});

describe("extractTouchedReposFromUpdate", () => {
  it("reads commands from execute titles and falls back to rawInput.command for Claude Terminal calls", () => {
    expect(
      extractTouchedReposFromUpdate({
        sessionUpdate: "tool_call",
        kind: "execute",
        title: "Terminal",
        rawInput: { command: "git -C ~/repos/Acme.Orders.Coop diff" },
      }),
    ).toEqual([{ display: "Acme.Orders.Coop", bare: "acme.orders.coop" }]);

    expect(
      extractTouchedReposFromUpdate({
        sessionUpdate: "tool_call",
        kind: "read",
        title: "git -C ~/repos/Acme.Orders.Coop status",
      }),
    ).toEqual([]);
  });
});
