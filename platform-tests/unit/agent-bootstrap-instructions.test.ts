import { describe, expect, it, vi } from "vitest";

/**
 * The `agent:bootstrap` hook and the prompt builder must agree on who owns
 * rendering `AGENTS.md`.
 *
 * The builder renders the site → project → agent hierarchy for most agents and
 * therefore strips `AGENTS.md` from the native bootstrap list. Sandbox and
 * engram agents skip the hierarchy, so the hook must KEEP their `AGENTS.md` --
 * it is the only instruction file they ever see. If the two sides drift, an
 * ordinary agent gets its instructions twice, or an excluded agent loses them
 * entirely and silently.
 */

const state = vi.hoisted(() => ({ sandboxed: false, agentsFileEnabled: true }));

vi.mock("../../runtime/src/agents/prompt-config/config.js", async (importOriginal) => ({
  // Spread the real module: the `player-one/plugin-sdk/player-one-prompt-config` seam
  // re-exports thirty-odd names from here, so a bare-object factory blanks
  // the seam for every other importer and the module fails to evaluate.
  ...(await importOriginal<typeof import("../../runtime/src/agents/prompt-config/config.js")>()),
  STANDARD_BOOTSTRAP_FILES: ["AGENTS.md", "ROLE.md", "USER.md"],
  FORCE_DISABLED_FILES: ["SOUL.md"],
  getPromptConfigCached: async () => ({ plugin: {} }),
  getEnabledCustomFiles: () => [],
  isBootstrapFileEnabled: (_config: unknown, name: string) =>
    name === "AGENTS.md" ? state.agentsFileEnabled : true,
}));
vi.mock("../../runtime/src/agents/prompt-config/roles.js", () => ({ resolveRoleHint: () => "general" }));
vi.mock("../../runtime/src/agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/policy/local-resource-principal.js")>()),
  isAgentJailed: () => state.sandboxed,
}));

import { installAgentBootstrapHook } from "../../runtime/src/agents/prompt/bootstrap-hook.js";
import {
  INSTRUCTION_RENDER_MAX_CHARS,
  rendersInstructionHierarchy,
} from "../../runtime/src/agents/prompt-config/instruction-files.js";
import { INSTRUCTION_FILE_MAX_BYTES } from "player-one/plugin-sdk/projects";

type BootstrapFile = { name: string; path: string; content?: string; missing?: boolean };

async function runHook(agentId: string, files: BootstrapFile[]): Promise<string[]> {
  let handler: ((event: unknown) => Promise<void>) | undefined;
  installAgentBootstrapHook({
    registerHook: vi.fn((name: string, candidate: (event: unknown) => Promise<void>) => {
      if (name === "agent:bootstrap") handler = candidate;
    }),
  } as never);
  if (!handler) throw new Error("agent:bootstrap hook was not installed");

  const context = { workspaceDir: `/workspaces/${agentId}`, agentId, bootstrapFiles: files };
  await handler({ context });
  return (context.bootstrapFiles as BootstrapFile[]).map((file) => file.name);
}

function workspaceFiles(agentId: string): BootstrapFile[] {
  return [
    { name: "AGENTS.md", path: `/workspaces/${agentId}/AGENTS.md`, content: "agent rules" },
    { name: "ROLE.md", path: `/workspaces/${agentId}/ROLE.md`, content: "role" },
  ];
}

describe("AGENTS.md ownership between the bootstrap hook and the prompt builder", () => {
  it("strips AGENTS.md for an ordinary agent, because the builder renders it", async () => {
    state.sandboxed = false;
    state.agentsFileEnabled = true;

    const names = await runHook("main", workspaceFiles("main"));

    expect(names).not.toContain("AGENTS.md");
    expect(names).toContain("ROLE.md");
  });

  it("keeps AGENTS.md for a sandboxed agent, which skips the hierarchy", async () => {
    state.sandboxed = true;
    state.agentsFileEnabled = true;

    const names = await runHook("jailbot", workspaceFiles("jailbot"));

    expect(names).toContain("AGENTS.md");
  });

  it("keeps AGENTS.md for the engram agent, which owns its own prompt boundary", async () => {
    state.sandboxed = false;
    state.agentsFileEnabled = true;

    const names = await runHook("engram", workspaceFiles("engram"));

    expect(names).toContain("AGENTS.md");
  });

  it("still honours the per-agent toggle for an excluded agent", async () => {
    state.sandboxed = true;
    state.agentsFileEnabled = false;

    const names = await runHook("jailbot", workspaceFiles("jailbot"));

    expect(names).not.toContain("AGENTS.md");
  });

  it("keeps dropping missing and force-disabled files regardless of scope", async () => {
    state.sandboxed = false;
    state.agentsFileEnabled = true;

    const names = await runHook("main", [
      ...workspaceFiles("main"),
      { name: "USER.md", path: "/workspaces/main/USER.md", missing: true },
      { name: "SOUL.md", path: "/workspaces/main/SOUL.md", content: "persona" },
    ]);

    expect(names).not.toContain("USER.md");
    expect(names).not.toContain("SOUL.md");
  });
});

describe("the shared exclusion predicate", () => {
  it("includes ordinary agents and excludes sandbox and engram", () => {
    expect(rendersInstructionHierarchy({ agentId: "main", sandboxed: false })).toBe(true);
    expect(rendersInstructionHierarchy({ agentId: "coordinator", sandboxed: false })).toBe(true);
    expect(rendersInstructionHierarchy({ agentId: "jailbot", sandboxed: true })).toBe(false);
    expect(rendersInstructionHierarchy({ agentId: "engram", sandboxed: false })).toBe(false);
    // A sandboxed engram agent is still excluded, by both rules at once.
    expect(rendersInstructionHierarchy({ agentId: "engram", sandboxed: true })).toBe(false);
  });
});

describe("instruction size ceilings", () => {
  it("keeps the prompt render ceiling in step with the write ceiling", () => {
    // The runtime refuses a write above INSTRUCTION_FILE_MAX_BYTES, and the
    // prompt truncates above INSTRUCTION_RENDER_MAX_CHARS. If the render
    // ceiling drifts below the write ceiling, a file the service happily
    // accepted would silently arrive truncated; if it drifts above, a file
    // written straight to disk could exceed the budget the cap exists to
    // protect. They are separate constants in separate packages, so pin them.
    expect(INSTRUCTION_RENDER_MAX_CHARS).toBe(INSTRUCTION_FILE_MAX_BYTES);
  });
});
