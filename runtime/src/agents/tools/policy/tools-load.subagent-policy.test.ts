import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearConfigCache, type PlayerOneConfig } from "../../../config/config.js";
import { resolveStorePath } from "../../../config/sessions/paths.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../../config/sessions/sessions-db.js";
import { mutateSessionStoreEntry } from "../../../config/sessions/store.js";
import { attachTools } from "../../../search/hydrate/attach.runtime.js";
import { createLiveToolAttach } from "../../pi-embedded-runner/live-tool-attach.js";
import { applyTurnToolsFilter, resolveTurnDispatchExtras } from "../../pi-embedded-runner/run/turn-tools-filter.js";
import { toToolDefinitions } from "../../pi-tool-definition-adapter.js";
import { createPlayerOneCodingTools } from "../../pi-tools.js";
import { getDefaultConfig } from "../../prompt-config/config.js";
import { recordPluginTool } from "../registry/catalog.js";
import { resolveTools } from "./agent-groups.js";
import { __clearAllowlistCache } from "./allowlist.js";
import { classifyNotFound } from "./not-found.js";
import { getLoadedTools } from "./session-loaded-tools.js";
import { createToolsLoadTool } from "./tools-load.js";
import { resolveTurnToolDispatch, resolveTurnToolPlan, type TurnToolUniverseOptions } from "./turn-allow-list.js";
import { gatherToolVisibilityTurnInputs } from "./turn-visibility.js";

/**
 * Regression tests for deferred/subagent tool loading:
 * - A tool denied by subagent policy (e.g. `oc_subagents` for a leaf subagent,
 *   or `oc_session_status` for any subagent) must be refused honestly at
 *   `tools_load` time instead of persisting to `SessionEntry.loadedTools` and
 *   promising "will be available next turn".
 * - A tool permitted by both agent policy and subagent policy (e.g. `oc_subagents`
 *   for an orchestrator subagent of agent `manager`) attaches live and remains
 *   present and dispatchable on the next turn.
 * - `live-tool-attach` must not promise "will be available next turn" when the
 *   run's own post-policy tool universe has no definition for the tool.
 */

vi.mock("../image-tool.js", () => ({
  createImageTool: () => null,
}));
vi.mock("../web-tools.js", () => ({
  createWebSearchTool: () => null,
  createWebFetchTool: () => null,
}));

const FLAGGED_ANTHROPIC: TurnToolUniverseOptions = {
  supportsDeferredToolUniverse: true,
  senderIsOwner: false,
};

const UNFLAGGED_MODEL: TurnToolUniverseOptions = {
  supportsDeferredToolUniverse: false,
  senderIsOwner: false,
};

type Fixture = {
  dir: string;
  config: PlayerOneConfig;
  workspaceDir: string;
  agentDir: string;
};

async function createSubagentFixture(params: {
  agentId: string;
  sessionKey: string;
  maxSpawnDepth: number;
  spawnDepth?: number;
  subagentRole?: "orchestrator" | "leaf";
  role?: string;
  subagentToolsDeny?: string[];
}): Promise<Fixture> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tools-load-subagent-"));
  const stateDir = path.join(dir, "state");
  const workspaceDir = path.join(dir, "workspace");
  const agentDir = path.join(dir, "agent");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });

  const config: PlayerOneConfig = {
    agents: {
      defaults: {
        subagents: {
          maxSpawnDepth: params.maxSpawnDepth,
        },
      },
      list: [
        {
          id: params.agentId,
          tools: resolveTools("worker") as Record<string, unknown>,
        },
      ],
    },
    ...(params.subagentToolsDeny ? { tools: { subagents: { tools: { deny: params.subagentToolsDeny } } } } : {}),
  } as PlayerOneConfig;

  const configPath = path.join(dir, "1p.json");
  fs.writeFileSync(configPath, JSON.stringify(config));
  vi.stubEnv("PLAYER_ONE_CONFIG_PATH", configPath);
  vi.stubEnv("PLAYER_ONE_STATE_DIR", stateDir);
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  clearConfigCache();
  __clearAllowlistCache();

  await mutateSessionStoreEntry({
    storePath: resolveStorePath(undefined, { agentId: params.agentId }),
    sessionKey: params.sessionKey,
    mutate: () => ({
      sessionId: "subagent-fixture-session",
      updatedAt: Date.now(),
      ...(params.spawnDepth !== undefined ? { spawnDepth: params.spawnDepth } : {}),
      ...(params.subagentRole ? { subagentRole: params.subagentRole } : {}),
      ...(params.role ? { role: params.role } : {}),
    }),
  });

  // Ensure the catalogue carries the tools under test.
  recordPluginTool({ name: "oc_subagents", description: "List, kill, or steer spawned sub-agents." });
  recordPluginTool({ name: "oc_session_status", description: "Show session status." });
  recordPluginTool({ name: "oc_sessions_spawn", description: "Spawn a subagent." });
  recordPluginTool({ name: "oc_agents_list", description: "List available agents." });
  recordPluginTool({ name: "journal", description: "Read and write the shared work journal." });

  return { dir, config, workspaceDir, agentDir };
}

