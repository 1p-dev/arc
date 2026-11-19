// Gate 2 part 3 (T-7b2e5d9a3c46): a session working in a repository on the
// gateway host is pointed, once per rule file, to that repository's AGENTS.md
// and CLAUDE.md, never past the folder the calling tool may reach.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ siteFile: "/nowhere/ALL-AGENTS.md" }));

vi.mock("../../instructions/store.js", () => ({
  AGENT_INSTRUCTIONS_FILENAME: "AGENTS.md",
  resolveAllAgentsFilePath: () => mocks.siteFile,
  resolveProjectAgentsFilePath: (id: string) => `/nowhere/projects/${id}/PROJECT-AGENTS.md`,
}));
vi.mock("../../projects/store.js", () => ({ getSessionProjectId: () => "p1" }));
vi.mock("../registry/agent-workspace.js", () => ({ resolveAgentWorkspaceDirSync: () => "/nowhere/agent" }));

import { findLocalRepoRules, resetLocalRepoRulesForTests } from "./find-local.js";
import { repoRulesLine, resetRepoRulesLogForTests } from "./line.js";
import { markRepoRuleFileRead, repoRulesNoticeFor, type RepoRulesNoticeParams } from "./notice.js";

/** The notice with every candidate admitted: these cases are about discovery, not the tools' guards. */
const localRepoRulesNotice = (
  params: Omit<RepoRulesNoticeParams, "mayName"> & Partial<Pick<RepoRulesNoticeParams, "mayName">>,
) => repoRulesNoticeFor({ mayName: async () => true, ...params });
import { forgetRepoRulesTold, resetRepoRulesToldForTests } from "./told.js";

const SESSION = "agent:coder:subagent:a2a-1";

let root: string;
let repo: string;

function touch(file: string, content = "rules\n"): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

beforeEach(() => {
  resetLocalRepoRulesForTests();
  resetRepoRulesToldForTests();
  resetRepoRulesLogForTests();
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "repo-rules-")));
  repo = path.join(root, "arc");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  touch(path.join(repo, "AGENTS.md"));
  touch(path.join(repo, "CLAUDE.md"));
  touch(path.join(repo, "ui", "AGENTS.md"));
  fs.mkdirSync(path.join(repo, "ui", "src"), { recursive: true });
  fs.mkdirSync(path.join(repo, "runtime", "src"), { recursive: true });
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("the pointer on this host", () => {
  it("points the first time in a repository to its rule files, as one line naming paths and not content", async () => {
    const line = await localRepoRulesNotice({ sessionKey: SESSION, folder: path.join(repo, "runtime", "src") });
    expect(line).toBe(repoRulesLine([path.join(repo, "AGENTS.md"), path.join(repo, "CLAUDE.md")]));
    expect(line).toContain("Read them in full before you change anything here.");
    expect(line).not.toContain("rules\n");
    expect(line?.split("\n")).toHaveLength(1);
  });

  it("does not point a second time in the same repository", async () => {
    expect(await localRepoRulesNotice({ sessionKey: SESSION, folder: repo })).toBeDefined();
    expect(await localRepoRulesNotice({ sessionKey: SESSION, folder: repo })).toBeUndefined();
    expect(await localRepoRulesNotice({ sessionKey: SESSION, folder: path.join(repo, "runtime") })).toBeUndefined();
  });

  it("points once more to a nested rule file the first time the session works under it", async () => {
    await localRepoRulesNotice({ sessionKey: SESSION, folder: repo });
    expect(await localRepoRulesNotice({ sessionKey: SESSION, folder: path.join(repo, "ui", "src") })).toBe(
      repoRulesLine([path.join(repo, "ui", "AGENTS.md")]),
    );
  });

  it("points again after the session compacts, but never to a rule file deleted since", async () => {
    await localRepoRulesNotice({ sessionKey: SESSION, folder: repo });
    forgetRepoRulesTold(SESSION);
    fs.rmSync(path.join(repo, "CLAUDE.md"));
    resetLocalRepoRulesForTests();
    expect(await localRepoRulesNotice({ sessionKey: SESSION, folder: repo })).toBe(
      repoRulesLine([path.join(repo, "AGENTS.md")]),
    );
  });

  it("keeps sessions apart", async () => {
    await localRepoRulesNotice({ sessionKey: SESSION, folder: repo });
    expect(await localRepoRulesNotice({ sessionKey: "agent:other:main", folder: repo })).toBeDefined();
  });

  it("points a worktree inside the main checkout to the worktree's own files, not the main checkout's", async () => {
    await localRepoRulesNotice({ sessionKey: SESSION, folder: repo });
    const worktree = path.join(repo, ".worktrees", "T-1");
    touch(path.join(worktree, ".git"), "gitdir: ../../.git/worktrees/T-1\n");
    touch(path.join(worktree, "AGENTS.md"));
    fs.mkdirSync(path.join(worktree, "src"), { recursive: true });
    expect(await localRepoRulesNotice({ sessionKey: SESSION, folder: path.join(worktree, "src") })).toBe(
      repoRulesLine([path.join(worktree, "AGENTS.md")]),
    );
  });

  it("treats a nested repository as its own, stopping at its .git", async () => {
    const nested = path.join(repo, "vendor", "lib");
    fs.mkdirSync(path.join(nested, ".git"), { recursive: true });
    expect(await localRepoRulesNotice({ sessionKey: SESSION, folder: nested })).toBeUndefined();
    touch(path.join(nested, "AGENTS.md"));
    resetLocalRepoRulesForTests();
    expect(await localRepoRulesNotice({ sessionKey: SESSION, folder: nested })).toBe(
      repoRulesLine([path.join(nested, "AGENTS.md")]),
    );
  });

  it("says nothing outside a repository, or in one with no rule files", async () => {
    expect(await localRepoRulesNotice({ sessionKey: SESSION, folder: root })).toBeUndefined();
    const bare = path.join(root, "bare");
    fs.mkdirSync(path.join(bare, ".git"), { recursive: true });
    expect(await localRepoRulesNotice({ sessionKey: SESSION, folder: bare })).toBeUndefined();
  });

  it("leaves out an instruction file the prompt already carries", async () => {
    const workspace = path.join(root, "agent-ws");
    fs.mkdirSync(path.join(workspace, ".git"), { recursive: true });
    touch(path.join(workspace, "AGENTS.md"));
    expect(
      await localRepoRulesNotice({ sessionKey: SESSION, folder: workspace, agentWorkspaceDir: workspace }),
    ).toBeUndefined();
    mocks.siteFile = path.join(repo, "AGENTS.md");
    try {
      expect(await localRepoRulesNotice({ sessionKey: SESSION, folder: repo })).toBe(
        repoRulesLine([path.join(repo, "CLAUDE.md")]),
      );
    } finally {
      mocks.siteFile = "/nowhere/ALL-AGENTS.md";
    }
  });

  it("needs a session to remember it told", async () => {
    expect(await localRepoRulesNotice({ sessionKey: undefined, folder: repo })).toBeUndefined();
  });

  it("does not point to a rule file the session has read whole already", async () => {
    markRepoRuleFileRead({ sessionKey: SESSION, file: path.join(repo, "AGENTS.md") });
    expect(await localRepoRulesNotice({ sessionKey: SESSION, folder: repo })).toBe(
      repoRulesLine([path.join(repo, "CLAUDE.md")]),
    );
  });

  it("quotes each path, so a control character cannot change the line's shape", async () => {
    const odd = path.join(root, "odd\nname");
    fs.mkdirSync(path.join(odd, ".git"), { recursive: true });
    touch(path.join(odd, "AGENTS.md"));
    const line = await localRepoRulesNotice({ sessionKey: SESSION, folder: odd });
    expect(line?.split("\n")).toHaveLength(1);
    expect(line).toContain(JSON.stringify(path.join(odd, "AGENTS.md")));
  });
});

