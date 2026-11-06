import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const gates = vi.hoisted(() => ({
  resolveWorkspace: vi.fn(),
  assertOwner: vi.fn(),
  isSandboxed: vi.fn(() => true),
  setToolConfig: vi.fn(async () => ({})),
  isKnownGroup: vi.fn(() => true),
}));

vi.mock("../../runtime/src/agents/registry/agent-workspace.js", () => ({
  resolveAgentWorkspaceDir: gates.resolveWorkspace,
}));
// `player-one-agents` was one seam over two runtime modules; the doubles follow
// the code to each. A double left on the seam would be inert.
vi.mock("../../runtime/src/agents/sandbox/ownership.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  assertOwnerOrThrow: gates.assertOwner,
}));
vi.mock("../../runtime/src/agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/policy/local-resource-principal.js")>()),
  isAgentJailed: gates.isSandboxed,
}));
vi.mock("../../runtime/src/agents/tools/registry/agent-tool-config.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  deleteAgentToolConfig: vi.fn(),
  setAgentToolConfig: gates.setToolConfig,
}));
vi.mock("../../runtime/src/agents/tools/policy/agent-groups.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isKnownGroup: gates.isKnownGroup,
}));
vi.mock("../../runtime/src/workspaces/sandbox.js", () => ({
  deleteShare: vi.fn(),
  getShare: vi.fn(),
  insertShare: vi.fn(),
  listSharesForAgent: () => [],
}));
vi.mock("../../runtime/src/workspaces/manager.js", () => ({
  workspaceGet: vi.fn(),
}));

import { createSandboxAgentEditTool } from "../../runtime/src/agents/sandbox/tools/agent-edit.js";

/**
 * CHUNK 13 PIN -- sandbox_agent_edit's refusals.
 *
 * This tool is the SINGLE WRITER for a sandboxed agent's configuration, and it
 * exists to be one place to refuse. A sandboxed agent must not be able to widen
 * its own tools, rewrite its own ROLE.md, or reach outside its KNOWLEDGE folder,
 * and the only thing standing between it and all three is the run of guards at
 * the top of `execute` plus the path sanitiser. The one test that existed
 * covered the happy path and stubbed every guard to pass.
 *
 * The ORDER is pinned too, not just the outcomes. Each guard returns a distinct
 * code, and the order decides which one an attacker learns about: the ownership
 * check must come before anything that touches the target's workspace.
 */

let root: string;
let workspace: string;

function tool() {
  return createSandboxAgentEditTool("main");
}

