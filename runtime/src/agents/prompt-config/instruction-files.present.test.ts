import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
/**
 * `readPresentInstructionScopes`: the standing instructions with their text,
 * for a surface that is not the prompt (a fast-voice call's Realtime session).
 * Same files and the same order as the prompt's section; only the scopes that
 * hold something, and none of the prompt's file paths or write guidance.
 */

const { dirs } = vi.hoisted(() => ({ dirs: { site: "", project: "" } }));

vi.mock("../../instructions/store.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveAllAgentsFilePath: () => path.join(dirs.site, "ALL-AGENTS.md"),
  resolveProjectAgentsFilePath: () => path.join(dirs.project, "PROJECT-AGENTS.md"),
}));
vi.mock("../../projects/store.js", () => ({
  getSessionProjectId: (sessionKey: string) => {
    if (!sessionKey.includes("in-project")) {
      throw new Error("no project");
    }
    return "project-1";
  },
  getProject: () => ({ name: "Launch" }),
}));

const { readPresentInstructionScopes } = await import("./instruction-files.js");

let workspace: string;

beforeEach(() => {
  dirs.site = mkdtempSync(path.join(tmpdir(), "player-one-site-"));
  dirs.project = mkdtempSync(path.join(tmpdir(), "player-one-project-"));
  workspace = mkdtempSync(path.join(tmpdir(), "player-one-workspace-"));
});

afterEach(() => {
  for (const dir of [dirs.site, dirs.project, workspace]) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("readPresentInstructionScopes", () => {
  it("returns site, project and agent text in order, and only the scopes that hold something", async () => {
    writeFileSync(path.join(dirs.site, "ALL-AGENTS.md"), "Use British English.");
    writeFileSync(path.join(dirs.project, "PROJECT-AGENTS.md"), "# PROJECT-AGENTS\n\nLaunch is on Friday.");
    // Only its own title: no instruction in it.
    writeFileSync(path.join(workspace, "AGENTS.md"), "# AGENTS\n");

    const scopes = await readPresentInstructionScopes({
      sessionKey: "agent:ada:voice:in-project",
      workspaceDir: workspace,
      includeAgentScope: true,
    });

    expect(scopes.map((scope) => scope.fileName)).toEqual(["ALL-AGENTS.md", "PROJECT-AGENTS.md"]);
    expect(scopes[0].content).toBe("Use British English.");
    expect(scopes[1].content).toContain("Launch is on Friday.");
    expect(JSON.stringify(scopes)).not.toContain(workspace);
  });

  it("leaves the project out when the chat has none, and the agent out when told to", async () => {
    writeFileSync(path.join(dirs.project, "PROJECT-AGENTS.md"), "Project rule.");
    writeFileSync(path.join(workspace, "AGENTS.md"), "Agent rule.");

    const withAgent = await readPresentInstructionScopes({
      sessionKey: "agent:ada:voice:elsewhere",
      workspaceDir: workspace,
      includeAgentScope: true,
    });
    expect(withAgent.map((scope) => scope.content)).toEqual(["Agent rule."]);

    const withoutAgent = await readPresentInstructionScopes({
      sessionKey: "agent:ada:voice:elsewhere",
      workspaceDir: workspace,
      includeAgentScope: false,
    });
    expect(withoutAgent).toEqual([]);
  });
});