describe("the access boundary and real paths", () => {
  it("names nothing outside the folder a tool was granted, even when the rule applies", async () => {
    // A grant to `runtime/` of a repository whose root is outside the grant:
    // the read was allowed, a look past it was not.
    expect(
      await localRepoRulesNotice({
        sessionKey: SESSION,
        folder: path.join(repo, "runtime", "src"),
        boundary: path.join(repo, "runtime"),
      }),
    ).toBeUndefined();
  });

  it("names the rule files of a repository that sits wholly inside the grant", async () => {
    expect(
      await localRepoRulesNotice({ sessionKey: SESSION, folder: path.join(repo, "runtime"), boundary: root }),
    ).toBe(repoRulesLine([path.join(repo, "AGENTS.md"), path.join(repo, "CLAUDE.md")]));
  });

  it("never names a rule file whose symlink points outside the repository", async () => {
    const outside = path.join(root, "secret", "AGENTS.md");
    touch(outside);
    const linked = path.join(root, "linked");
    fs.mkdirSync(path.join(linked, ".git"), { recursive: true });
    fs.symlinkSync(outside, path.join(linked, "AGENTS.md"));
    expect(await localRepoRulesNotice({ sessionKey: SESSION, folder: linked })).toBeUndefined();
  });

  it("never names a symlinked rule file, even one pointing inside the repository", async () => {
    // Two identities for one file (link spelling, real path) let a whole read
    // be pointed back at itself; the line names regular files only.
    const inner = path.join(repo, "docs", "RULES.md");
    touch(inner);
    const linked = path.join(root, "linked-in");
    fs.mkdirSync(path.join(linked, ".git"), { recursive: true });
    fs.symlinkSync(path.join(linked, "real-rules.md"), path.join(linked, "AGENTS.md"));
    touch(path.join(linked, "real-rules.md"));
    expect(await localRepoRulesNotice({ sessionKey: SESSION, folder: linked })).toBeUndefined();
  });

  it("a whole read of a rule file through a symlinked folder is recorded under the name the line uses", async () => {
    const alias = path.join(root, "alias-to-repo");
    fs.symlinkSync(repo, alias);
    markRepoRuleFileRead({ sessionKey: SESSION, file: path.join(alias, "AGENTS.md") });
    expect(await localRepoRulesNotice({ sessionKey: SESSION, folder: repo })).toBe(
      repoRulesLine([path.join(repo, "CLAUDE.md")]),
    );
  });

  it("never names a rule file that has a second hard link, which may live anywhere", async () => {
    const linked = path.join(root, "hardlinked");
    fs.mkdirSync(path.join(linked, ".git"), { recursive: true });
    touch(path.join(root, "elsewhere.md"));
    fs.linkSync(path.join(root, "elsewhere.md"), path.join(linked, "AGENTS.md"));
    expect(await localRepoRulesNotice({ sessionKey: SESSION, folder: linked })).toBeUndefined();
  });

  it("leaves out a file the calling tool's guard refuses, and does not record it as told", async () => {
    const refuseAgents = async (file: string) => path.basename(file) !== "AGENTS.md";
    expect(await localRepoRulesNotice({ sessionKey: SESSION, folder: repo, mayName: refuseAgents })).toBe(
      repoRulesLine([path.join(repo, "CLAUDE.md")]),
    );
    expect(await localRepoRulesNotice({ sessionKey: SESSION, folder: repo })).toBe(
      repoRulesLine([path.join(repo, "AGENTS.md")]),
    );
  });

  it("a guard that throws fails closed", async () => {
    const thrower = async () => {
      throw new Error("protected");
    };
    expect(await localRepoRulesNotice({ sessionKey: SESSION, folder: repo, mayName: thrower })).toBeUndefined();
  });

  it("says nothing for a folder reached through a symlink that leaves the grant", async () => {
    const grant = path.join(root, "grant");
    fs.mkdirSync(grant, { recursive: true });
    fs.symlinkSync(repo, path.join(grant, "escape"));
    expect(
      await localRepoRulesNotice({ sessionKey: SESSION, folder: path.join(grant, "escape"), boundary: grant }),
    ).toBeUndefined();
  });

  it("finds the real repository root through a symlinked alias, and two spellings are one repository", async () => {
    const alias = path.join(root, "alias-to-runtime");
    fs.symlinkSync(path.join(repo, "runtime"), alias);
    expect(findLocalRepoRules(alias)?.root).toBe(repo);
    expect(await localRepoRulesNotice({ sessionKey: SESSION, folder: alias })).toBeDefined();
    expect(await localRepoRulesNotice({ sessionKey: SESSION, folder: path.join(repo, "runtime") })).toBeUndefined();
  });
});

