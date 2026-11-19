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
import { localRepoRulesNotice, markRepoRuleFileRead } from "./notice.js";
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
  it("points the first time in a repository to its rule files, as one line naming paths and not content", () => {
    const line = localRepoRulesNotice({ sessionKey: SESSION, folder: path.join(repo, "runtime", "src") });
    expect(line).toBe(repoRulesLine([path.join(repo, "AGENTS.md"), path.join(repo, "CLAUDE.md")]));
    expect(line).toContain("Read them in full before you change anything here.");
    expect(line).not.toContain("rules\n");
    expect(line?.split("\n")).toHaveLength(1);
  });

  it("does not point a second time in the same repository", () => {
    expect(localRepoRulesNotice({ sessionKey: SESSION, folder: repo })).toBeDefined();
    expect(localRepoRulesNotice({ sessionKey: SESSION, folder: repo })).toBeUndefined();
    expect(localRepoRulesNotice({ sessionKey: SESSION, folder: path.join(repo, "runtime") })).toBeUndefined();
  });

  it("points once more to a nested rule file the first time the session works under it", () => {
    localRepoRulesNotice({ sessionKey: SESSION, folder: repo });
    expect(localRepoRulesNotice({ sessionKey: SESSION, folder: path.join(repo, "ui", "src") })).toBe(
      repoRulesLine([path.join(repo, "ui", "AGENTS.md")]),
    );
  });

  it("points again after the session compacts, but never to a rule file deleted since", () => {
    localRepoRulesNotice({ sessionKey: SESSION, folder: repo });
    forgetRepoRulesTold(SESSION);
    fs.rmSync(path.join(repo, "CLAUDE.md"));
    resetLocalRepoRulesForTests();
    expect(localRepoRulesNotice({ sessionKey: SESSION, folder: repo })).toBe(
      repoRulesLine([path.join(repo, "AGENTS.md")]),
    );
  });

  it("keeps sessions apart", () => {
    localRepoRulesNotice({ sessionKey: SESSION, folder: repo });
    expect(localRepoRulesNotice({ sessionKey: "agent:other:main", folder: repo })).toBeDefined();
  });

  it("points a worktree inside the main checkout to the worktree's own files, not the main checkout's", () => {
    localRepoRulesNotice({ sessionKey: SESSION, folder: repo });
    const worktree = path.join(repo, ".worktrees", "T-1");
    touch(path.join(worktree, ".git"), "gitdir: ../../.git/worktrees/T-1\n");
    touch(path.join(worktree, "AGENTS.md"));
    fs.mkdirSync(path.join(worktree, "src"), { recursive: true });
    expect(localRepoRulesNotice({ sessionKey: SESSION, folder: path.join(worktree, "src") })).toBe(
      repoRulesLine([path.join(worktree, "AGENTS.md")]),
    );
  });

  it("treats a nested repository as its own, stopping at its .git", () => {
    const nested = path.join(repo, "vendor", "lib");
    fs.mkdirSync(path.join(nested, ".git"), { recursive: true });
    expect(localRepoRulesNotice({ sessionKey: SESSION, folder: nested })).toBeUndefined();
    touch(path.join(nested, "AGENTS.md"));
    resetLocalRepoRulesForTests();
    expect(localRepoRulesNotice({ sessionKey: SESSION, folder: nested })).toBe(
      repoRulesLine([path.join(nested, "AGENTS.md")]),
    );
  });

  it("says nothing outside a repository, or in one with no rule files", () => {
    expect(localRepoRulesNotice({ sessionKey: SESSION, folder: root })).toBeUndefined();
    const bare = path.join(root, "bare");
    fs.mkdirSync(path.join(bare, ".git"), { recursive: true });
    expect(localRepoRulesNotice({ sessionKey: SESSION, folder: bare })).toBeUndefined();
  });

  it("leaves out an instruction file the prompt already carries", () => {
    const workspace = path.join(root, "agent-ws");
    fs.mkdirSync(path.join(workspace, ".git"), { recursive: true });
    touch(path.join(workspace, "AGENTS.md"));
    expect(
      localRepoRulesNotice({ sessionKey: SESSION, folder: workspace, agentWorkspaceDir: workspace }),
    ).toBeUndefined();
    mocks.siteFile = path.join(repo, "AGENTS.md");
    try {
      expect(localRepoRulesNotice({ sessionKey: SESSION, folder: repo })).toBe(
        repoRulesLine([path.join(repo, "CLAUDE.md")]),
      );
    } finally {
      mocks.siteFile = "/nowhere/ALL-AGENTS.md";
    }
  });

  it("needs a session to remember it told", () => {
    expect(localRepoRulesNotice({ sessionKey: undefined, folder: repo })).toBeUndefined();
  });

  it("does not point to a rule file the session has read whole already", () => {
    markRepoRuleFileRead({ sessionKey: SESSION, file: path.join(repo, "AGENTS.md") });
    expect(localRepoRulesNotice({ sessionKey: SESSION, folder: repo })).toBe(
      repoRulesLine([path.join(repo, "CLAUDE.md")]),
    );
  });

  it("quotes each path, so a control character cannot change the line's shape", () => {
    const odd = path.join(root, "odd\nname");
    fs.mkdirSync(path.join(odd, ".git"), { recursive: true });
    touch(path.join(odd, "AGENTS.md"));
    const line = localRepoRulesNotice({ sessionKey: SESSION, folder: odd });
    expect(line?.split("\n")).toHaveLength(1);
    expect(line).toContain(JSON.stringify(path.join(odd, "AGENTS.md")));
  });
});