describe("tools_load and deferred tool plan under subagent tool policy", () => {
  let fixture: Fixture | undefined;

  afterEach(() => {
    closeSessionsDb();
    setSessionsDbPathForTests(null);
    clearConfigCache();
    __clearAllowlistCache();
    vi.unstubAllEnvs();
    if (fixture) {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
      fixture = undefined;
    }
  });

  it("refuses oc_subagents honestly for a leaf manager subagent instead of persisting and promising next turn", async () => {
    const agentId = "manager";
    const sessionKey = "agent:manager:subagent:a2a-plan-owner-leaf";
    fixture = await createSubagentFixture({
      agentId,
      sessionKey,
      maxSpawnDepth: 2,
      spawnDepth: 2,
      subagentRole: "leaf",
    });

    // Verify construction strips oc_subagents for this leaf subagent.
    const runTools = createPlayerOneCodingTools({
      config: fixture.config,
      agentId,
      sessionKey,
      workspaceDir: fixture.workspaceDir,
      agentDir: fixture.agentDir,
      senderIsOwner: false,
    });
    expect(runTools.map((t) => t.name)).not.toContain("oc_subagents");
    expect(runTools.map((t) => t.name)).not.toContain("oc_session_status");

    // 1. Visibility & deferred tool plan must NOT declare subagent-denied tools.
    const inputs = gatherToolVisibilityTurnInputs(getDefaultConfig("worker"), agentId, sessionKey, false);
    const plan = resolveTurnToolPlan(inputs, FLAGGED_ANTHROPIC);
    expect(plan.deferred).not.toContain("oc_subagents");
    expect(plan.deferred).not.toContain("oc_session_status");
    expect(plan.deferred).not.toContain("oc_sessions_spawn");
    expect(plan.deferred).not.toContain("oc_agents_list");

    // 2. Direct tools_load refuses honestly and does NOT persist to SessionEntry.loadedTools.
    const toolsLoad = createToolsLoadTool(sessionKey, agentId, false, { config: fixture.config } as never);
    const [toolsLoadDef] = toToolDefinitions([toolsLoad as unknown as Parameters<typeof toToolDefinitions>[0][number]]);
    const allowedToolNames = new Set(["tools_load"]);
    const loadableToolNames = new Set(runTools.map((t) => t.name));
    type LiveTool = { name: string; execute?: (...a: never[]) => unknown };
    const attach = createLiveToolAttach<LiveTool>({
      resolveDefs: (names) =>
        toToolDefinitions(runTools.filter((t) => names.includes(t.name))) as unknown as LiveTool[],
      allowedToolNames,
      loadableToolNames,
      toolPlan: plan,
      runId: "run-leaf-1",
      sessionKey,
    });
    const [wrappedLoad] = attach.wrapTools([toolsLoadDef as unknown as LiveTool]);
    attach.setAgent({ state: { tools: [wrappedLoad] } });

    const result = (await (wrappedLoad.execute as (...a: unknown[]) => Promise<Record<string, unknown>>)(
      "call-leaf-load",
      { tools: ["oc_subagents"] },
      undefined,
      undefined,
      {},
    )) as { content: Array<{ type: string; text?: string }>; details?: Record<string, unknown> };

    expect(result.details).toMatchObject({
      status: "error",
      error: "subagent_policy_denied",
    });
    const combinedText = result.content.map((b) => b.text ?? "").join("\n");
    expect(combinedText).toContain("leaf");
    expect(combinedText).not.toContain("will be available next turn");
    expect(getLoadedTools(agentId, sessionKey)).not.toContain("oc_subagents");

    // 3. Hydrated attachTools also refuses and does not persist.
    const hydrated = await attachTools({ agentId, sessionKey, senderIsOwner: false }, ["oc_subagents"]);
    expect(hydrated.attached).toEqual([]);
    expect(hydrated.refused).toHaveLength(1);
    expect(hydrated.refused[0]?.name).toBe("oc_subagents");
    expect(hydrated.refused[0]?.reason).toContain("leaf");
    expect(getLoadedTools(agentId, sessionKey)).not.toContain("oc_subagents");

    // 4. Direct call not-found classifier reports policy_denied (not not_loaded).
    expect(classifyNotFound({ agentId, toolName: "oc_subagents", sessionKey } as never)).toEqual({
      notFoundCase: "policy_denied",
    });
  });

  it("refuses oc_session_status for an orchestrator subagent while allowing oc_subagents across turns", async () => {
    const agentId = "manager";
    const sessionKey = "agent:manager:subagent:a2a-plan-owner-orch";
    fixture = await createSubagentFixture({
      agentId,
      sessionKey,
      maxSpawnDepth: 8,
      spawnDepth: 1,
      subagentRole: "orchestrator",
    });

    const runToolsTurn1 = createPlayerOneCodingTools({
      config: fixture.config,
      agentId,
      sessionKey,
      workspaceDir: fixture.workspaceDir,
      agentDir: fixture.agentDir,
      senderIsOwner: false,
    });
    expect(runToolsTurn1.map((t) => t.name)).toContain("oc_subagents");
    expect(runToolsTurn1.map((t) => t.name)).not.toContain("oc_session_status");

    // Deferred tool plan excludes oc_session_status, includes oc_subagents.
    const inputsTurn1 = gatherToolVisibilityTurnInputs(getDefaultConfig("worker"), agentId, sessionKey, false);
    const planTurn1 = resolveTurnToolPlan(inputsTurn1, FLAGGED_ANTHROPIC);
    expect(planTurn1.deferred).not.toContain("oc_session_status");
    expect(planTurn1.deferred).toContain("oc_subagents");

    // Loading oc_session_status is refused up-front.
    const toolsLoad = createToolsLoadTool(sessionKey, agentId, false, { config: fixture.config } as never);
    const denied = (await toolsLoad.execute("c1", { tools: ["oc_session_status"] })) as Record<string, unknown>;
    expect(denied).toMatchObject({ status: "error", error: "subagent_policy_denied" });
    expect(getLoadedTools(agentId, sessionKey)).not.toContain("oc_session_status");

    // Loading oc_subagents succeeds and persists.
    const okLoad = (await toolsLoad.execute("c2", { tools: ["oc_subagents"] })) as Record<string, unknown>;
    expect(okLoad).toMatchObject({ status: "ok", loaded: ["oc_subagents"] });
    expect(getLoadedTools(agentId, sessionKey)).toContain("oc_subagents");

    // Next turn: oc_subagents is read from SessionEntry.loadedTools and is
    // present/dispatchable on both unflagged and flagged models.
    const inputsTurn2 = gatherToolVisibilityTurnInputs(getDefaultConfig("worker"), agentId, sessionKey, false);
    expect(inputsTurn2.loadedTools).toContain("oc_subagents");

    // Unflagged model: oc_subagents joins the kernel and survives applyTurnToolsFilter.
    const unflaggedTurn2 = resolveTurnToolDispatch(inputsTurn2, UNFLAGGED_MODEL);
    const { tools: effectiveUnflagged } = applyTurnToolsFilter(runToolsTurn1, { allow: unflaggedTurn2.kernel });
    expect(effectiveUnflagged.map((t) => t.name)).toContain("oc_subagents");

    // Flagged model: oc_subagents stays in deferred plan AND is in dispatchable extras.
    const flaggedTurn2 = resolveTurnToolDispatch(inputsTurn2, FLAGGED_ANTHROPIC);
    const dispatchExtras = resolveTurnDispatchExtras({
      dispatchable: flaggedTurn2.dispatchable,
      emptyToolDecision: undefined,
      runToolNames: runToolsTurn1.map((t) => t.name),
      deny: undefined,
    });
    expect(dispatchExtras).toContain("oc_subagents");
  });

  it("loads permitted tools in a mixed batch while refusing subagent-denied ones with a note", async () => {
    const agentId = "manager";
    const sessionKey = "agent:manager:subagent:a2a-mixed-leaf";
    fixture = await createSubagentFixture({
      agentId,
      sessionKey,
      maxSpawnDepth: 2,
      spawnDepth: 2,
      subagentRole: "leaf",
    });

    const toolsLoad = createToolsLoadTool(sessionKey, agentId, false, { config: fixture.config } as never);
    const res = (await toolsLoad.execute("c-mixed", { tools: ["journal", "oc_subagents"] })) as Record<string, unknown>;
    expect(res).toMatchObject({
      status: "ok",
      loaded: ["journal"],
      subagentDenied: ["oc_subagents"],
    });
    expect(String(res.message)).toContain("oc_subagents");
    expect(String(res.message)).toContain("leaf");
    expect(getLoadedTools(agentId, sessionKey)).toEqual(["journal"]);
  });

  it("loads oc_subagents for a manager at the maximum depth and names only the spawning tools as denied", async () => {
    const agentId = "manager";
    const sessionKey = "agent:manager:subagent:a2a-deep-lead";
    fixture = await createSubagentFixture({ agentId, sessionKey, maxSpawnDepth: 2, spawnDepth: 2, role: "manager" });

    const toolsLoad = createToolsLoadTool(sessionKey, agentId, false, { config: fixture.config } as never);
    const loaded = (await toolsLoad.execute("c-lead", { tools: ["oc_subagents"] })) as Record<string, unknown>;
    expect(loaded).toMatchObject({ status: "ok", loaded: ["oc_subagents"] });

    const denied = (await toolsLoad.execute("c-spawn", { tools: ["oc_sessions_spawn"] })) as Record<string, unknown>;
    expect(denied).toMatchObject({ status: "error", error: "subagent_policy_denied" });
    expect(JSON.stringify(denied)).toContain("denies the spawning tools (oc_sessions_spawn, oc_agents_list)");
  });

  it("does not promise 'will be available next turn' in live-tool-attach when the run has no definition for the tool", async () => {
    const attach = createLiveToolAttach<{ name: string; execute?: (...a: never[]) => unknown }>({
      resolveDefs: () => [],
      allowedToolNames: new Set(["tools_load"]),
      loadableToolNames: new Set(),
      runId: "run-no-def",
      sessionKey: "agent:manager:subagent:a2a-no-def",
    });
    const loadResult = {
      status: "ok",
      addedToolNames: ["apply_patch"],
      content: [{ type: "text", text: "{}" }],
    };
    const [wrapped] = attach.wrapTools([{ name: "tools_load", execute: (async () => loadResult) as never }]);
    attach.setAgent({ state: { tools: [] } });

    const result = (await (wrapped.execute as () => Promise<unknown>)()) as {
      content: Array<{ type: string; text?: string }>;
    };
    const note = result.content.find((b) => b.text?.includes("could not attach"));
    expect(note).toBeDefined();
    expect(note?.text).toContain("apply_patch");
    expect(note?.text).not.toContain("will be available next turn");
    expect(note?.text).toContain("will not become available on the next turn");
  });
});
