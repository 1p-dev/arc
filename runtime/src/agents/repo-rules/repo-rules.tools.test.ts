// The repository-rules line through the tools an agent actually calls, as the
// run builds them: the first read, a write, a foreground exec, a whole versus a
// ranged read of a rule file, and the compaction paths that reset it.
// Independent review of #127: the helper tests stayed green with the wiring
// removed, so these go through the real call sites.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../infra/resource-exec-budget.js", async (importOriginal) =>
  (await import("../../../test/helpers/exec-admission.js")).admitEveryExec(importOriginal),
);
vi.mock("../session-project-workspace.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveSessionProjectWorkspace: () => null,
  resolveWorkspaceByPath: () => null,
}));
vi.mock("../../search/hydrate/record.runtime.js", () => ({ forgetHydratedRecord: vi.fn(async () => {}) }));

import { createAgentProtectedPathPolicy } from "../../infra/agent-protected-path.js";
import { resetProcessRegistryForTests } from "../bash-process-registry.js";
import { createExecTool } from "../bash-tools.exec.js";
import { recordCompactionEdge } from "../compaction-service.js";
import { handleAutoCompactionEnd } from "../pi-embedded-subscribe.handlers.compaction.js";
import { createPlayerOneCodingTools } from "../pi-tools.js";
import { resetLocalRepoRulesForTests } from "./find-local.js";
import { resetRepoRulesToldForTests } from "./told.js";

const SESSION = "agent:coder:subagent:a2a-tools";
const LINE = "This repo has its own rules for working in it:";
let root: string;
let agentWorkspace: string;
let repo: string;

type Tool = {
  name: string;
  execute: (id: string, args: unknown, signal?: unknown, onUpdate?: unknown) => Promise<unknown>;
};
const textOf = (result: unknown) =>
  ((result as { content?: { text?: string }[] }).content ?? []).map((entry) => entry.text ?? "").join("\n");

function codingTool(name: string): Tool {
  const tools = createPlayerOneCodingTools({ sessionKey: SESSION, workspaceDir: agentWorkspace }) as unknown as Tool[];
  const tool = tools.find((entry) => entry.name === name);
  if (!tool) {
    throw new Error(`no ${name} tool`);
  }
  return tool;
}

const call = async (name: string, args: Record<string, unknown>) => textOf(await codingTool(name).execute("c", args));

