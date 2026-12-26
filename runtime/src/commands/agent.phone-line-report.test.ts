/**
 * Which account pool pays for the turn a helper's report starts in a phone line caller's chat, through a real
 * `agentCommand` turn: the line's own, as for the call's replies. Every other turn picks its pool as any chat does.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicPlugin from "../../extensions/anthropic/index.js";
import { useBundledProviderPlugins } from "../../test/helpers/bundled-provider-plugins.js";
import { withTempHome } from "../../test/helpers/temp-home.js";
import "../cron/isolated-agent.mocks.js";
import { resolveAgentDir } from "../agents/agent-scope.js";
import * as authProfilesModule from "../agents/auth-profiles.js";
import { loadModelCatalog } from "../agents/model-catalog.js";
import * as modelFallbackModule from "../agents/model-fallback.js";
import * as modelSelectionModule from "../agents/model-selection.js";
import { runEmbeddedPiAgent } from "../agents/pi-embedded.js";
import { getProvider, setProvidersDbPathForTests, upsertProvider } from "../agents/providers/store.js";
import { writeAccountPool } from "../agents/routing/pools-store.js";
import { flushRouterCaches } from "../agents/routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } from "../agents/routing/store.js";
import type { PlayerOneConfig } from "../config/config.js";
import * as configModule from "../config/config.js";
import { clearSessionStoreCacheForTest, loadSessionStore, type SessionEntry } from "../config/sessions.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { createProject, setSessionProjectId } from "../projects/store.js";
import type { RuntimeEnv } from "../runtime.js";
import { agentCommand } from "./agent.js";

vi.mock("../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin]);
vi.mock("../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/auth-profiles.js")>()),
  ensureAuthProfileStore: vi.fn(() => ({ version: 1, profiles: {} })),
}));
vi.mock("../agents/workspace.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/workspace.js")>()),
  ensureAgentWorkspace: vi.fn(async ({ dir }: { dir: string }) => ({ dir })),
}));
vi.mock("../agents/command/session-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/command/session-store.js")>()),
  updateSessionStoreAfterAgentRun: vi.fn(async () => undefined),
}));
vi.mock("../agents/skills.js", () => ({ buildWorkspaceSkillSnapshot: vi.fn(() => undefined) }));
vi.mock("../agents/skills/refresh.js", () => ({ getSkillsSnapshotVersion: vi.fn(() => 0) }));

const runtime: RuntimeEnv = {
  log: vi.fn(),
  error: vi.fn(),
  exit: vi.fn(() => {
    throw new Error("exit");
  }),
};
const CALLER = "agent:main:voice:15550001111";
const HELPER = "agent:main:subagent:helper-1";
/** A helper started during a call on a line that names the pool, as the gateway stores it. */
const ON_LINE_POOL = {
  spawnedBy: "voice:15550001111",
  poolId: "reception",
  poolAssignedBy: "inherited",
  poolInheritedFromOperator: true,
} as const;
const MODEL = "anthropic/claude-opus-5-5";
/** The same provider's next model, which answers when the connection refuses the first. */
const NEXT_MODEL = "claude-test-next";
const REPORT = {
  kind: "inter_session" as const,
  sourceSessionKey: HELPER,
  sourceTool: "subagent_announce",
  origin: "phone" as const,
};

/** The pools one turn of `sessionKey` pays from: its run's, and the one its side calls read. */
async function poolsOfTurn(
  sessionKey: string,
  opts: { report: boolean; helper?: Partial<SessionEntry>; chat?: Partial<SessionEntry>; modelRefused?: boolean },
): Promise<{ run?: string; turn?: string; saved?: SessionEntry }> {
  return await withTempHome(async (home) => {
    const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(home, ".1p");
    fs.mkdirSync(stateDir, { recursive: true });
    setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
    setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
    setProvidersDbPathForTests(path.join(home, "providers.db"));

    const storePath = path.join(home, "sessions.json");
    const row = { sessionId: "s-turn", updatedAt: Date.now(), ...opts.chat };
    const helper = { sessionId: "s-helper", updatedAt: Date.now(), ...(opts.helper ?? ON_LINE_POOL) };
    fs.writeFileSync(storePath, JSON.stringify({ [sessionKey]: row, [HELPER]: helper }));
    setSessionProjectId(sessionKey, createProject({ name: "Default Only", allowedPools: ["default"] }).id);

    const accounts = { default: "anthropic:default-only", reception: "anthropic:reception-only" };
    const allowed = { allowed: true, by: "operator" as const, at: "2026-12-12T12:00:00Z" };
    const authStore: authProfilesModule.AuthProfileStore = {
      version: 1,
      profiles: {
        [accounts.default]: { type: "api_key", provider: "anthropic", key: "default-test-key" }, // secret-scan-ok: inert fixture
        [accounts.reception]: { type: "api_key", provider: "anthropic", key: "reception-test-key" }, // secret-scan-ok: inert fixture
      },
      accountPlace: { [accounts.default]: "routable", [accounts.reception]: "routable" },
      arcUse: { [accounts.default]: allowed, [accounts.reception]: allowed },
    };
    vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue(authStore);

    const cfg = {
      agents: {
        defaults: { model: { primary: MODEL }, models: { [MODEL]: {} }, workspace: path.join(home, "player-one") },
      },
      session: { store: storePath, mainKey: "main" },
    } as PlayerOneConfig;
    if (!getProvider("anthropic")) {
      upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
    }
    vi.spyOn(configModule, "loadConfig").mockReturnValue(cfg);
    authProfilesModule.saveAuthProfileStore(authStore);
    authProfilesModule.saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));
    for (const [id, account] of Object.entries(accounts)) {
      writeAccountPool({
        id,
        name: id === "default" ? "Default Pool" : "Reception",
        isDefault: id === "default",
        accountOrder: [account],
        strategy: { kind: "inherit" },
      });
    }
    writeRoutingTable({ default: { models: [MODEL] } });
    flushRouterCaches();

    const pools: { run?: string; turn?: string } = {};
    vi.mocked(runEmbeddedPiAgent).mockImplementationOnce(async (params) => {
      pools.run = params.poolId;
      return {
        payloads: [{ text: "ok" }],
        meta: { durationMs: 5, agentMeta: { sessionId: "s-turn", provider: "anthropic", model: "claude-opus-5-5" } },
      };
    });
    if (opts.modelRefused) {
      // The walk's answer when the provider refuses the model and its next one takes over.
      vi.spyOn(modelFallbackModule, "runWithModelFallback").mockImplementationOnce(async (params) => ({
        result: await params.run("anthropic", NEXT_MODEL),
        provider: "anthropic",
        model: NEXT_MODEL,
        attempts: [
          {
            provider: params.provider,
            model: params.model,
            error: "not offered",
            reason: "model_not_found",
            dispatched: true,
            recommendationMoved: true,
          },
        ],
      }));
    }
    await agentCommand(
      {
        message: "The order ships on Monday.",
        sessionKey,
        ...(opts.report ? { inputProvenance: REPORT } : {}),
        onTurnUseContext: (context) => {
          pools.turn = context.poolId;
        },
      },
      runtime,
    );
    return { ...pools, saved: loadSessionStore(storePath, "test")[sessionKey] };
  });
}

