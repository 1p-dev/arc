import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicSubscriptionPlugin from "../../../extensions/anthropic-subscription/index.js";
import anthropicPlugin from "../../../extensions/anthropic/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import { type HarnessEndpointDeps, routeHarnessSession } from "../../acp/control-plane/harness-endpoint.js";
import type { AcpRuntime } from "../../acp/runtime/types.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import {
  readEffectiveHarnessListedAccounts,
  resolveEffectiveHarnessPool,
} from "../../gateway/harness-pool/effective-pool.js";
import { openHarnessPool } from "../../gateway/harness-pool/pool.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createProject } from "../../projects/store.js";
import { createSessionTarget } from "../../sessions/session-target.js";
import type { SpawnAcpResult } from "../acp-spawn.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import type { HarnessChatModels } from "../harness-chat-model/chat-models.js";
import { writeAccountPool, writeAgentPool } from "../routing/pools-store.js";
import { flushRouterCaches } from "../routing/router.js";
import {
  closeRoutingStore,
  openRoutingStoreHandle,
  setRoutingDbPathForTests,
  writeHarnessPoolValue,
  writeRoutingTable,
} from "../routing/store.js";
import { type StartHarnessDeps, startHarnessTeammate } from "../team-chat/start-harness.js";
import { type OpenHarnessChatDeps, openHarnessAgentChat } from "./open-chat.js";
import { defaultAgentHarnessRow, setAgentHarness } from "./store.js";

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin, anthropicSubscriptionPlugin]);

let scratch = "";
let savedHome: string | undefined;
let savedStateDir: string | undefined;

const PLAN_ANTHROPIC: AuthProfileStore["profiles"][string] = {
  type: "oauth",
  provider: "anthropic",
  access: "tok-a",
  refresh: "ref-a",
  expires: Date.now() + 3_600_000,
};

const PLAN_CODEX: AuthProfileStore["profiles"][string] = {
  type: "oauth",
  provider: "openai-codex",
  access: "tok-c",
  refresh: "ref-c",
  expires: Date.now() + 3_600_000,
};

function makeStore(profiles: AuthProfileStore["profiles"]): AuthProfileStore {
  return { version: 1, profiles };
}

/** A Codex agent on a pool of its own, and what a teammate start of it needs; `spawn` records the call. */
async function codexAgentStart(own: string) {
  await setAgentHarness({ ...defaultAgentHarnessRow("coder-a", "codex"), model: own });
  writeAccountPool({
    id: "own-pool",
    name: "Own Pool",
    isDefault: false,
    accountOrder: ["openai-codex:plan"],
    strategy: { kind: "inherit" },
  });
  writeAgentPool("coder-a", "own-pool");
  const spawn = vi.fn<StartHarnessDeps["spawn"]>(
    async (): Promise<SpawnAcpResult> => ({
      status: "accepted",
      childSessionKey: "agent:coder-a:acp:33333333-3333-4333-8333-333333333333",
      runId: "run-1",
    }),
  );
  const deps: StartHarnessDeps = {
    spawn,
    drives: () => true,
    mayStartHarness: async () => true,
    startOutsideRouting: async (_i, _o, start) => ({ result: await start() }),
    arcTeams: { read: () => undefined, write: async () => true },
    startProject: {
      resolveProject: () => "default",
      projectName: () => null,
      memberAgents: () => new Set(["main", "coder-a"]),
      sessionProject: () => "default",
    },
    models: async (): Promise<HarnessChatModels> => ({
      agentId: "coder-a",
      harness: "codex",
      models: [own],
      source: "arc",
      agentDefault: own,
    }),
    agentUse: { readFacts: async () => ({ kind: "untouched" }) },
    store: makeStore({ "openai-codex:plan": PLAN_CODEX }),
  };
  return { spawn, deps };
}

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "run-on-doors-"));
  savedHome = process.env.PLAYER_ONE_HOME;
  savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_HOME = path.join(scratch, "home");
  process.env.PLAYER_ONE_STATE_DIR = path.join(scratch, "state");
  fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });
  setPlayerOneDbPathForTests(path.join(scratch, "state", "1p.db"));
  setRoutingDbPathForTests(path.join(scratch, "state", "routing.db"));
  flushRouterCaches();
});