describe("freshness", () => {
  it("checks again before naming a rule file if the tool's read check awaited I/O", async () => {
    const candidate = path.join(repo, "AGENTS.md");
    const elsewhere = path.join(root, "elsewhere.md");
    touch(elsewhere);
    const line = await localRepoRulesNotice({
      sessionKey: SESSION,
      folder: repo,
      mayName: async (file) => {
        if (file === candidate) {
          fs.unlinkSync(candidate);
          fs.linkSync(elsewhere, candidate);
        }
        return true;
      },
    });
    expect(line).toBe(repoRulesLine([path.join(repo, "CLAUDE.md")]));
  });

  it("rechecks each candidate on every call: a rule file swapped for a link while the cache is warm is not named", () => {
    const t0 = 2_000_000;
    expect(findLocalRepoRules(repo, { now: t0 })?.files).toContain(path.join(repo, "AGENTS.md"));
    fs.rmSync(path.join(repo, "AGENTS.md"));
    touch(path.join(root, "outside.md"));
    fs.linkSync(path.join(root, "outside.md"), path.join(repo, "AGENTS.md"));
    expect(findLocalRepoRules(repo, { now: t0 + 1_000 })?.files).not.toContain(path.join(repo, "AGENTS.md"));
    fs.rmSync(path.join(repo, "AGENTS.md"));
    fs.symlinkSync(path.join(root, "outside.md"), path.join(repo, "AGENTS.md"));
    expect(findLocalRepoRules(repo, { now: t0 + 2_000 })?.files).not.toContain(path.join(repo, "AGENTS.md"));
    fs.rmSync(path.join(repo, "AGENTS.md"));
    expect(findLocalRepoRules(repo, { now: t0 + 3_000 })?.files).not.toContain(path.join(repo, "AGENTS.md"));
  });

  it("sees a repository and a rule file that appear after the folder was first checked", async () => {
    const later = path.join(root, "later");
    fs.mkdirSync(later, { recursive: true });
    const t0 = 1_000_000;
    expect(findLocalRepoRules(later, { now: t0 })).toBeNull();
    fs.mkdirSync(path.join(later, ".git"));
    touch(path.join(later, "AGENTS.md"));
    expect(findLocalRepoRules(later, { now: t0 + 1_000 })).toBeNull();
    expect(findLocalRepoRules(later, { now: t0 + 6_000 })?.files).toEqual([path.join(later, "AGENTS.md")]);
  });
});
