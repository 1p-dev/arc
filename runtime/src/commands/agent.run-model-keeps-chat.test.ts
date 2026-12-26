/**
 * A run that names its own model (an API call, a plugin) uses it once: the model, the account and the effort level saved
 * on the chat stay as they were, and the run itself still goes to an account that can serve it.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicPlugin from "../../extensions/anthropic/index.js";
import openaiPlugin from "../../extensions/openai/index.js";
import { useBundledProviderPlugins } from "../../test/helpers/bundled-provider-plugins.js";
import { withTempHome } from "../../test/helpers/temp-home.js";
import "../cron/isolated-agent.mocks.js";
import { resolveAgentDir } from "../agents/agent-scope.js";
import * as authProfilesModule from "../agents/auth-profiles.js";
import { recheckAuthSingleStoreEnabled } from "../agents/auth-profiles/paths.js";
import { loadModelCatalog } from "../agents/model-catalog.js";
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
import type { RuntimeEnv } from "../runtime.js";
import { settleOffPathEntryWrites } from "../sessions/off-path-entry-writes.js";
import { agentCommand } from "./agent.js";

vi.mock("../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin, openaiPlugin]);

vi.mock("../agents/auth-profiles.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/auth-profiles.js")>();
  return { ...actual, ensureAuthProfileStore: vi.fn(() => ({ version: 1, profiles: {} })) };
});

vi.mock("../agents/workspace.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/workspace.js")>();
  return { ...actual, ensureAgentWorkspace: vi.fn(async ({ dir }: { dir: string }) => ({ dir })) };
});

vi.mock("../agents/command/session-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/command/session-store.js")>();
  return { ...actual, updateSessionStoreAfterAgentRun: vi.fn(async () => undefined) };
});

vi.mock("../agents/skills.js", () => ({ buildWorkspaceSkillSnapshot: vi.fn(() => undefined) }));
vi.mock("../agents/skills/refresh.js", () => ({ getSkillsSnapshotVersion: vi.fn(() => 0) }));

const runtime: RuntimeEnv = {
  log: vi.fn(),
  error: vi.fn(),
  exit: vi.fn(() => {
    throw new Error("exit");
  }),
};

const SESSION_KEY = "agent:main:aa:own-model";
const OWN_MODEL = { model: "openai/gpt-6-sol", allowModelOverride: true } as const;
const SAVED_FIELDS = [
  "providerOverride",
  "modelOverride",
  "modelInitiatedBy",
  "authProfileOverride",
  "authProfileOverrideSource",
  "authProfileOverrideCompactionCount",
  "authProfileMove",
  "thinkingLevel",
  "repinNotice",
  "temporaryFallback",
] as const satisfies ReadonlyArray<keyof SessionEntry>;

type Seed = {
  entry: Partial<SessionEntry>;
  store?: Partial<authProfilesModule.AuthProfileStore>;
  teamPool?: string[];
  /** The agent may use only the models the catalogue still lists. */
  onlyListedModels?: true;
};

