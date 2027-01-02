import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A side question in a chat on the harness's own sign-in (Antigravity CLI) is answered on the account Arc's route gives,
 * one that can add to a bill included. The account store, the pool, the route and the key lookup are the real ones; only
 * the transcript, the model registry and the model call stand in, and the key a call is given says which account paid.
 */

const streamSimple = vi.hoisted(() => vi.fn());

vi.mock("./pi-api-registry.js", () => ({ streamSimple }));
vi.mock("./simple-completion-transport.js", () => ({
  prepareModelForSimpleCompletion: ({ model }: { model: unknown }) => model,
}));
vi.mock("@earendil-works/pi-coding-agent/core/session-manager", () => ({
  SessionManager: {
    open: () => ({
      getLeafEntry: () => null,
      buildSessionContext: () => ({
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }],
      }),
    }),
  },
}));
vi.mock("./models-config.js", () => ({ ensurePlayerOneModelsJson: async () => {} }));
vi.mock("./pi-model-discovery.js", () => ({ discoverAuthStorage: () => ({}), discoverModels: async () => ({}) }));
vi.mock("./pi-embedded-runner/model.js", () => ({
  resolveModelWithRegistry: ({ provider, modelId }: { provider: string; modelId: string }) => ({
    provider,
    id: modelId,
    name: "Claude Opus 5.5",
    api: "anthropic-messages",
    baseUrl: "https://api.anthropic.com",
  }),
}));

import { setProviderExtensionInstalledResolver } from "../canon/provider-extension-installed.js";
import type { SessionEntry } from "../config/sessions.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "./auth-profiles/store.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { runBtwSideQuestion } from "./btw.js";
import { closeProvidersStore, setProvidersDbPathForTests, upsertProvider } from "./providers/store.js";
import { writeAccountPool } from "./routing/pools-store.js";
import { flushRouterCaches } from "./routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } from "./routing/store.js";
import { runInTurnUseScope } from "./turn-use-scope.js";

const MODEL = "claude-opus-5-5";
const CHAT = "agent:main:main";
const KEY = "anthropic:key";
const PLAN = "anthropic:plan";
const OWN_TURN = { outside: false, unattended: false };

const KEY_ACCOUNT = { type: "api_key" as const, provider: "anthropic", key: "key-paid" }; // secret-scan-ok: test fixture
const PLAN_ACCOUNT = { type: "token" as const, provider: "anthropic", token: "key-plan" }; // secret-scan-ok: test fixture

function chatOn(agent: string | undefined, entry: Partial<SessionEntry> = {}): SessionEntry {
  return {
    sessionId: "s-1",
    sessionFile: "s-1.jsonl",
    updatedAt: 1,
    ...(agent
      ? {
          acp: {
            backend: "arc",
            agent,
            runtimeSessionName: "s-1",
            mode: "persistent" as const,
            state: "idle" as const,
            lastActivityAt: 1,
          },
        }
      : {}),
    ...entry,
  };
}

describe("a side question in a chat on the harness's own sign-in", () => {
  let tmpDir = "";
  let agentDir = "";

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "btw-own-sign-in-"));
    agentDir = path.join(tmpDir, "agents", "main", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    vi.stubEnv("PLAYER_ONE_STATE_DIR", tmpDir);
    setPlayerOneDbPathForTests(path.join(tmpDir, "1p.db"));
    setRoutingDbPathForTests(path.join(tmpDir, "routing.db"));
    setProvidersDbPathForTests(path.join(tmpDir, "providers.db"));
    clearRuntimeAuthProfileStoreSnapshots();
    setProviderExtensionInstalledResolver(() => true);
    upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
    streamSimple.mockReset().mockImplementation(() => ({
      async *[Symbol.asyncIterator]() {
        yield { type: "text_delta", delta: "Side answer." };
      },
    }));
  });

  afterEach(() => {
    setProviderExtensionInstalledResolver(undefined);
    closeRoutingStore();
    closeProvidersStore();
    closePlayerOneDb();
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    flushRouterCaches();
    clearRuntimeAuthProfileStoreSnapshots();
    vi.unstubAllEnvs();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function seed(profiles: AuthProfileStore["profiles"], routed = `anthropic/${MODEL}`) {
    const ids = Object.keys(profiles);
    const store: AuthProfileStore = {
      version: 1,
      profiles,
      accountPlace: Object.fromEntries(ids.map((id) => [id, "routable" as const])),
    };
    saveAuthProfileStore(store);
    saveAuthProfileStore(store, agentDir);
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: ids,
      strategy: { kind: "inherit" },
    });
    writeRoutingTable({ default: { models: [routed] } });
    flushRouterCaches();
  }

  /** Asks as the command does: on the model the chat's route gives, which is Arc's own whatever the harness runs. */
  async function ask(sessionEntry: SessionEntry, turn = OWN_TURN, asked = { provider: "anthropic", model: MODEL }) {
    return await runInTurnUseScope(turn, () =>
      runBtwSideQuestion({
        cfg: {},
        agentDir,
        ...asked,
        question: "Quick question?",
        sessionEntry,
        sessionStore: { [CHAT]: sessionEntry },
        sessionKey: CHAT,
        resolvedReasoningLevel: "off",
        isNewSession: false,
      }),
    );
  }

  const keysUsed = () => streamSimple.mock.calls.map((call) => (call[2] as { apiKey?: string } | undefined)?.apiKey);

  it.each([
    ["no model saved", {}],
    ["one of the harness's models saved", { providerOverride: "antigravity", modelOverride: "gemini-4-neon" }],
  ])("is answered on an API key, with %s", async (_label, saved) => {
    seed({ [KEY]: KEY_ACCOUNT });

    expect(await ask(chatOn("antigravity", saved))).toEqual({ text: "Side answer." });
    expect(keysUsed()).toEqual(["key-paid"]);
  });

  it("is answered on a plan that is drawing paid extra usage", async () => {
    seed({ [PLAN]: { ...PLAN_ACCOUNT, metadata: { paidExtra: "on" } } });

    expect(await ask(chatOn("antigravity"))).toEqual({ text: "Side answer." });
    expect(keysUsed()).toEqual(["key-plan"]);
  });

  it("is answered on a plan", async () => {
    seed({ [PLAN]: PLAN_ACCOUNT });

    expect(await ask(chatOn("antigravity"))).toEqual({ text: "Side answer." });
    expect(keysUsed()).toEqual(["key-plan"]);
  });

  it("moves from a plan at its limit to an API key, as in any chat", async () => {
    seed({ [PLAN]: PLAN_ACCOUNT, [KEY]: KEY_ACCOUNT }, `anthropic/${MODEL}@${PLAN}`);
    streamSimple.mockImplementationOnce(() => {
      throw Object.assign(new Error("429 rate limit exceeded"), { status: 429 });
    });

    expect(await ask(chatOn("antigravity"))).toEqual({ text: "Side answer." });
    expect(keysUsed()).toEqual(["key-plan", "key-paid"]);
  });

  it.each([
    ["Claude Code", "claude"],
    ["Codex", "codex"],
    ["Arc", undefined],
  ])("is still answered on an API key in a chat on %s", async (_label, agent) => {
    seed({ [KEY]: KEY_ACCOUNT });

    expect(await ask(chatOn(agent))).toEqual({ text: "Side answer." });
    expect(keysUsed()).toEqual(["key-paid"]);
  });
});
