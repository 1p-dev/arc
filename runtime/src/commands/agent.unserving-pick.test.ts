/**
 * A web message in a chat whose picked router account doesn't serve the picked model: the account that pays is placed by
 * the pool's own mode, as for a channel message, and the pick stays saved.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicSubscriptionPlugin from "../../extensions/anthropic-subscription/index.js";
import anthropicPlugin from "../../extensions/anthropic/index.js";
import { useBundledProviderPlugins } from "../../test/helpers/bundled-provider-plugins.js";
import { withTempHome } from "../../test/helpers/temp-home.js";
import "../cron/isolated-agent.mocks.js";
import { resolveAgentDir } from "../agents/agent-scope.js";
import * as authProfilesModule from "../agents/auth-profiles.js";
import { recheckAuthSingleStoreEnabled } from "../agents/auth-profiles/paths.js";
import { FailoverError } from "../agents/failover-error.js";
import { loadModelCatalog } from "../agents/model-catalog.js";
import * as modelSelectionModule from "../agents/model-selection.js";
import { runEmbeddedPiAgent } from "../agents/pi-embedded.js";
import { getProvider, setProvidersDbPathForTests, upsertProvider } from "../agents/providers/store.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
} from "../agents/providers/virtual-account-adapter.js";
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
useBundledProviderPlugins([anthropicPlugin, anthropicSubscriptionPlugin]);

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

const SESSION_KEY = "agent:main:aa:unserving-pick";
const MODEL = "claude-opus-5-6";
const FALLBACK = "claude-sonnet-5-5";
const PICKED = "anthropic:via:cliproxy:a1";
const RESERVED = "anthropic:via:cliproxy:a2";
const OTHER = "anthropic:via:cliproxy:a3";

const routerAccount = (prefix: string, servedModels: string[]) => ({
  type: "api_key",
  provider: "anthropic",
  key: `test-${prefix}`, // secret-scan-ok: inert fixture
  accountKind: "subscription",
  servedModels,
  servedKinds: ["chat"],
  via: {
    adapter: "cliproxy",
    connectionProfileId: "cliproxy:default",
    prefix,
    ref: `ref-${prefix}`,
    label: "CLIProxyAPI",
  },
});

const besideModel: Partial<SessionEntry> = {
  providerOverride: "anthropic",
  modelOverride: MODEL,
  authProfileOverride: PICKED,
  authProfileOverrideSource: "user",
};
const inModel: Partial<SessionEntry> = { providerOverride: "anthropic", modelOverride: `${MODEL}@${PICKED}` };

describe("the account a web message runs on when the picked one doesn't serve the model", () => {
  let prevSingleStore: string | undefined;

  beforeEach(() => {
    prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "1";
    recheckAuthSingleStoreEnabled();
    vi.clearAllMocks();
    clearSessionStoreCacheForTest();
    clearVirtualAccountAdaptersForTests();
    registerVirtualAccountAdapter({
      id: "cliproxy",
      listAccounts: async () => [],
      nameAccounts: async () => ({ ok: true, results: [] }),
      prepareRequest: () => null,
      fetchAccountUsage: async () => ({ provider: "anthropic", displayName: "Anthropic", windows: [] }),
      classifyError: () => ({
        kind: "upstream_error",
        retryable: false,
        reason: "test",
        trace: { connectionProfileId: "cliproxy:default", status: 500 },
      }),
      connectionHealth: () => ({ healthy: true }),
    });
    vi.mocked(loadModelCatalog).mockResolvedValue([
      { provider: "anthropic", id: MODEL, name: "Claude Opus 5.5", contextWindow: 200_000, reasoning: true },
      { provider: "anthropic", id: FALLBACK, name: "Claude Sonnet 5", contextWindow: 200_000, reasoning: true },
    ]);
    vi.mocked(modelSelectionModule.isCliProvider).mockImplementation(() => false);
    vi.mocked(runEmbeddedPiAgent).mockReset();
    vi.mocked(runEmbeddedPiAgent).mockResolvedValue({
      payloads: [{ text: "answered" }],
      meta: { durationMs: 10, agentMeta: { sessionId: "s-pick", provider: "anthropic", model: MODEL } },
    } as never);
  });

  afterEach(async () => {
    await settleOffPathEntryWrites();
    clearVirtualAccountAdaptersForTests();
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

  /** One message in a chat of a pool that keeps `RESERVED`, its first serving account, back. */
  async function send(entry: Partial<SessionEntry>, pickedServes: string[] = [FALLBACK], othersServe = [MODEL]) {
    let saved: SessionEntry | undefined;
    await withTempHome(async (home) => {
      const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(home, ".1p");
      fs.mkdirSync(stateDir, { recursive: true });
      setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
      setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
      setProvidersDbPathForTests(path.join(home, "providers.db"));
      if (!getProvider("anthropic")) {
        upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
      }
      const storePath = path.join(home, "sessions.json");
      const row: SessionEntry = { sessionId: "s-pick", updatedAt: Date.now(), ...entry };
      fs.writeFileSync(storePath, JSON.stringify({ [SESSION_KEY]: row }, null, 2));
      const cfg = {
        agents: { defaults: { workspace: path.join(home, "player-one") } },
        auth: { placement: { strategy: "reserve", reserve: RESERVED } },
        session: { store: storePath, mainKey: "main" },
      } as PlayerOneConfig;
      vi.spyOn(configModule, "loadConfig").mockReturnValue(cfg);
      const accounts = [PICKED, RESERVED, OTHER];
      const authStore = {
        version: 1,
        profiles: {
          "cliproxy:default": { type: "api_key", provider: "cliproxy", key: "test-router" }, // secret-scan-ok: inert fixture
          [PICKED]: routerAccount("a1", pickedServes),
          [RESERVED]: routerAccount("a2", othersServe),
          [OTHER]: routerAccount("a3", othersServe),
        },
        accountPlace: Object.fromEntries(accounts.map((id) => [id, "routable"])),
      } as unknown as authProfilesModule.AuthProfileStore;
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
      writeRoutingTable({ default: { models: [`anthropic/${MODEL}`, `anthropic/${FALLBACK}`] } });
      flushRouterCaches();
      await agentCommand({ message: "hello", sessionKey: SESSION_KEY }, runtime);
      await settleOffPathEntryWrites();
      saved = loadSessionStore(storePath, "test")[SESSION_KEY];
    });
    return { run: vi.mocked(runEmbeddedPiAgent).mock.calls.at(-1)?.[0], saved };
  }

  it.each([
    ["beside the model", besideModel],
    ["in the model", inModel],
  ])("is the one the pool's mode places, not the next in its order: picked %s", async (_label, entry) => {
    const { run, saved } = await send(entry);
    expect(run).toMatchObject({ provider: "anthropic", authProfileId: OTHER, authProfileIdSource: "auto" });
    expect(saved?.modelOverride).toBe(entry.modelOverride);
  });

  it("leaves an account picked beside the model saved", async () => {
    const { saved } = await send(besideModel);
    expect(saved).toMatchObject({ authProfileOverride: PICKED, authProfileOverrideSource: "user" });
  });

  it("stays the one that last answered the chat", async () => {
    const request = { startedAt: 1, provider: "anthropic", model: MODEL, authProfileId: RESERVED, promptTokens: 5 };
    const { run } = await send({ ...besideModel, lastTurn: { sessionId: "s-pick", turn: {}, request } });
    expect(run?.authProfileId).toBe(RESERVED);
  });

  it.each([
    ["the picked one, which serves it", besideModel, [FALLBACK], PICKED, "user"],
    ["the picked one, written in the model, which serves it", inModel, [FALLBACK], PICKED, "user"],
    ["the placed one, when the picked one serves neither", besideModel, ["another-model"], OTHER, "auto"],
  ])("is, for a fallback model, %s", async (_label, entry, pickedServes, account, source) => {
    vi.mocked(runEmbeddedPiAgent).mockRejectedValueOnce(
      new FailoverError("overloaded", { reason: "overloaded", provider: "anthropic", model: MODEL, status: 529 }),
    );
    await send(entry, pickedServes, [MODEL, FALLBACK]);
    const runs = vi.mocked(runEmbeddedPiAgent).mock.calls.map(([call]) => call);
    expect(runs[0]).toMatchObject({ model: MODEL, authProfileId: OTHER });
    expect(runs[1]).toMatchObject({ model: FALLBACK, authProfileId: account, authProfileIdSource: source });
  });

  it("is the picked one when it serves the model", async () => {
    const { run } = await send(besideModel, [MODEL]);
    expect(run).toMatchObject({ authProfileId: PICKED, authProfileIdSource: "user" });
  });
});