describe("a run with its own model leaves what the chat has saved", () => {
  let prevSingleStore: string | undefined;

  beforeEach(() => {
    prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "1";
    recheckAuthSingleStoreEnabled();
    vi.clearAllMocks();
    clearSessionStoreCacheForTest();
    vi.mocked(loadModelCatalog).mockResolvedValue([
      { provider: "openai", id: "gpt-6-sol", name: "GPT-6 Sol", contextWindow: 128_000 },
      {
        provider: "anthropic",
        id: "claude-opus-5-5",
        name: "Claude Opus 5.5",
        contextWindow: 200_000,
        reasoning: true,
      },
    ]);
    vi.mocked(modelSelectionModule.isCliProvider).mockImplementation(() => false);
    vi.mocked(runEmbeddedPiAgent).mockReset();
    vi.mocked(runEmbeddedPiAgent).mockResolvedValue({
      payloads: [{ text: "answered" }],
      meta: { durationMs: 10, agentMeta: { sessionId: "s-own-model", provider: "openai", model: "gpt-6-sol" } },
    } as never);
  });

  afterEach(async () => {
    await settleOffPathEntryWrites();
    closeRoutingStore();
    closePlayerOneDb();
    setRoutingDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    setProvidersDbPathForTests(null);
    flushRouterCaches();
    clearSessionStoreCacheForTest();
    if (prevSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = prevSingleStore;
    }
    recheckAuthSingleStoreEnabled();
  });

  /** One install with two accounts of each provider; returns how to run in its chat and read the chat's row. */
  async function withChat(
    seed: Seed,
    use: (chat: {
      run: (own?: { model: string; allowModelOverride: true }) => Promise<void>;
      saved: () => Promise<Partial<SessionEntry>>;
    }) => Promise<void>,
  ) {
    await withTempHome(async (home) => {
      const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(home, ".1p");
      fs.mkdirSync(stateDir, { recursive: true });
      setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
      setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
      setProvidersDbPathForTests(path.join(home, "providers.db"));
      for (const id of ["anthropic", "openai"]) {
        if (!getProvider(id)) {
          upsertProvider({ id, type: id, enabled: true, discovery: false }, "operator");
        }
      }

      const storePath = path.join(home, "sessions.json");
      const entry: SessionEntry = { sessionId: "s-own-model", updatedAt: Date.now(), ...seed.entry };
      fs.writeFileSync(storePath, JSON.stringify({ [SESSION_KEY]: entry }, null, 2));
      const cfg = {
        agents: {
          defaults: {
            workspace: path.join(home, "player-one"),
            ...(seed.onlyListedModels ? { models: { "openai/gpt-6-sol": {}, "anthropic/claude-opus-5-5": {} } } : {}),
          },
        },
        session: { store: storePath, mainKey: "main" },
      } as PlayerOneConfig;
      vi.spyOn(configModule, "loadConfig").mockReturnValue(cfg);

      const accounts = ["anthropic:one", "anthropic:two", "openai:one", "openai:two"];
      const authStore = {
        version: 1,
        profiles: Object.fromEntries(
          accounts.map((id) => [id, { type: "api_key", provider: id.split(":")[0], key: `test-${id}` }]), // secret-scan-ok: inert fixture
        ),
        accountPlace: Object.fromEntries(accounts.map((id) => [id, "routable"])),
        ...seed.store,
      } as authProfilesModule.AuthProfileStore;
      vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue(authStore);
      authProfilesModule.saveAuthProfileStore(authStore);
      authProfilesModule.saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));

      writeAccountPool({
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: accounts,
        strategy: { kind: "inherit" },
      });
      if (seed.teamPool) {
        writeAccountPool({
          id: "team",
          name: "Team",
          isDefault: false,
          accountOrder: seed.teamPool,
          strategy: { kind: "inherit" },
        });
      }
      writeRoutingTable({ default: { models: ["openai/gpt-6-sol", "anthropic/claude-opus-5-5"] } });
      flushRouterCaches();

      await use({
        run: async (own) => {
          await agentCommand({ message: "hello", sessionKey: SESSION_KEY, ...own }, runtime);
          await settleOffPathEntryWrites();
        },
        saved: async () => {
          // Not after `clearSessionStoreCacheForTest()`: it closes the in-memory database and the row is gone.
          const row = loadSessionStore(storePath, "test")[SESSION_KEY];
          return Object.fromEntries(
            SAVED_FIELDS.filter((field) => row?.[field] !== undefined).map((field) => [field, row?.[field]]),
          ) as Partial<SessionEntry>;
        },
      });
    });
  }

  const lastRun = () => vi.mocked(runEmbeddedPiAgent).mock.calls.at(-1)?.[0];

  const pickedAccountOff: Seed = {
    entry: {
      providerOverride: "anthropic",
      modelOverride: "claude-opus-5-5",
      authProfileOverride: "anthropic:one",
      authProfileOverrideSource: "user",
    },
    store: {
      arcUse: Object.fromEntries(
        ["anthropic:one", "anthropic:two"].map((id) => [
          id,
          { allowed: false, by: "operator", at: "2026-12-01T00:00:00Z" },
        ]),
      ),
    } as Seed["store"],
  };

  it("keeps the picked model and account when that account is switched off", async () => {
    await withChat(pickedAccountOff, async ({ run, saved }) => {
      const before = await saved();
      await run(OWN_MODEL);
      expect(lastRun()).toMatchObject({ provider: "openai", model: "gpt-6-sol" });
      expect(await saved()).toEqual(before);
    });
  });

  it("keeps a picked model that is no longer in the catalogue", async () => {
    const entry = { providerOverride: "anthropic", modelOverride: "claude-retired" };
    await withChat({ entry, onlyListedModels: true }, async ({ run, saved }) => {
      await run(OWN_MODEL);
      expect(lastRun()).toMatchObject({ provider: "openai", model: "gpt-6-sol" });
      expect(await saved()).toEqual(entry);
    });
  });

  it("keeps the account Arc chose when the chat's pool no longer holds it, and runs on the pool's own", async () => {
    const entry: Partial<SessionEntry> = {
      poolId: "team",
      poolAssignedBy: "operator",
      authProfileOverride: "openai:one",
      authProfileOverrideSource: "auto",
      authProfileOverrideCompactionCount: 0,
    };
    await withChat({ entry, teamPool: ["openai:two"] }, async ({ run, saved }) => {
      const before = await saved();
      await run(OWN_MODEL);
      expect(lastRun()).toMatchObject({ provider: "openai", poolId: "team", authProfileId: "openai:two" });
      expect(await saved()).toEqual(before);

      // The chat's own turn does move it.
      await run();
      expect(await saved()).toMatchObject({ authProfileOverride: "openai:two", authProfileOverrideSource: "auto" });
    });
  });

  it("keeps the account Arc chose while it is at its limit, and runs on another", async () => {
    const entry: Partial<SessionEntry> = {
      authProfileOverride: "openai:one",
      authProfileOverrideSource: "auto",
      authProfileOverrideCompactionCount: 0,
    };
    const store = {
      usageStats: { "openai:one": { usageCooldownUntil: Date.now() + 3_600_000 } },
    } as Seed["store"];
    await withChat({ entry, store }, async ({ run, saved }) => {
      const before = await saved();
      await run(OWN_MODEL);
      expect(lastRun()).toMatchObject({ provider: "openai", authProfileId: "openai:two" });
      expect(await saved()).toEqual(before);
    });
  });

  it("keeps the chat's effort level when its own model has no such level", async () => {
    const entry: Partial<SessionEntry> = { thinkingLevel: "off" };
    await withChat({ entry }, async ({ run, saved }) => {
      await run({ model: "anthropic/claude-opus-5-5", allowModelOverride: true });
      expect(lastRun()).toMatchObject({ provider: "anthropic", model: "claude-opus-5-5" });
      expect(await saved()).toMatchObject({ thinkingLevel: "off" });
    });
  });

  it("gives a chat with no account its first one, and keeps to it", async () => {
    await withChat({ entry: {} }, async ({ run, saved }) => {
      await run(OWN_MODEL);
      const first = (await saved()).authProfileOverride;
      expect(first).toMatch(/^openai:/);
      expect(await saved()).toMatchObject({ authProfileOverrideSource: "auto" });
      await run(OWN_MODEL);
      expect(lastRun()?.authProfileId).toBe(first);
      expect((await saved()).authProfileOverride).toBe(first);
    });
  });

  it("hands the runner a fast mode switch turned on where its cost was shown, and never for a run with its own model", async () => {
    await withChat({ entry: { fastMode: true } }, async ({ run }) => {
      await run();
      expect(lastRun()).toMatchObject({ provider: "openai", model: "gpt-6-sol" });
      expect(lastRun()?.chatFastMode).toBeUndefined();
      expect(lastRun()?.fastMode).toBeUndefined();
    });
    await withChat({ entry: { fastMode: true, fastModeCostShown: true } }, async ({ run }) => {
      await run();
      expect(lastRun()).toMatchObject({ provider: "openai", model: "gpt-6-sol", chatFastMode: true });
      await run({ model: "anthropic/claude-opus-5-5", allowModelOverride: true });
      expect(lastRun()?.chatFastMode).toBeUndefined();
      expect(lastRun()?.fastMode).toBeUndefined();
    });
    await withChat({ entry: { fastMode: false } }, async ({ run }) => {
      await run();
      expect(lastRun()).toMatchObject({ fastMode: false });
      expect(lastRun()?.chatFastMode).toBeUndefined();
    });
  });

  it("tells the runner to leave the chat's account, and only for such a run", async () => {
    await withChat({ entry: {} }, async ({ run }) => {
      await run(OWN_MODEL);
      expect(lastRun()?.keepSessionAccount).toBe(true);
      await run();
      expect(lastRun()?.keepSessionAccount).toBeUndefined();
    });
  });
});