beforeEach(() => {
  resetLocalRepoRulesForTests();
  resetRepoRulesToldForTests();
  resetProcessRegistryForTests();
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "repo-rules-tools-")));
  agentWorkspace = path.join(root, "agent");
  repo = path.join(root, "repo");
  fs.mkdirSync(agentWorkspace, { recursive: true });
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.writeFileSync(path.join(repo, "AGENTS.md"), Array.from({ length: 20 }, (_, i) => `rule ${i + 1}`).join("\n"));
  fs.writeFileSync(path.join(repo, "greeting.txt"), "Helo, world\n");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("through the coding tools the run builds", () => {
  it("the first read in a repository brings the line, before any edit, and the edit brings none", async () => {
    const first = await call("read", { path: path.join(repo, "greeting.txt") });
    expect(first.startsWith(`${LINE} ${JSON.stringify(path.join(repo, "AGENTS.md"))}.`)).toBe(true);
    expect(first).toContain("Helo, world");
    expect(await call("read", { path: path.join(repo, "greeting.txt") })).not.toContain(LINE);
    expect(
      await call("edit", { path: path.join(repo, "greeting.txt"), edits: [{ oldText: "Helo", newText: "Hello" }] }),
    ).not.toContain(LINE);
  });

  it("a write is a trigger when it comes first", async () => {
    expect(await call("write", { path: path.join(repo, "new.txt"), content: "x\n" })).toContain(LINE);
  });

  it("a rule file read whole is not pointed to; a ranged read of it still is", async () => {
    expect(await call("read", { path: path.join(repo, "AGENTS.md"), offset: 1, limit: 5 })).toContain(LINE);
    resetRepoRulesToldForTests();
    expect(await call("read", { path: path.join(repo, "AGENTS.md") })).not.toContain(LINE);
    expect(await call("read", { path: path.join(repo, "greeting.txt") })).not.toContain(LINE);
  });

  it("an edit that comes first brings the line", async () => {
    expect(
      await call("edit", { path: path.join(repo, "greeting.txt"), edits: [{ oldText: "Helo", newText: "Hello" }] }),
    ).toContain(LINE);
  });

  it("an un-ranged read of a rule file that came back cut off is not counted as read", async () => {
    fs.writeFileSync(
      path.join(repo, "AGENTS.md"),
      Array.from({ length: 4_000 }, (_, i) => `rule ${i + 1}: ${"x".repeat(40)}`).join("\n"),
    );
    const cut = await call("read", { path: path.join(repo, "AGENTS.md") });
    expect(cut).toContain(LINE);
    expect(cut).toMatch(/offset|continue|truncat/i);
  });

  it("never names a rule file the read tool's own protected-path policy refuses, while the read itself succeeds", async () => {
    const guarded = path.join(root, "guarded");
    fs.mkdirSync(path.join(guarded, ".git"), { recursive: true });
    fs.writeFileSync(path.join(guarded, "AGENTS.md"), "rules\n");
    fs.writeFileSync(path.join(guarded, "CLAUDE.md"), "read AGENTS.md\n");
    fs.writeFileSync(path.join(guarded, "note.txt"), "x\n");
    const tools = createPlayerOneCodingTools({
      sessionKey: SESSION,
      workspaceDir: agentWorkspace,
      // Protected as the agent's runtime state: only AGENTS.md, not the repository.
      agentDir: path.join(guarded, "AGENTS.md"),
    }) as unknown as Tool[];
    const read = tools.find((entry) => entry.name === "read") as Tool;
    const text = textOf(await read.execute("c", { path: path.join(guarded, "note.txt") }));
    expect(text).toContain("x");
    expect(text).toContain(`${LINE} ${JSON.stringify(path.join(guarded, "CLAUDE.md"))}.`);
    expect(text).not.toContain('AGENTS.md"');
  });

  it("a foreground exec in a repository brings the line", async () => {
    const exec = createExecTool({
      security: "full",
      ask: "off",
      allowBackground: false,
      timeoutSec: 10,
      sessionKey: SESSION,
      cwd: agentWorkspace,
      protectedPathPolicy: createAgentProtectedPathPolicy({ capabilityRoots: [agentWorkspace] }),
    });
    expect(textOf(await exec.execute("c", { command: "pwd", workdir: repo }))).toContain(LINE);
    expect(textOf(await exec.execute("c", { command: "pwd", workdir: repo }))).not.toContain(LINE);
  });
});

describe("exec uses the run's own protected-path policy", () => {
  it("names nothing that policy refuses, and gives no line without a policy", async () => {
    const base = {
      security: "full" as const,
      ask: "off" as const,
      allowBackground: false,
      timeoutSec: 10,
      sessionKey: SESSION,
      cwd: agentWorkspace,
    };
    const refusing = createAgentProtectedPathPolicy({
      capabilityRoots: [agentWorkspace],
      additionalProtectedPaths: [{ path: path.join(repo, "AGENTS.md"), kind: "file", label: "test" }],
    });
    const guarded = createExecTool({ ...base, protectedPathPolicy: refusing });
    expect(textOf(await guarded.execute("c", { command: "pwd", workdir: repo }))).not.toContain(LINE);
    const bare = createExecTool(base);
    expect(textOf(await bare.execute("c", { command: "pwd", workdir: repo }))).not.toContain(LINE);
  });
});

describe("a compaction resets what the session was told", () => {
  it("through the compaction service's completed edge", async () => {
    await call("read", { path: path.join(repo, "greeting.txt") });
    recordCompactionEdge({ sessionKey: SESSION, operationId: "ep-1", state: "completed" });
    expect(await call("read", { path: path.join(repo, "greeting.txt") })).toContain(LINE);
  });

  it("through the embedded run's compaction end", async () => {
    await call("read", { path: path.join(repo, "greeting.txt") });
    handleAutoCompactionEnd(
      {
        params: { agentId: "coder", runId: "run-1", sessionKey: SESSION, session: { messages: [] } },
        state: { compactionInFlight: true, activeCompactionOperationId: undefined },
        ensureCompactionPromise: vi.fn(),
        incrementCompactionCount: vi.fn(),
        noteCompactionRetry: vi.fn(),
        resetForCompactionRetry: vi.fn(),
        maybeResolveCompactionWait: vi.fn(),
        getCompactionCount: vi.fn(() => 1),
        hookRunner: { hasHooks: () => false },
        log: { debug: vi.fn(), warn: vi.fn() },
      } as never,
      { type: "agent_end", result: { summary: "compacted" }, willRetry: false } as never,
    );
    expect(await call("read", { path: path.join(repo, "greeting.txt") })).toContain(LINE);
  });
});
