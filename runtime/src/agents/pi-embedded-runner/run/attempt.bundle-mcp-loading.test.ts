/**
 * The REAL attempt with a connected MCP server: its tools are loadable like
 * any other tool instead of riding every turn.
 *
 * An unloaded MCP tool is not in the turn's tools; one the session loaded is.
 * An unloaded one is in the run's tool universe as a loadable name, the
 * universe the live attach resolves a mid-turn load from, so a load makes it
 * callable in the running turn. A `resident: true` server's tools and
 * `server_prompt` ride every turn as before. The tools phase hands over
 * visibility inputs the way the prompt builder's does, and the run is stopped
 * at `beforeSessionAccess`, after the tools are assembled and before anything
 * is opened.
 *
 * The hook runner is imported INSIDE the cases: a static import would evaluate
 * its module graph before the harness registers its mocks.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolVisibilityTurnInputs } from "../../tools/policy/turn-allow-list.js";
import {
  cleanupTempPaths,
  getHoisted,
  loadRunEmbeddedAttempt,
  resetEmbeddedAttemptHarness,
  testModel,
} from "./attempt.spawn-workspace.test-support.js";

const hoisted = getHoisted();
const STOP = "stopped after the tools were assembled";

// The run's universe and what in it is loadable, as the attempt hands them to
// the loadable-set builder: the same universe the live attach resolves from.
const universe = vi.hoisted(() => ({ allToolNames: [] as string[], loadable: new Set<string>() }));
vi.mock("./attempt.progressive-tools.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./attempt.progressive-tools.js")>();
  return {
    ...actual,
    buildLoadableToolNameSet: (params: Parameters<typeof actual.buildLoadableToolNameSet>[0]) => {
      universe.allToolNames = [...params.allToolNames];
      universe.loadable = actual.buildLoadableToolNameSet(params);
      return universe.loadable;
    },
  };
});

const MCP_TOOLS = ["publish", "draft_create", "always_on", "server_prompt"].map((name) => ({
  name,
  description: `${name} from the server`,
  parameters: { type: "object", properties: {} },
  execute: async () => ({ content: [] }),
}));

function inputs(overrides: Partial<ToolVisibilityTurnInputs> = {}): ToolVisibilityTurnInputs {
  return {
    agentId: "main",
    isSandbox: false,
    effective: { forceLoaded: ["sessions_spawn"], hinted: [] },
    // A managed agent: its allowlist names registry tools and never an MCP tool.
    allowlist: ["sessions_spawn", "tools_load"],
    toolPolicy: { profile: "full" },
    loadedTools: [],
    registryToolNames: ["sessions_spawn", "tools_load"],
    modeForcedTools: [],
    ...overrides,
  };
}

describe("runEmbeddedAttempt and a connected MCP server's tools", () => {
  const tempPaths: string[] = [];

  beforeEach(() => {
    resetEmbeddedAttemptHarness();
    universe.allToolNames = [];
    universe.loadable = new Set();
    hoisted.resolveSandboxContextMock.mockResolvedValue(null);
    hoisted.createBundleMcpToolRuntimeMock.mockResolvedValue({
      tools: MCP_TOOLS,
      residentToolNames: new Set(["always_on", "server_prompt"]),
      dispose: async () => {},
    } as never);
  });

  afterEach(async () => {
    await cleanupTempPaths(tempPaths);
  });

  async function toolsBuiltFor(visibility: ToolVisibilityTurnInputs): Promise<string[]> {
    const [{ createHookRunner }, { createMockPluginRegistry }] = await Promise.all([
      import("../../../plugins/hooks.js"),
      import("../../../plugins/hooks.test-helpers.js"),
    ]);
    hoisted.getGlobalHookRunnerMock.mockReturnValue(
      createHookRunner(
        createMockPluginRegistry([
          { hookName: "before_prompt_build", handler: () => ({ toolVisibilityInputs: visibility }) },
        ]),
        { catchErrors: true },
      ),
    );
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-mcp-loading-workspace-"));
    const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-mcp-loading-agent-"));
    tempPaths.push(workspaceDir, agentDir);
    const runEmbeddedAttempt = await loadRunEmbeddedAttempt();
    await expect(
      runEmbeddedAttempt({
        sessionId: "mcp-loading",
        sessionKey: "agent:main:main",
        sessionFile: path.join(workspaceDir, "mcp-loading.jsonl"),
        workspaceDir,
        agentDir,
        config: {},
        prompt: "hello",
        timeoutMs: 10_000,
        runId: "run-mcp-loading",
        provider: "openai",
        modelId: "gpt-test",
        model: testModel,
        authStorage: {} as never,
        modelRegistry: {} as never,
        thinkLevel: "off",
        senderIsOwner: true,
        disableMessageTool: true,
        beforeSessionAccess: async () => {
          throw new Error(STOP);
        },
      }),
    ).rejects.toThrow(STOP);
    expect(hoisted.collectAllowedToolNamesMock).toHaveBeenCalledTimes(1);
    return hoisted.collectAllowedToolNamesMock.mock.calls[0]?.[0] ?? [];
  }

  it("leaves an unloaded MCP tool out of the turn, and keeps a resident server's tools and server_prompt in it", async () => {
    expect(await toolsBuiltFor(inputs())).toEqual(["sessions_spawn", "always_on", "server_prompt"]);
  });

  it("puts a tool the session loaded in the turn, and leaves the rest of the server's out", async () => {
    expect(await toolsBuiltFor(inputs({ loadedTools: ["publish"] }))).toEqual([
      "sessions_spawn",
      "publish",
      "always_on",
      "server_prompt",
    ]);
  });

  it("holds an unloaded MCP tool in the run's universe as loadable, where a mid-turn load attaches it from", async () => {
    await toolsBuiltFor(inputs());
    expect(universe.allToolNames).toEqual(["sessions_spawn", "publish", "draft_create"]);
    expect([...universe.loadable]).toEqual(["publish", "draft_create"]);
  });

  it("keeps a tool the agent's policy denies out of the run altogether, loaded or not", async () => {
    const tools = await toolsBuiltFor(
      inputs({ toolPolicy: { profile: "full", deny: ["draft_create"] }, loadedTools: ["draft_create"] }),
    );
    expect(tools).not.toContain("draft_create");
    expect(universe.allToolNames).not.toContain("draft_create");
  });
});