describe("the turn a helper's report starts in a phone line caller's chat", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearSessionStoreCacheForTest();
    vi.mocked(loadModelCatalog).mockResolvedValue([]);
    vi.mocked(modelSelectionModule.isCliProvider).mockImplementation(() => false);
  });

  afterEach(() => {
    closeRoutingStore();
    closePlayerOneDb();
    setRoutingDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    setProvidersDbPathForTests(null);
    clearSessionStoreCacheForTest();
  });

  it("pays from the line's own pool", async () => {
    expect(await poolsOfTurn(CALLER, { report: true })).toMatchObject({ run: "reception", turn: "reception" });
  });

  it.each([
    [
      "the model picked for it",
      {
        providerOverride: "openai",
        modelOverride: "gpt-test-only-in-default",
        modelOverrideSource: "user" as const,
      },
    ],
    [
      "the account it was placed on",
      { authProfileOverride: "anthropic:default-only", authProfileOverrideSource: "auto" as const },
    ],
  ])("saves nothing it chose in that pool: the chat keeps %s", async (_what, chat) => {
    const { turn, saved } = await poolsOfTurn(CALLER, { report: true, chat });
    expect(turn).toBe("reception");
    expect(saved).toMatchObject(chat);
    expect(saved).not.toHaveProperty("poolFenceFallback");
  });

  it("leaves a chat that starts on Auto still to ask it: the flag stays and no model is pinned", async () => {
    const { saved } = await poolsOfTurn(CALLER, { report: true, chat: { autoModelPending: true } });
    expect(saved?.autoModelPending).toBe(true);
    expect(saved?.modelOverride).toBeUndefined();
  });

  describe("when the provider refuses the model Auto pinned and its next one answers", () => {
    const chat = {
      providerOverride: "anthropic",
      modelOverride: "claude-opus-5-5",
      modelInitiatedBy: "auto" as const,
      autoModelChoice: { via: "auto" as const, model: MODEL },
    };

    it("keeps the chat's pin after a report, and saves no notice", async () => {
      const { turn, saved } = await poolsOfTurn(CALLER, { report: true, chat, modelRefused: true });
      expect(turn).toBe("reception");
      expect(saved).toMatchObject(chat);
      for (const notice of [
        "fallbackNoticeSelectedModel",
        "fallbackNoticeActiveModel",
        "fallbackNoticeReason",
        "repinNotice",
      ]) {
        expect(saved).not.toHaveProperty(notice);
      }
    });

    it("moves the pin after any other turn in that chat", async () => {
      const { saved } = await poolsOfTurn(CALLER, { report: false, chat, modelRefused: true });
      expect(saved?.modelOverride).toBe(NEXT_MODEL);
    });
  });

  it.each([
    ["a turn in that chat that is no report", CALLER, { report: false }],
    [
      "a message from a chat this one didn't start",
      CALLER,
      { report: true, helper: { ...ON_LINE_POOL, spawnedBy: "agent:main:main" } },
    ],
    [
      "a report of a helper that was given no line pool",
      CALLER,
      { report: true, helper: { spawnedBy: "voice:15550001111" } },
    ],
    [
      "a report of a helper an agent moved to that pool",
      CALLER,
      {
        report: true,
        helper: { spawnedBy: "voice:15550001111", poolId: "reception", poolAssignedBy: "agent" as const },
      },
    ],
    [
      "a report in a caller's chat with a pool of its own",
      CALLER,
      { report: true, chat: { poolId: "default", poolAssignedBy: "operator" as const } },
    ],
    [
      "a report in any other chat",
      "agent:main:aa:planning",
      { report: true, helper: { ...ON_LINE_POOL, spawnedBy: "agent:main:aa:planning" } },
    ],
  ])("leaves %s on the pool the chat itself resolves to", async (_what, sessionKey, opts) => {
    expect((await poolsOfTurn(sessionKey, opts)).turn).toBe("default");
  });
});
