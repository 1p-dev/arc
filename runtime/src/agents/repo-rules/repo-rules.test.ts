// Gate 2 part 3 (T-7b2e5d9a3c46): a session working in a repository is pointed,
// once per rule file, to that repository's AGENTS.md and CLAUDE.md, on this
// host and on a paired computer.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  callGatewayTool: vi.fn(),
  siteFile: "/nowhere/ALL-AGENTS.md",
}));

vi.mock("../tools/gateway.js", () => ({ callGatewayTool: mocks.callGatewayTool }));
vi.mock("../../instructions/store.js", () => ({
  AGENT_INSTRUCTIONS_FILENAME: "AGENTS.md",
  resolveAllAgentsFilePath: () => mocks.siteFile,
  resolveProjectAgentsFilePath: (id: string) => `/nowhere/projects/${id}/PROJECT-AGENTS.md`,
}));
vi.mock("../../projects/store.js", () => ({ getSessionProjectId: () => "p1" }));
vi.mock("../registry/agent-workspace.js", () => ({ resolveAgentWorkspaceDirSync: () => "/nowhere/agent" }));

import { withSidekickAccessCaps } from "../../infra/sidekick-mode.js";
import type { NodeListNode } from "../../shared/node-list-types.js";
import { resetLocalRepoRulesForTests } from "./find-local.js";
import { repoRulesLine, resetRepoRulesLogForTests } from "./line.js";
import { localRepoRulesNotice, nodeRepoRulesNotice } from "./notice.js";
import { parseProbeOutput, REPO_RULES_PROBE_COMMAND, resetNodeRepoRulesForTests } from "./probe-node.js";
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
  resetNodeRepoRulesForTests();
  resetRepoRulesToldForTests();
  resetRepoRulesLogForTests();
  mocks.callGatewayTool.mockReset();
  root = fs.mkdtempSync(path.join(os.tmpdir(), "repo-rules-"));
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
  it("points the first command in a repository to its rule files, as one line naming paths and not content", () => {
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

  it("points again after the session compacts", () => {
    localRepoRulesNotice({ sessionKey: SESSION, folder: repo });
    forgetRepoRulesTold(SESSION);
    expect(localRepoRulesNotice({ sessionKey: SESSION, folder: repo })).toBeDefined();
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
});

describe("the probe's answer from a paired computer", () => {
  const STDOUT =
    "/home/sam/git/arc\nui/src/\nAGENTS.md\nCLAUDE.md\nruntime/AGENTS.md\nruntime/assets/templates/AGENTS.md\nui/AGENTS.md\n";

  it("keeps the rule files on the way from the folder up to the root, root first", () => {
    expect(parseProbeOutput(STDOUT, false)).toEqual({
      root: "/home/sam/git/arc",
      files: ["/home/sam/git/arc/AGENTS.md", "/home/sam/git/arc/CLAUDE.md", "/home/sam/git/arc/ui/AGENTS.md"],
    });
  });

  it("keeps only the root's files at the root", () => {
    expect(parseProbeOutput("/r\n\nAGENTS.md\nui/AGENTS.md\n", false)?.files).toEqual(["/r/AGENTS.md"]);
  });

  it("reads a Windows answer with the computer's separator", () => {
    expect(parseProbeOutput("C:/Users/Sam/git/arc\r\n\r\nAGENTS.md\r\n", true)?.files).toEqual([
      "C:\\Users\\Sam\\git\\arc\\AGENTS.md",
    ]);
  });

  it("is git alone, the same text in cmd and sh", () => {
    expect(REPO_RULES_PROBE_COMMAND).toBe(
      'git rev-parse --show-toplevel --show-prefix && git ls-files --full-name -- ":(top)*AGENTS.md" ":(top)*CLAUDE.md"',
    );
  });
});

describe("the pointer on a paired computer", () => {
  const FULL_ACCESS: NodeListNode = {
    nodeId: "pc-1",
    platform: "linux",
    connected: true,
    commands: ["shell.run", "shell.close"],
    caps: withSidekickAccessCaps([], "full-access"),
  };

  function answer(stdout: string, exitCode = 0) {
    mocks.callGatewayTool.mockImplementation(async (_method: string, _opts: unknown, body: { command: string }) =>
      body.command === "shell.run"
        ? {
            payload: { exitCode, timedOut: false, stdout, stderr: "", session: {}, shell: {}, computer: {} },
          }
        : { payload: { ok: true } },
    );
  }

  it("asks once per folder in a shell of its own, closes it, and points once", async () => {
    answer("/home/sam/git/arc\n\nAGENTS.md\n");
    const ask = { sessionKey: SESSION, node: FULL_ACCESS, folder: "/home/sam/git/arc", ask: "off" as const };
    expect(await nodeRepoRulesNotice(ask)).toBe(repoRulesLine(["/home/sam/git/arc/AGENTS.md"]));
    expect(await nodeRepoRulesNotice(ask)).toBeUndefined();

    const runs = mocks.callGatewayTool.mock.calls.filter((call) => call[2].command === "shell.run");
    expect(runs).toHaveLength(1);
    const run = runs[0][2].params;
    expect(run.shellSessionKey).toMatch(/^repo-rules:/);
    expect(run.shellSessionKey).not.toBe(SESSION);
    expect(run.shell).toBe("sh");
    expect(run.cwd).toBe("/home/sam/git/arc");
    expect(run.sessionKey).toBeUndefined();
    await vi.waitFor(() =>
      expect(mocks.callGatewayTool.mock.calls.some((call) => call[2].command === "shell.close")).toBe(true),
    );
  });

  it("uses cmd on Windows", async () => {
    answer("C:/git/arc\n\nAGENTS.md\n");
    await nodeRepoRulesNotice({
      sessionKey: SESSION,
      node: { ...FULL_ACCESS, platform: "windows" },
      folder: "C:\\git\\arc",
      ask: "off",
    });
    expect(mocks.callGatewayTool.mock.calls[0][2].params.shell).toBe("cmd");
  });

  it("treats no git or no repository as no rules, silently", async () => {
    answer("", 128);
    expect(
      await nodeRepoRulesNotice({ sessionKey: SESSION, node: FULL_ACCESS, folder: "/tmp", ask: "off" }),
    ).toBeUndefined();
  });

  it("never asks a computer that is not in Full access, or when exec ask is always", async () => {
    const changeThings = { ...FULL_ACCESS, caps: withSidekickAccessCaps([], "control", ["shell"]) };
    await nodeRepoRulesNotice({ sessionKey: SESSION, node: changeThings, folder: "/r", ask: "off" });
    await nodeRepoRulesNotice({ sessionKey: SESSION, node: FULL_ACCESS, folder: "/r", ask: "always" });
    expect(mocks.callGatewayTool).not.toHaveBeenCalled();
  });

  it("does not hold up the result for a slow probe, and points on the next command there", async () => {
    let release: (value: unknown) => void = () => {};
    mocks.callGatewayTool.mockImplementation(async (_m: string, _o: unknown, body: { command: string }) =>
      body.command === "shell.run"
        ? new Promise((resolve) => {
            release = resolve;
          })
        : { payload: { ok: true } },
    );
    const ask = { sessionKey: SESSION, node: FULL_ACCESS, folder: "/slow", ask: "off" as const };
    const started = Date.now();
    expect(await nodeRepoRulesNotice({ ...ask })).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(3_000);
    release({
      payload: { exitCode: 0, timedOut: false, stdout: "/slow\n\nAGENTS.md\n", stderr: "", session: {}, shell: {} },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await nodeRepoRulesNotice(ask)).toBe(repoRulesLine(["/slow/AGENTS.md"]));
  });
});
