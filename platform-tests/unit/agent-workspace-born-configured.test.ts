import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bootstrapAgentWorkspace } from "../../runtime/src/agents/registry/agent-workspace-bootstrap.js";
import { ensureAgentWorkspace } from "../../runtime/src/agents/workspace.js";

// Created agents are BORN CONFIGURED: no self-onboarding gate. The forge/main
// conducts onboarding up-front and confirms the agent works (create-agent /
// sandboxed-agent skills). bootstrapAgentWorkspace is the single choke point
// every creation path funnels through (direct agent_create AND
// createAgentFromSpec -> agent_create), so it must seed
// `.1p/workspace-state.json` with `setupCompletedAt` -- otherwise
// Player One's per-turn ensureAgentWorkspace state machine sees an un-onboarded
// workspace and seeds a BOOTSTRAP.md self-gate into it (which is
// ALWAYS_LOADED, resurrecting the gate this replaces).

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "born-configured-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function readState(workspace: string): Record<string, unknown> | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(workspace, ".1p", "workspace-state.json"), "utf-8"));
  } catch {
    return null;
  }
}

describe("bootstrapAgentWorkspace born-configured marker", () => {
  it("seeds workspace-state.json with setupCompletedAt for a worker", async () => {
    const workspace = path.join(dir, "ws");
    const result = await bootstrapAgentWorkspace({
      workspace,
      agentDir: path.join(dir, "agent"),
      name: "Test Worker",
      domain: "support",
    });
    const state = readState(workspace);
    expect(typeof state?.setupCompletedAt).toBe("string");
    expect(String(state?.setupCompletedAt)).not.toBe("");
    expect(state?.version).toBe(1);
    expect(result.filesWritten).toContain(".1p/workspace-state.json");
    // No self-onboarding gate files.
    expect(fs.existsSync(path.join(workspace, "ONBOARDING.md"))).toBe(false);
    expect(fs.existsSync(path.join(workspace, "BOOTSTRAP.md"))).toBe(false);
    // A subsequent turn through ensureAgentWorkspace keeps BOOTSTRAP.md absent.
    await ensureAgentWorkspace({ dir: workspace, ensureBootstrapFiles: true, agentId: "test-worker" });
    expect(fs.existsSync(path.join(workspace, "BOOTSTRAP.md"))).toBe(false);
    // No USER.md: what the agent knows about the operator is on their contact
    // card. The files it IS seeded with are the control.
    expect(fs.existsSync(path.join(workspace, "USER.md"))).toBe(false);
    expect(result.filesWritten).not.toContain("USER.md");
    expect(result.filesWritten).toEqual(expect.arrayContaining(["AGENTS.md", "ROLE.md"]));
  });

  it("seeds the marker for a coordinator too", async () => {
    const workspace = path.join(dir, "ws-coord");
    await bootstrapAgentWorkspace({
      workspace,
      agentDir: path.join(dir, "agent-coord"),
      name: "Coord",
      domain: "general",
      role: "coordinator",
    });
    expect(typeof readState(workspace)?.setupCompletedAt).toBe("string");
  });

  it("leaves an existing workspace-state.json untouched (seed-once)", async () => {
    const workspace = path.join(dir, "ws-existing");
    const stateDir = path.join(workspace, ".1p");
    fs.mkdirSync(stateDir, { recursive: true });
    const prior = { version: 1, bootstrapSeededAt: "2026-01-01T00:00:00.000Z" };
    fs.writeFileSync(path.join(stateDir, "workspace-state.json"), `${JSON.stringify(prior, null, 2)}\n`);
    const result = await bootstrapAgentWorkspace({
      workspace,
      agentDir: path.join(dir, "agent-existing"),
      name: "Existing",
      domain: "support",
    });
    expect(readState(workspace)).toEqual(prior);
    expect(result.filesWritten).not.toContain(".1p/workspace-state.json");
  });

  it("clears a prior platform-seeded BOOTSTRAP.md on the new agent's first turn", async () => {
    const workspace = path.join(dir, "ws-reused");
    const stateDir = path.join(workspace, ".1p");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(workspace, "BOOTSTRAP.md"), "# BOOTSTRAP.md\n\nStale seeded copy.\n", "utf-8");
    fs.writeFileSync(
      path.join(stateDir, "workspace-state.json"),
      `${JSON.stringify({ version: 1, bootstrapSeededAt: "2026-12-20T00:00:00.000Z" }, null, 2)}\n`,
    );

    await bootstrapAgentWorkspace({
      workspace,
      agentDir: path.join(dir, "agent-reused"),
      name: "Reused",
      domain: "support",
    });
    await ensureAgentWorkspace({ dir: workspace, ensureBootstrapFiles: true, agentId: "reused" });

    expect(fs.existsSync(path.join(workspace, "BOOTSTRAP.md"))).toBe(false);
    expect(typeof readState(workspace)?.setupCompletedAt).toBe("string");
  });

  it("does not create workspace files or the marker for passthrough", async () => {
    const workspace = path.join(dir, "ws-pass");
    await bootstrapAgentWorkspace({
      workspace,
      agentDir: path.join(dir, "agent-pass"),
      name: "Pass",
      domain: "general",
      role: "passthrough",
    });
    expect(readState(workspace)).toBeNull();
  });

  it("creates only reserved runtime state and prompt config for Engram", async () => {
    const workspace = path.join(dir, "ws-engram");
    await bootstrapAgentWorkspace({
      workspace,
      agentDir: path.join(dir, "agent-engram"),
      name: "Engram",
      domain: "memory",
      role: "engram",
    });
    expect(typeof readState(workspace)?.setupCompletedAt).toBe("string");
    expect(fs.existsSync(path.join(workspace, "prompt-config.json"))).toBe(true);
    for (const filename of ["AGENTS.md", "ROLE.md", "USER.md", "SENTRY.md"]) {
      expect(fs.existsSync(path.join(workspace, filename))).toBe(false);
    }
  });
});