afterEach(() => {
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  flushRouterCaches();
  if (savedHome === undefined) {
    delete process.env.PLAYER_ONE_HOME;
  } else {
    process.env.PLAYER_ONE_HOME = savedHome;
  }
  if (savedStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
  }
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("Commit 3: start doors and live pool allowedHarnesses enforcement", () => {
  it("openHarnessAgentChat honors a saved [harness=codex] entry for a Claude agent and enforces allowedHarnesses on start and resume", async () => {
    await setAgentHarness({ ...defaultAgentHarnessRow("coder-a", "claude"), reach: "folder" });
    writeAccountPool({
      id: "team-pool",
      name: "Team Pool",
      isDefault: false,
      accountOrder: ["anthropic:plan", "openai-codex:plan"],
      strategy: { kind: "inherit" },
      allowedHarnesses: ["claude", "codex"],
    });
    writeAgentPool("coder-a", "team-pool");
    writeRoutingTable({
      rules: [
        {
          id: "run-on-codex",
          when: [{ provider: "scope", value: "harness:claude" }],
          use: { models: ["openai-codex/gpt-5.4[high,harness=codex]"] },
        },
      ],
    });
    const store = makeStore({ "anthropic:plan": PLAN_ANTHROPIC, "openai-codex:plan": PLAN_CODEX });
    const initialize = vi.fn<OpenHarnessChatDeps["initialize"]>(async () => {});
    const sessionKey = "agent:coder-a:acp:11111111-1111-4111-8111-111111111111";

    const opened = await openHarnessAgentChat(
      { cfg: {}, sessionKey, readEntry: () => undefined, byPerson: true },
      { initialize, stampOperatorOrigin: async () => {}, appendNotice: async () => ({ ok: true }), store },
    );
    expect(opened).toMatchObject({
      kind: "opened",
      warning: expect.stringContaining("Arc's delete and protected-path checks don't apply here."),
    });
    expect(initialize).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey,
        agent: "codex",
        model: "openai-codex/gpt-5.4",
        modelInitiatedBy: "rule",
        modelRule: { ruleId: "run-on-codex", when: [{ provider: "scope", value: "harness:claude" }] },
        pinModel: true,
        effort: "high",
      }),
    );

    // Tighten pool allowedHarnesses to exclude codex: resuming the already-bound codex chat must be refused.
    writeAccountPool({
      id: "team-pool",
      name: "Team Pool",
      isDefault: false,
      accountOrder: ["anthropic:plan", "openai-codex:plan"],
      strategy: { kind: "inherit" },
      allowedHarnesses: ["claude"],
    });
    const built = createSessionTarget({
      sessionKey,
      kind: "harness",
      harness: "codex",
      place: { kind: "gateway" },
      recordedAt: 1,
    });
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    const existing: SessionEntry = {
      sessionId: "s-codex",
      updatedAt: 1,
      acp: {
        backend: "arc",
        agent: "codex",
        runtimeSessionName: sessionKey,
        mode: "persistent",
        state: "idle",
        lastActivityAt: 1,
      },
      sessionTarget: built.target,
    };
    const resumed = await openHarnessAgentChat(
      { cfg: {}, sessionKey, readEntry: () => existing, byPerson: true },
      { initialize, stampOperatorOrigin: async () => {}, store },
    );
    expect(resumed.kind).toBe("refused");
    if (resumed.kind === "refused") {
      expect(resumed.message).toMatch(/does not allow Codex/i);
    }
  });

  it("startHarnessTeammate honors a project [harness=codex] rule and refuses when pool allowedHarnesses excludes codex", async () => {
    await setAgentHarness({ ...defaultAgentHarnessRow("coder-a", "claude"), reach: "folder" });
    const proj = createProject({ name: "Proj C3" });
    writeAccountPool({
      id: "proj-pool",
      name: "Proj Pool",
      isDefault: false,
      accountOrder: ["anthropic:plan", "openai-codex:plan"],
      strategy: { kind: "inherit" },
      allowedHarnesses: ["claude", "codex"],
    });
    writeAgentPool("coder-a", "proj-pool");
    writeRoutingTable({
      rules: [
        {
          id: "proj-codex",
          when: [{ provider: "project", value: proj.id }],
          use: { models: ["openai-codex/gpt-5.4[harness=codex]"] },
        },
      ],
    });
    const store = makeStore({ "anthropic:plan": PLAN_ANTHROPIC, "openai-codex:plan": PLAN_CODEX });
    const modelsSpy = vi.fn<NonNullable<StartHarnessDeps["models"]>>(
      async (): Promise<HarnessChatModels> => ({
        agentId: "coder-a",
        harness: "codex",
        models: ["openai-codex/gpt-5.4"],
        source: "arc",
        agentDefault: "openai-codex/gpt-5.4",
      }),
    );
    const spawnSpy = vi.fn<StartHarnessDeps["spawn"]>(
      async (): Promise<SpawnAcpResult> => ({
        status: "accepted",
        childSessionKey: "agent:coder-a:acp:22222222-2222-4222-8222-222222222222",
        runId: "run-1",
      }),
    );
    const startDeps: StartHarnessDeps = {
      spawn: spawnSpy,
      drives: () => true,
      mayStartHarness: async () => true,
      startOutsideRouting: async (_i, _o, start) => ({ result: await start() }),
      arcTeams: { read: () => undefined, write: async () => true },
      startProject: {
        resolveProject: () => proj.id,
        projectName: () => "Proj C3",
        memberAgents: () => new Set(["main", "coder-a"]),
        sessionProject: () => "default",
      },
      models: modelsSpy,
      agentUse: { readFacts: async () => ({ kind: "untouched" }) },
      store,
    };

    const accepted = await startHarnessTeammate(
      { agentId: "coder-a", title: "Task", message: "Do work", project: proj.id },
      { agentSessionKey: "agent:main:main", config: {} as PlayerOneConfig },
      startDeps,
    );
    expect(accepted.status).toBe("accepted");
    expect(accepted.harness).toBe("codex");
    expect(modelsSpy).toHaveBeenCalledWith(expect.objectContaining({ harness: "codex" }));
    expect(spawnSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "coder-a",
        harness: "codex",
        model: "openai-codex/gpt-5.4",
        harnessChosenBy: { by: "rule", ruleId: "proj-codex" },
        modelInitiatedBy: "rule",
        modelRule: { ruleId: "proj-codex", when: [{ provider: "project", value: proj.id }] },
      }),
      expect.anything(),
    );

    // Tighten pool allowedHarnesses to exclude codex -> refused before spawn.
    writeAccountPool({
      id: "proj-pool",
      name: "Proj Pool",
      isDefault: false,
      accountOrder: ["anthropic:plan", "openai-codex:plan"],
      strategy: { kind: "inherit" },
      allowedHarnesses: ["claude"],
    });
    spawnSpy.mockClear();
    const refused = await startHarnessTeammate(
      { agentId: "coder-a", title: "Task", message: "Do work", project: proj.id },
      { agentSessionKey: "agent:main:main", config: {} as PlayerOneConfig },
      startDeps,
    );
    expect(refused.status).toBe("error");
    expect(refused.error).toMatch(/does not allow Codex/i);
    expect(spawnSpy).not.toHaveBeenCalled();
  });

  it("startHarnessTeammate passes on a rule's model for the harness the agent already runs on", async () => {
    const own = "openai-codex/gpt-5.4";
    const ruled = "openai-codex/gpt-5.3-codex";
    const { spawn, deps } = await codexAgentStart(own);
    writeRoutingTable({
      rules: [
        {
          id: "own-harness",
          when: [{ provider: "agent", value: "coder-a" }],
          use: { models: [`${ruled}[harness=codex]`] },
        },
      ],
    });
    const started = await startHarnessTeammate(
      { agentId: "coder-a", title: "Task", message: "Do work" },
      { agentSessionKey: "agent:main:main", config: {} as PlayerOneConfig },
      deps,
    );
    expect(started.status, String(started.error)).toBe("accepted");
    expect(spawn).toHaveBeenCalledWith(
      expect.objectContaining({ ignoredRuleModel: { harness: "codex", model: ruled, agentModel: own } }),
      expect.anything(),
    );
    expect(spawn.mock.calls[0]?.[0].model).toBeUndefined();
  });

  it("startHarnessTeammate names the harness to the spawn and says Auto chose it when the start asked for Auto", async () => {
    const { spawn, deps } = await codexAgentStart("openai-codex/gpt-5.4");
    const start = (runOn?: string) =>
      startHarnessTeammate(
        { agentId: "coder-a", title: "Task", message: "Do work", ...(runOn ? { runOn } : {}) },
        { agentSessionKey: "agent:main:main", config: {} as PlayerOneConfig },
        deps,
      );
    const auto = await start("auto");
    expect(auto.status, String(auto.error)).toBe("accepted");
    expect(spawn.mock.calls[0]?.[0]).toMatchObject({ harness: "codex", harnessChosenBy: { by: "auto" } });

    const plain = await start();
    expect(plain.status, String(plain.error)).toBe("accepted");
    expect(spawn.mock.calls[1]?.[0]).toMatchObject({ harness: "codex", harnessChosenBy: { by: "agent-default" } });
  });

  it("enforces pool allowedHarnesses and Rule 5 agent-harness settlement in effective-pool, pool.ts, and harness-endpoint", async () => {
    await setAgentHarness(defaultAgentHarnessRow("coder-a", "claude"));
    writeAccountPool({
      id: "claude-only-pool",
      name: "Claude Only",
      isDefault: false,
      accountOrder: ["anthropic:plan", "openai-codex:plan"],
      strategy: { kind: "inherit" },
      allowedHarnesses: ["claude"],
    });
    writeAccountPool({
      id: "codex-other-pool",
      name: "Codex Other",
      isDefault: false,
      accountOrder: ["openai-codex:plan"],
      strategy: { kind: "inherit" },
    });
    // Unpooled project: Rule 5 binds claude -> claude-only-pool, codex -> codex-other-pool.
    writeHarnessPoolValue("claude", { poolId: "claude-only-pool", accounts: [] });
    writeHarnessPoolValue("codex", { poolId: "codex-other-pool", accounts: [] });
    const store = makeStore({ "anthropic:plan": PLAN_ANTHROPIC, "openai-codex:plan": PLAN_CODEX });

    // Rule 5 for coder-a (claude row) running on codex MUST settle on claude-only-pool (never codex-other-pool).
    const settled = resolveEffectiveHarnessPool({
      harness: "codex",
      scope: { agentId: "coder-a" },
      store,
      cfg: {},
    });
    expect(settled.unreadable).toBe(false);
    if (!settled.unreadable && settled.source !== "legacy") {
      expect(settled.poolId).toBe("claude-only-pool");
    }

    // readEffectiveHarnessListedAccounts returns [] for codex (excluded by claude-only-pool) and full list for claude.
    expect(
      readEffectiveHarnessListedAccounts({
        harness: "codex",
        scope: { agentId: "coder-a" },
        store,
        cfg: {},
        familyHarnessesOf: () => [],
      }),
    ).toEqual([]);
    expect(
      readEffectiveHarnessListedAccounts({
        harness: "claude",
        scope: { agentId: "coder-a" },
        store,
        cfg: {},
        familyHarnessesOf: () => [],
      }).map((a) => a.profileId),
    ).toContain("anthropic:plan");

    // Live turn via openHarnessPool for coder-a running on codex gets listed: [] because claude-only-pool excludes codex.
    const livePool = openHarnessPool({
      apiKeyId: "eh_test_1",
      provider: "openai-codex",
      cfg: {},
      store: () => store,
      personsOwnChat: true,
      caller: {
        keyId: "eh_test_1",
        sessionKey: "agent:coder-a:acp:33333333-3333-4333-8333-333333333333",
        agentId: "coder-a",
        harness: "codex",
      },
    });
    expect(livePool.walkOptions.listed).toEqual([]);

    // Corrupt allowedHarnesses (`[]`) in SQLite fails closed in BOTH readEffectiveHarnessListedAccounts and openHarnessPool.
    const handle = openRoutingStoreHandle();
    handle?.db
      .prepare("UPDATE account_pools SET allowed_harnesses_json = ? WHERE id = ?")
      .run("[]", "claude-only-pool");
    expect(() =>
      readEffectiveHarnessListedAccounts({
        harness: "claude",
        scope: { agentId: "coder-a" },
        store,
        cfg: {},
        familyHarnessesOf: () => [],
      }),
    ).toThrow(/allowed harnesses/i);
    const corruptLive = openHarnessPool({
      apiKeyId: "eh_test_2",
      provider: "anthropic",
      cfg: {},
      store: () => store,
      personsOwnChat: true,
      caller: {
        keyId: "eh_test_2",
        sessionKey: "agent:coder-a:acp:44444444-4444-4444-8444-444444444444",
        agentId: "coder-a",
        harness: "claude",
      },
    });
    expect(corruptLive.walkOptions.listed).toEqual([]);

    // harness-endpoint refuses BOTH start and resume when poolAllowed returns disallowed.
    const runtime = { routesThroughEndpoint: () => true } as unknown as AcpRuntime;
    const endpointDeps: HarnessEndpointDeps = {
      routingAccount: async () => "routes",
      wasRouted: async () => true,
      servedModels: async () => ({ main: "gpt-5.4", provider: "openai-codex", served: [] }),
      ensureKey: async () => true,
      endKey: async () => {},
      poolAllowed: async () => ({
        ok: false,
        code: "pool_harness_not_allowed",
        error: 'Account pool "Claude Only" does not allow Codex (it allows Claude Code). Nothing was started.',
      }),
    };
    await expect(
      routeHarnessSession({
        cfg: {},
        sessionKey: "agent:coder-a:acp:55555555-5555-4555-8555-555555555555",
        agent: "codex",
        runtime,
        deps: endpointDeps,
        starting: true,
      }),
    ).rejects.toThrow(/does not allow Codex/i);
    await expect(
      routeHarnessSession({
        cfg: {},
        sessionKey: "agent:coder-a:acp:55555555-5555-4555-8555-555555555555",
        agent: "codex",
        runtime,
        deps: endpointDeps,
        starting: false,
      }),
    ).rejects.toThrow(/does not allow Codex/i);
  });
});