describe("the access boundary and real paths", () => {
  it("names nothing outside the folder a tool was granted, even when the rule applies", () => {
    // A grant to `runtime/` of a repository whose root is outside the grant:
    // the read was allowed, a look past it was not.
    expect(
      localRepoRulesNotice({
        sessionKey: SESSION,
        folder: path.join(repo, "runtime", "src"),
        boundary: path.join(repo, "runtime"),
      }),
    ).toBeUndefined();
  });

  it("names the rule files of a repository that sits wholly inside the grant", () => {
    expect(localRepoRulesNotice({ sessionKey: SESSION, folder: path.join(repo, "runtime"), boundary: root })).toBe(
      repoRulesLine([path.join(repo, "AGENTS.md"), path.join(repo, "CLAUDE.md")]),
    );
  });

  it("never names a rule file whose symlink points outside the repository", () => {
    const outside = path.join(root, "secret", "AGENTS.md");
    touch(outside);
    const linked = path.join(root, "linked");
    fs.mkdirSync(path.join(linked, ".git"), { recursive: true });
    fs.symlinkSync(outside, path.join(linked, "AGENTS.md"));
    expect(localRepoRulesNotice({ sessionKey: SESSION, folder: linked })).toBeUndefined();
  });

  it("never names a symlinked rule file, even one pointing inside the repository", () => {
    // Two identities for one file (link spelling, real path) let a whole read
    // be pointed back at itself; the line names regular files only.
    const inner = path.join(repo, "docs", "RULES.md");
    touch(inner);
    const linked = path.join(root, "linked-in");
    fs.mkdirSync(path.join(linked, ".git"), { recursive: true });
    fs.symlinkSync(path.join(linked, "real-rules.md"), path.join(linked, "AGENTS.md"));
    touch(path.join(linked, "real-rules.md"));
    expect(localRepoRulesNotice({ sessionKey: SESSION, folder: linked })).toBeUndefined();
  });

  it("a whole read of a rule file through a symlinked folder is recorded under the name the line uses", () => {
    const alias = path.join(root, "alias-to-repo");
    fs.symlinkSync(repo, alias);
    markRepoRuleFileRead({ sessionKey: SESSION, file: path.join(alias, "AGENTS.md") });
    expect(localRepoRulesNotice({ sessionKey: SESSION, folder: repo })).toBe(
      repoRulesLine([path.join(repo, "CLAUDE.md")]),
    );
  });

  it("says nothing for a folder reached through a symlink that leaves the grant", () => {
    const grant = path.join(root, "grant");
    fs.mkdirSync(grant, { recursive: true });
    fs.symlinkSync(repo, path.join(grant, "escape"));
    expect(
      localRepoRulesNotice({ sessionKey: SESSION, folder: path.join(grant, "escape"), boundary: grant }),
    ).toBeUndefined();
  });

  it("finds the real repository root through a symlinked alias, and two spellings are one repository", () => {
    const alias = path.join(root, "alias-to-runtime");
    fs.symlinkSync(path.join(repo, "runtime"), alias);
    expect(findLocalRepoRules(alias)?.root).toBe(repo);
    expect(localRepoRulesNotice({ sessionKey: SESSION, folder: alias })).toBeDefined();
    expect(localRepoRulesNotice({ sessionKey: SESSION, folder: path.join(repo, "runtime") })).toBeUndefined();
  });
});

describe("freshness", () => {
  it("sees a repository and a rule file that appear after the folder was first checked", () => {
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