async function run(params: Record<string, unknown>) {
  const result = await tool().execute("call", params);
  return JSON.parse((result.content[0] as { text: string }).text);
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-edit-gates-"));
  workspace = path.join(root, "jailbot");
  gates.resolveWorkspace.mockReset().mockResolvedValue(workspace);
  gates.assertOwner.mockReset().mockReturnValue(undefined);
  gates.isSandboxed.mockReset().mockReturnValue(true);
  gates.isKnownGroup.mockReset().mockReturnValue(true);
  gates.setToolConfig.mockReset().mockResolvedValue({});
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("the sandbox_agent_edit refusals", () => {
  it("refuses a missing agentId and missing edits, distinctly", async () => {
    expect(await run({ edits: {} })).toMatchObject({ error: "missing_agent_id" });
    expect(await run({ agentId: "jailbot" })).toMatchObject({ error: "missing_edits" });
    expect(await run({ agentId: "jailbot", edits: "not an object" })).toMatchObject({
      error: "missing_edits",
    });
  });

  it("refuses to touch Engram at all", async () => {
    expect(await run({ agentId: "engram", edits: { roleMd: "x" } })).toMatchObject({
      error: "protected_system_agent",
    });
  });

  it("refuses a caller who is not the owner, and does so BEFORE resolving the workspace", async () => {
    // Order matters: resolving the workspace is the first step that acts on the
    // target. A not-owner that got past this would have already had a
    // directory created for it below.
    gates.assertOwner.mockImplementation(() => {
      throw new Error("main does not own jailbot");
    });
    const result = await run({ agentId: "jailbot", edits: { roleMd: "hello" } });
    expect(result).toMatchObject({ error: "not_owner" });
    expect(result.message).toContain("does not own");
    expect(gates.resolveWorkspace).not.toHaveBeenCalled();
    expect(fs.existsSync(workspace)).toBe(false);
  });

  it("refuses a target that is not sandboxed", async () => {
    gates.isSandboxed.mockReturnValue(false);
    expect(await run({ agentId: "main", edits: { roleMd: "x" } })).toMatchObject({
      error: "not_sandboxed",
    });
    expect(gates.resolveWorkspace).not.toHaveBeenCalled();
  });

  // A sandboxed agent's tools are pinned by its jail, so a tool edit here was
  // stored and never used; and agents never change permissions
  // (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md, section 9). It is
  // refused before anything else is written.
  it("refuses any tool change, before writing anything", async () => {
    for (const edits of [
      { group: "nonsense", roleMd: "x" },
      { alsoAllow: ["read_file"], roleMd: "x" },
      { deny: ["read"], roleMd: "x" },
      { clearToolOverride: true, roleMd: "x" },
    ]) {
      const result = await run({ agentId: "jailbot", edits });
      expect(result, JSON.stringify(edits)).toMatchObject({ error: "tools_fixed" });
    }
    expect(gates.setToolConfig).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(workspace, "ROLE.md"))).toBe(false);
  });
});

describe("the KNOWLEDGE path sanitiser", () => {
  async function knowledge(p: string) {
    const result = await run({
      agentId: "jailbot",
      edits: { knowledge: [{ path: p, content: "x" }] },
    });
    return result.knowledge?.[0];
  }

  it("rejects traversal, absolute paths and anything outside KNOWLEDGE/", async () => {
    for (const bad of [
      "../ROLE.md",
      "KNOWLEDGE/../ROLE.md",
      "KNOWLEDGE/../../etc/passwd",
      "/etc/passwd",
      "ROLE.md",
      "knowledge/x.md",
      "KNOWLEDGE/sub/dir.md",
      "KNOWLEDGE/.hidden.md",
      "KNOWLEDGE/-leading.md",
      "KNOWLEDGE/notes.txt",
      "KNOWLEDGE/.md",
      "",
    ]) {
      expect(await knowledge(bad), bad).toMatchObject({ action: "rejected" });
    }
    // Nothing escaped: the only thing under root is the workspace dir itself.
    expect(fs.existsSync(path.join(root, "ROLE.md"))).toBe(false);
  });

  it("accepts a plain markdown file under KNOWLEDGE/ and writes it", async () => {
    // CONTROL: without this the rejections above would pass just as well
    // against a sanitiser that rejected everything.
    const entry = await knowledge("KNOWLEDGE/refund-policy.md");
    expect(entry).toMatchObject({ path: "KNOWLEDGE/refund-policy.md", action: "written" });
    expect(fs.readFileSync(path.join(workspace, "KNOWLEDGE", "refund-policy.md"), "utf8")).toBe("x");
  });

  it("normalises a leading ./ and backslashes rather than rejecting them", async () => {
    expect(await knowledge("./KNOWLEDGE/a.md")).toMatchObject({ action: "written" });
    expect(await knowledge("KNOWLEDGE\\b.md")).toMatchObject({ action: "written" });
  });

  it("deletes when content is null", async () => {
    await knowledge("KNOWLEDGE/gone.md");
    const target = path.join(workspace, "KNOWLEDGE", "gone.md");
    expect(fs.existsSync(target)).toBe(true);
    const result = await run({
      agentId: "jailbot",
      edits: { knowledge: [{ path: "KNOWLEDGE/gone.md", content: null }] },
    });
    expect(result.knowledge[0]).toMatchObject({ action: "deleted" });
    expect(fs.existsSync(target)).toBe(false);
  });
});
