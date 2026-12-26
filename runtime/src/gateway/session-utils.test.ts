import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import anthropicPlugin from "../../extensions/anthropic/index.js";
import ollamaPlugin from "../../extensions/ollama/index.js";
import { nameAgentsForTests, useAgentCardStoreForTests } from "../../test/helpers/agent-cards.js";
import { useBundledProviderPlugins } from "../../test/helpers/bundled-provider-plugins.js";
import { realCatalogue } from "../../test/helpers/models.js";
import { defaultAgentHarnessRow, setAgentHarness } from "../agents/agent-harness/store.js";
import type { ModelCatalogEntry } from "../agents/model-catalog.js";
import { addSubagentRunForTests, resetSubagentRegistryForTests } from "../agents/subagent-registry.js";
import {
  resetModelFallbackFixture,
  seedConnectedRoutingDefaultChain,
} from "../agents/test-helpers/model-fallback-config-fixture.js";
import { ANTIGRAVITY_HARNESS, CLAUDE_HARNESS, harnessOwnModelRef } from "../canon/harnesses/index.js";
import { clearConfigCache, writeConfigFile } from "../config/config.js";
import type { PlayerOneConfig } from "../config/config.js";
import { composeAgentsIntoConfig } from "../config/mutate.js";
import { saveSessionStore, type SessionEntry } from "../config/sessions.js";
import { setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { setAgentCardPicture } from "../flowdown/runtime/agent-card-picture.js";
import { ensureAgentCard } from "../flowdown/runtime/agent-card.js";
import { closePlayerOneDb } from "../player-one-db/database.js";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import { withEnv } from "../test-utils/env.js";
import {
  capArrayByJsonBytes,
  classifySessionKey,
  deriveSessionTitle,
  listAgentsForGateway,
  listSessionsFromStore,
  listSessionsFromStoreCooperatively,
  loadCombinedSessionStoreForGateway,
  loadSessionGroup,
  loadSessionGroupCooperatively,
  parseGroupKey,
  resolveSessionModelIdentityRef,
  resolveSessionModelRef,
  resolveSessionThinkingState,
} from "./session-utils.js";

// The cases connect their providers (the router keeps only connected providers' rows, #1000), and a
// connected provider's hooks are read from its plugin: through the loader that is a cold jiti transpile
// per extension (40-120 s). Hand the loader's provider snapshot the same plugins imported through vitest.
vi.mock("../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin, ollamaPlugin]);

function createModelDefaultsConfig(params: {
  primary: string;
  models?: Record<string, Record<string, never>>;
}): PlayerOneConfig {
  return {
    agents: {
      defaults: {
        model: { primary: params.primary },
        models: params.models,
      },
    },
  } as PlayerOneConfig;
}

function createLegacyRuntimeListConfig(models?: Record<string, Record<string, never>>): PlayerOneConfig {
  return createModelDefaultsConfig({
    primary: "google-gemini-cli/gemini-3-pro-preview",
    ...(models ? { models } : {}),
  });
}

function createLegacyRuntimeStore(model: string): Record<string, SessionEntry> {
  return {
    "agent:main:main": {
      sessionId: "sess-main",
      updatedAt: Date.now(),
      model,
    } as SessionEntry,
  };
}

describe("gateway session utils", () => {
  afterEach(() => {
    resetSubagentRegistryForTests({ persist: false });
  });

  test("capArrayByJsonBytes trims from the front", () => {
    const res = capArrayByJsonBytes(["a", "b", "c"], 10);
    expect(res.items).toEqual(["b", "c"]);
  });

  test("parseGroupKey handles group keys", () => {
    expect(parseGroupKey("discord:group:dev")).toEqual({
      channel: "discord",
      kind: "group",
      id: "dev",
    });
    expect(parseGroupKey("agent:ops:discord:group:dev")).toEqual({
      channel: "discord",
      kind: "group",
      id: "dev",
    });
    expect(parseGroupKey("foo:bar")).toBeNull();
  });

  test("classifySessionKey respects chat type + prefixes", () => {
    expect(classifySessionKey("global")).toBe("global");
    expect(classifySessionKey("unknown")).toBe("unknown");
    expect(classifySessionKey("discord:group:dev")).toBe("group");
    expect(classifySessionKey("main")).toBe("direct");
    const entry = { chatType: "group" } as SessionEntry;
    expect(classifySessionKey("main", entry)).toBe("group");
  });

  test("loadSessionGroup uses point reads and indexed relationship lookups", async () => {
    clearConfigCache();
    await withStateDirEnv("session-group-indexed-", async ({ stateDir }) => {
      const dbFile = path.join(stateDir, "sessions.db");
      const storePath = path.join(stateDir, "agents", "main", "sessions", "sessions.json");
      setSessionsDbPathForTests(dbFile);
      try {
        await writeConfigFile({
          session: {
            mainKey: "main",
            store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json"),
          },
          agents: { list: [{ id: "main", default: true }] },
        });
        clearConfigCache();

        const rootKey = "agent:main:group-root";
        const childKey = "agent:main:group-child";
        const grandchildKey = "agent:main:group-grandchild";
        const entries: Record<string, SessionEntry> = {
          [rootKey]: {
            sessionId: "root-session",
            updatedAt: 3,
          },
          [childKey]: {
            sessionId: "child-session",
            updatedAt: 2,
            spawnedBy: rootKey,
          },
          [grandchildKey]: {
            sessionId: "grandchild-session",
            updatedAt: 1,
            parentSessionKey: childKey,
            acp: {
              backend: "acpx",
              agent: "codex",
              runtimeSessionName: grandchildKey,
              mode: "persistent",
              state: "idle",
              lastActivityAt: 1,
              cwd: "/workspaces/base-dir",
              runtimeOptions: { cwd: "/workspaces/override-dir" },
              // The harness's own model id as the ACP runtime reported it (old tracker #852).
              currentModel: "harness-reported-model",
            },
          },
        };
        for (let index = 0; index < 300; index += 1) {
          entries[`agent:main:unrelated-${index}`] = {
            sessionId: `unrelated-${index}`,
            updatedAt: index,
          };
        }
        await saveSessionStore(storePath, entries);

        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
          const group = withEnv({ PLAYER_ONE_SESSION_READALL_DEBUG: "1" }, () => loadSessionGroup(childKey));

          expect(group).toMatchObject({
            rootKey,
            activeKey: childKey,
            members: [
              { key: rootKey, depth: 0, childKeys: [childKey] },
              { key: childKey, depth: 1, childKeys: [grandchildKey] },
              {
                key: grandchildKey,
                depth: 2,
                childKeys: [],
                // ACP runtime scalars ride the member row; the runtime-options
                // cwd override wins over the base session cwd (subtitle data).
                acp: {
                  agent: "codex",
                  mode: "persistent",
                  state: "idle",
                  cwd: "/workspaces/override-dir",
                  currentModel: "harness-reported-model",
                },
              },
            ],
          });
          expect(
            errorSpy.mock.calls.some((args) => args.some((value) => String(value).includes("[session-readall]"))),
          ).toBe(false);
        } finally {
          errorSpy.mockRestore();
        }
      } finally {
        setSessionsDbPathForTests(null);
        clearConfigCache();
      }
    });
  });

  test("loadSessionGroupCooperatively yields while traversing linked sessions", async () => {
    clearConfigCache();
    await withStateDirEnv("session-group-yielding-", async ({ stateDir }) => {
      const dbFile = path.join(stateDir, "sessions.db");
      const storePath = path.join(stateDir, "agents", "main", "sessions", "sessions.json");
      setSessionsDbPathForTests(dbFile);
      try {
        await writeConfigFile({
          session: {
            mainKey: "main",
            store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json"),
          },
          agents: { list: [{ id: "main", default: true }] },
        });
        clearConfigCache();

        const rootKey = "agent:main:yield-root";
        const childKey = "agent:main:yield-child";
        await saveSessionStore(storePath, {
          [rootKey]: { sessionId: "yield-root-session", updatedAt: 2 },
          [childKey]: {
            sessionId: "yield-child-session",
            updatedAt: 1,
            parentSessionKey: rootKey,
          },
        });

        let settled = false;
        const pending = loadSessionGroupCooperatively(childKey).then((group) => {
          settled = true;
          return group;
        });

        expect(settled).toBe(false);
        const group = await pending;
        expect(group?.members.map((member) => member.key)).toEqual([rootKey, childKey]);
      } finally {
        setSessionsDbPathForTests(null);
        clearConfigCache();
      }
    });
  });

  test("loadSessionGroupCooperatively builds the subagent run index once per walk instead of scanning per member", async () => {
    clearConfigCache();
    resetSubagentRegistryForTests();
    await withStateDirEnv("session-group-run-index-", async ({ stateDir }) => {
      const dbFile = path.join(stateDir, "sessions.db");
      const storePath = path.join(stateDir, "agents", "main", "sessions", "sessions.json");
      setSessionsDbPathForTests(dbFile);
      try {
        await writeConfigFile({
          session: {
            mainKey: "main",
            store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json"),
          },
          agents: { list: [{ id: "main", default: true }] },
        });
        clearConfigCache();

        const rootKey = "agent:main:group-root";
        const childA = "agent:main:subagent:child-a";
        const childB = "agent:main:subagent:child-b";
        const grandchild = "agent:main:subagent:grandchild";
        await saveSessionStore(storePath, {
          [rootKey]: { sessionId: "root-session", updatedAt: 4 },
          [childA]: { sessionId: "child-a-session", updatedAt: 3, spawnedBy: rootKey },
          [childB]: { sessionId: "child-b-session", updatedAt: 2 },
          [grandchild]: { sessionId: "grandchild-session", updatedAt: 1 },
        });

        addSubagentRunForTests({
          runId: "run-child-b",
          childSessionKey: childB,
          controllerSessionKey: rootKey,
          requesterSessionKey: rootKey,
          requesterDisplayKey: rootKey,
          task: "verify child B",
          cleanup: "keep",
          createdAt: 100,
          startedAt: 101,
        });
        addSubagentRunForTests({
          runId: "run-grandchild",
          childSessionKey: grandchild,
          controllerSessionKey: childB,
          requesterSessionKey: childB,
          requesterDisplayKey: childB,
          task: "verify grandchild",
          cleanup: "keep",
          createdAt: 200,
          startedAt: 201,
          endedAt: 250,
          outcome: { status: "ok" },
        });

        const registry = await import("../agents/subagent-registry.js");
        const bulkIndex = vi.spyOn(registry, "getSubagentRunRelationshipIndex");
        const perController = vi.spyOn(registry, "listSubagentRunsForController");
        const perChild = vi.spyOn(registry, "getSubagentRunByChildSessionKey");
        try {
          const group = await loadSessionGroupCooperatively(grandchild);
          expect(group?.rootKey).toBe(rootKey);
          expect(group?.activeKey).toBe(grandchild);
          expect(group?.members.map((member) => member.key).toSorted()).toEqual(
            [rootKey, childA, childB, grandchild].toSorted(),
          );
          expect(group?.members.find((member) => member.key === childB)).toMatchObject({
            parentKey: rootKey,
            task: "verify child B",
            status: "running",
          });
          expect(group?.members.find((member) => member.key === grandchild)).toMatchObject({
            parentKey: childB,
            task: "verify grandchild",
            status: "done",
          });
          expect(bulkIndex).toHaveBeenCalledTimes(1);
          expect(perController).not.toHaveBeenCalled();
          expect(perChild).not.toHaveBeenCalled();
        } finally {
          bulkIndex.mockRestore();
          perController.mockRestore();
          perChild.mockRestore();
        }
      } finally {
        resetSubagentRegistryForTests();
        setSessionsDbPathForTests(null);
        clearConfigCache();
      }
    });
  });

  test("listAgentsForGateway keeps explicit agents.list scope over disk-only agents (scope boundary)", async () => {
    await withStateDirEnv("player-one-agent-list-scope-", async ({ stateDir }) => {
      fs.mkdirSync(path.join(stateDir, "agents", "main"), { recursive: true });
      fs.mkdirSync(path.join(stateDir, "agents", "codex"), { recursive: true });

      const cfg = {
        session: { mainKey: "main" },
        agents: { list: [{ id: "main", default: true }] },
      } as PlayerOneConfig;

      const { agents } = listAgentsForGateway(cfg);
      expect(agents.map((agent) => agent.id)).toEqual(["main"]);
    });
  });

  test("listAgentsForGateway does not treat an agent directory as registration", async () => {
    await withStateDirEnv("player-one-agent-list-authority-", async ({ stateDir }) => {
      fs.mkdirSync(path.join(stateDir, "agents", "ghost"), {
        recursive: true,
      });

      const { agents } = listAgentsForGateway({} as PlayerOneConfig);

      expect(agents.map((agent) => agent.id)).toEqual(["main"]);
    });
  });
});

describe("resolveSessionModelRef", () => {
  afterEach(() => {
    resetModelFallbackFixture();
  });

  test("prefers runtime model/provider from session entry", () => {
    const cfg = createModelDefaultsConfig({
      primary: "anthropic/claude-opus-4-6",
    });

    const resolved = resolveSessionModelRef(cfg, {
      sessionId: "s1",
      updatedAt: Date.now(),
      modelProvider: "openai-codex",
      model: "gpt-5.4",
      modelOverride: "claude-opus-4-6",
      providerOverride: "anthropic",
    });

    expect(resolved).toEqual({ provider: "openai-codex", model: "gpt-5.4" });
  });

  test("preserves openrouter provider when model contains vendor prefix", () => {
    const cfg = createModelDefaultsConfig({
      primary: "openrouter/minimax/minimax-m2.7",
    });

    const resolved = resolveSessionModelRef(cfg, {
      sessionId: "s-or",
      updatedAt: Date.now(),
      modelProvider: "openrouter",
      model: "anthropic/claude-haiku-4.5",
    });

    expect(resolved).toEqual({
      provider: "openrouter",
      model: "anthropic/claude-haiku-4.5",
    });
  });

  test("falls back to override when runtime model is not recorded yet", () => {
    const cfg = createModelDefaultsConfig({
      primary: "anthropic/claude-opus-4-6",
    });

    const resolved = resolveSessionModelRef(cfg, {
      sessionId: "s2",
      updatedAt: Date.now(),
      modelOverride: "openai-codex/gpt-5.4",
    });

    expect(resolved).toEqual({ provider: "openai-codex", model: "gpt-5.4" });
  });

  // On a provider a unit test can route to: google-gemini-cli, which this test once named, does not route here.
  test("falls back to resolved provider for unprefixed legacy runtime model", () => {
    const cfg = createModelDefaultsConfig({
      primary: "openai/gpt-5.4",
    });
    // The default model chain lives in the DB-backed routing store now, not in
    // agents.defaults.model, so the config-only fixture above would silently
    // resolve to the platform default provider.
    seedConnectedRoutingDefaultChain(["openai/gpt-5.4"]);

    const resolved = resolveSessionModelRef(cfg, {
      sessionId: "legacy-session",
      updatedAt: Date.now(),
      model: "claude-sonnet-4-6",
      modelProvider: undefined,
    });

    expect(resolved).toEqual({
      provider: "openai",
      model: "claude-sonnet-4-6",
    });
  });

  test("preserves provider from slash-prefixed model when modelProvider is missing", () => {
    // When model string contains a provider prefix (e.g. "anthropic/claude-sonnet-4-6")
    // parseModelRef should extract it correctly even without modelProvider set.
    const cfg = createModelDefaultsConfig({
      primary: "google-gemini-cli/gemini-3-pro-preview",
    });

    const resolved = resolveSessionModelRef(cfg, {
      sessionId: "slash-model",
      updatedAt: Date.now(),
      model: "anthropic/claude-sonnet-4-6",
      modelProvider: undefined,
    });

    expect(resolved).toEqual({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
    });
  });
});

describe("resolveSessionThinkingState", () => {
  const catalog: ModelCatalogEntry[] = [
    {
      id: "gpt-5.6-terra",
      name: "GPT-5.6 Terra",
      provider: "openai-codex",
      effort: {
        levels: ["medium", "high", "xhigh", "max"],
        native: "medium",
        default: "high",
      },
    },
    {
      id: "gpt-5.6-sol",
      name: "GPT-5.6 Sol",
      provider: "openai-codex",
      effort: {
        levels: ["medium", "high", "xhigh", "max"],
        native: "medium",
        default: "high",
      },
    },
  ];
  const cfg = {
    agents: {
      defaults: {
        model: { primary: "openai-codex/gpt-5.6-terra" },
        models: {
          "openai-codex/gpt-5.6-terra": { params: { thinking: "max" } },
          "openai-codex/gpt-5.6-sol": { params: { thinking: "medium" } },
        },
      },
    },
  } as PlayerOneConfig;

  test("resolves the selected model's configured effort when no session override exists", () => {
    expect(
      resolveSessionThinkingState({
        cfg,
        entry: {
          sessionId: "sol-session",
          updatedAt: Date.now(),
          providerOverride: "openai-codex",
          modelOverride: "gpt-5.6-sol",
        },
        catalog,
      }),
    ).toMatchObject({
      level: "medium",
      isOverride: false,
      source: "model-default",
    });
  });

  test("preserves an explicit session effort override", () => {
    expect(
      resolveSessionThinkingState({
        cfg,
        entry: {
          sessionId: "override-session",
          updatedAt: Date.now(),
          providerOverride: "openai-codex",
          modelOverride: "gpt-5.6-sol",
          thinkingLevel: "max",
        },
        catalog,
      }),
    ).toMatchObject({ level: "max", isOverride: true, source: "session" });
  });

  test.each([
    ["set in the chat", undefined, { level: "low", isOverride: true, source: "session" }],
    ["seeded from its agent", true, { level: "low", isOverride: false, source: "agent-default" }],
  ])("reads a harness chat's effort from its own record: %s", (_name, fromAgent, expected) => {
    expect(
      resolveSessionThinkingState({
        cfg,
        entry: {
          sessionId: "harness-session",
          updatedAt: Date.now(),
          acp: {
            backend: "arc",
            agent: "claude",
            runtimeSessionName: "harness-session",
            mode: "persistent",
            state: "idle",
            lastActivityAt: 1,
            runtimeOptions: { backendExtras: { thought_level: "low" } },
            ...(fromAgent ? { effortFromAgentDefault: true as const } : {}),
          },
        },
        catalog,
      }),
    ).toEqual(expected);
  });
});

describe("resolveSessionThinkingState reads the route's chain entries", () => {
  // A chain entry's level (`provider/model[level]`) shows on the chip before it
  // runs: the state resolves the session's route the way the runner does and
  // looks the current model up in it. The chat's own level still wins.
  const catalog: ModelCatalogEntry[] = [
    { id: "echo-32k", name: "Echo 32k", provider: "player-one-dev-fake" },
    { id: "echo-64k", name: "Echo 64k", provider: "player-one-dev-fake" },
  ];

  afterEach(() => {
    resetModelFallbackFixture();
  });

  test("names the entry as the source and carries the route's map", () => {
    seedConnectedRoutingDefaultChain(["player-one-dev-fake/echo-32k[low]", "player-one-dev-fake/echo-64k[medium]"]);
    const state = resolveSessionThinkingState({
      cfg: {} as PlayerOneConfig,
      entry: {
        sessionId: "entry-session",
        updatedAt: Date.now(),
        providerOverride: "player-one-dev-fake",
        modelOverride: "echo-64k",
      },
      catalog,
      sessionKey: "agent:main:main",
    });
    expect(state).toMatchObject({
      level: "medium",
      isOverride: false,
      source: "entry",
    });
    expect(state.routeThinking).toEqual({
      "player-one-dev-fake/echo-32k": "low",
      "player-one-dev-fake/echo-64k": "medium",
    });
  });

  test("resolves an unrecorded, unpinned session against the route's model, not the agent default (#721)", () => {
    // The route sends this session to echo-64k, which has a per-model default.
    // Nothing is recorded on the session and nothing is pinned, so the model
    // the ladder is asked about must be the route's, as the runner's would be.
    seedConnectedRoutingDefaultChain(["player-one-dev-fake/echo-64k"]);
    const cfg = {
      agents: {
        defaults: {
          thinkingDefault: "low",
          models: {
            "player-one-dev-fake/echo-64k": { params: { thinking: "high" } },
          },
        },
      },
    } as PlayerOneConfig;
    expect(
      resolveSessionThinkingState({
        cfg,
        entry: { sessionId: "fresh-session", updatedAt: Date.now() },
        catalog,
        sessionKey: "agent:main:main",
      }),
    ).toMatchObject({
      level: "high",
      isOverride: false,
      source: "model-default",
    });
    // Control: a pin still outranks the route, and lands on the global default
    // because the pinned model has no per-model default.
    expect(
      resolveSessionThinkingState({
        cfg,
        entry: {
          sessionId: "pinned-session",
          updatedAt: Date.now(),
          providerOverride: "player-one-dev-fake",
          modelOverride: "echo-32k",
        },
        catalog,
        sessionKey: "agent:main:main",
      }),
    ).toMatchObject({
      level: "low",
      isOverride: false,
      source: "global-default",
    });
  });

  test("keeps the chat's own level above the entry", () => {
    seedConnectedRoutingDefaultChain(["player-one-dev-fake/echo-32k[low]"]);
    const state = resolveSessionThinkingState({
      cfg: {} as PlayerOneConfig,
      entry: {
        sessionId: "own-level-session",
        updatedAt: Date.now(),
        providerOverride: "player-one-dev-fake",
        modelOverride: "echo-32k",
        thinkingLevel: "high",
      },
      catalog,
      sessionKey: "agent:main:main",
    });
    expect(state).toMatchObject({
      level: "high",
      isOverride: true,
      source: "session",
    });
  });
});

describe("resolveSessionModelIdentityRef", () => {
  const resolveLegacyIdentityRef = (cfg: PlayerOneConfig, modelProvider?: string) =>
    resolveSessionModelIdentityRef(cfg, {
      sessionId: "legacy-session",
      updatedAt: Date.now(),
      model: "claude-sonnet-4-6",
      modelProvider,
    });

  test("does not inherit default provider for unprefixed legacy runtime model", () => {
    const cfg = createModelDefaultsConfig({
      primary: "google-gemini-cli/gemini-3-pro-preview",
    });

    const resolved = resolveLegacyIdentityRef(cfg);

    expect(resolved).toEqual({ model: "claude-sonnet-4-6" });
  });

  test("infers provider from configured model allowlist when unambiguous", () => {
    const cfg = createModelDefaultsConfig({
      primary: "google-gemini-cli/gemini-3-pro-preview",
      models: {
        "anthropic/claude-sonnet-4-6": {},
      },
    });

    const resolved = resolveLegacyIdentityRef(cfg);

    expect(resolved).toEqual({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
    });
  });

  test("keeps provider unknown when configured models are ambiguous", () => {
    const cfg = createModelDefaultsConfig({
      primary: "google-gemini-cli/gemini-3-pro-preview",
      models: {
        "anthropic/claude-sonnet-4-6": {},
        "minimax/claude-sonnet-4-6": {},
      },
    });

    const resolved = resolveLegacyIdentityRef(cfg);

    expect(resolved).toEqual({ model: "claude-sonnet-4-6" });
  });

  test("preserves provider from slash-prefixed runtime model", () => {
    const cfg = createModelDefaultsConfig({
      primary: "google-gemini-cli/gemini-3-pro-preview",
    });

    const resolved = resolveSessionModelIdentityRef(cfg, {
      sessionId: "slash-model",
      updatedAt: Date.now(),
      model: "anthropic/claude-sonnet-4-6",
      modelProvider: undefined,
    });

    expect(resolved).toEqual({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
    });
  });

  test("infers wrapper provider for slash-prefixed runtime model when allowlist match is unique", () => {
    const cfg = createModelDefaultsConfig({
      primary: "google-gemini-cli/gemini-3-pro-preview",
      models: {
        "vercel-ai-gateway/anthropic/claude-sonnet-4-6": {},
      },
    });

    const resolved = resolveSessionModelIdentityRef(cfg, {
      sessionId: "slash-model",
      updatedAt: Date.now(),
      model: "anthropic/claude-sonnet-4-6",
      modelProvider: undefined,
    });

    expect(resolved).toEqual({
      provider: "vercel-ai-gateway",
      model: "anthropic/claude-sonnet-4-6",
    });
  });
});

describe("the sessions list names a harness chat's own model (T-6c1d8e2f9a47)", () => {
  // On mai two Antigravity chats a `teammate` start set to a Gemini model were listed as the instance default: a start
  // writes the model on the ACP meta only, and the row read the route default when `model` and the pin were empty.
  // Reopened 14 Dec: unpinned running Antigravity chats had no `acp.currentModel` until turn end, so they fell through
  // to the instance default (claude-opus-5-5) while every transcript row ran gemini-4-neon; and pinned chats whose
  // turns ran another model need both the actual latest-turn model and the differing requested model surfaced.
  const cfg = createModelDefaultsConfig({ primary: "anthropic/claude-sonnet-5-5" });
  const ref = harnessOwnModelRef(ANTIGRAVITY_HARNESS, "gemini-9-unlisted");
  const key = "agent:agy:acp:b338";
  const store: Record<string, SessionEntry> = {
    [key]: {
      sessionId: "sess-agy",
      updatedAt: Date.now(),
      acp: {
        backend: "arc",
        agent: ANTIGRAVITY_HARNESS.id,
        runtimeSessionName: "arc:v1:test",
        mode: "persistent",
        state: "running",
        lastActivityAt: 0,
        runtimeOptions: { model: ref },
      },
    } as SessionEntry,
  };

  test("lists the model the start set, with no catalogue row for it, never the route default", () => {
    const row = listSessionsFromStore({ cfg, storePath: "/tmp/sessions.json", store, opts: {} }).sessions.find(
      (session) => session.key === key,
    );
    expect(`${row?.modelProvider}/${row?.model}`).toBe(ref);
    expect(row?.requestedModel).toBeUndefined();
  });

  test("lists the latest turn's actual transcript model for a running unpinned Antigravity session, never the route default", () => {
    seedConnectedRoutingDefaultChain(["anthropic/claude-opus-5-5"]);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-agy-running-"));
    const storePath = path.join(tmpDir, "sessions.json");
    const sessionId = "sess-agy-running";
    const runningKey = "agent:agy:acp:running-1";
    fs.writeFileSync(
      path.join(tmpDir, `${sessionId}.jsonl`),
      [
        JSON.stringify({ type: "session", version: 3, id: sessionId }),
        JSON.stringify({
          type: "message",
          message: {
            role: "assistant",
            provider: "antigravity",
            model: "gemini-4-neon",
            usage: { input: 0, output: 0 },
          },
        }),
      ].join("\n"),
      "utf-8",
    );
    try {
      const runningCfg = createModelDefaultsConfig({ primary: "anthropic/claude-opus-5-5" });
      const row = listSessionsFromStore({
        cfg: runningCfg,
        storePath,
        store: {
          [runningKey]: {
            sessionId,
            updatedAt: Date.now(),
            acp: {
              backend: "arc",
              agent: ANTIGRAVITY_HARNESS.id,
              runtimeSessionName: "arc:v1:test",
              mode: "persistent",
              state: "running",
              lastActivityAt: 0,
            },
          } as SessionEntry,
        },
        opts: {},
      }).sessions.find((session) => session.key === runningKey);
      expect(row?.modelProvider).toBe("antigravity");
      expect(row?.model).toBe("gemini-4-neon");
      expect(row?.requestedModel).toBeUndefined();
    } finally {
      resetModelFallbackFixture();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("lists the latest turn's model when turns switched models, even if acp.currentModel is stale", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-agy-multiturn-"));
    const storePath = path.join(tmpDir, "sessions.json");
    const sessionId = "sess-agy-multiturn";
    const multiKey = "agent:agy:acp:multi";
    fs.writeFileSync(
      path.join(tmpDir, `${sessionId}.jsonl`),
      [
        JSON.stringify({ type: "session", version: 3, id: sessionId }),
        JSON.stringify({
          type: "message",
          message: { role: "assistant", provider: "antigravity", model: "claude-opus-5-5" },
        }),
        JSON.stringify({
          type: "message",
          message: { role: "assistant", provider: "antigravity", model: "gemini-4-neon" },
        }),
      ].join("\n"),
      "utf-8",
    );
    try {
      const row = listSessionsFromStore({
        cfg,
        storePath,
        store: {
          [multiKey]: {
            sessionId,
            updatedAt: Date.now(),
            acp: {
              backend: "arc",
              agent: ANTIGRAVITY_HARNESS.id,
              runtimeSessionName: "arc:v1:test",
              mode: "persistent",
              state: "idle",
              lastActivityAt: 0,
              currentModel: "claude-opus-5-5",
            },
          } as SessionEntry,
        },
        opts: {},
      }).sessions.find((session) => session.key === multiKey);
      expect(row?.modelProvider).toBe("antigravity");
      expect(row?.model).toBe("gemini-4-neon");
      expect(row?.requestedModel).toBeUndefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("lists what ran and surfaces requestedModel when a pin differs from the actual turn model", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-agy-pin-diff-"));
    const storePath = path.join(tmpDir, "sessions.json");
    const sessionId = "sess-agy-pin-diff";
    const pinnedKey = "agent:agy:acp:pinned-diff";
    const matchingKey = "agent:agy:acp:pinned-same";
    const matchingSessionId = "sess-agy-pin-same";
    const requestedOpus = harnessOwnModelRef(ANTIGRAVITY_HARNESS, "claude-opus-5-5");
    const requestedNeon = harnessOwnModelRef(ANTIGRAVITY_HARNESS, "gemini-4-neon");
    fs.writeFileSync(
      path.join(tmpDir, `${sessionId}.jsonl`),
      [
        JSON.stringify({ type: "session", version: 3, id: sessionId }),
        JSON.stringify({
          type: "message",
          message: { role: "assistant", provider: "antigravity", model: "gemini-4-neon" },
        }),
      ].join("\n"),
      "utf-8",
    );
    fs.writeFileSync(
      path.join(tmpDir, `${matchingSessionId}.jsonl`),
      [
        JSON.stringify({ type: "session", version: 3, id: matchingSessionId }),
        JSON.stringify({
          type: "message",
          message: { role: "assistant", provider: "antigravity", model: "gemini-4-neon" },
        }),
      ].join("\n"),
      "utf-8",
    );
    try {
      const result = listSessionsFromStore({
        cfg,
        storePath,
        store: {
          [pinnedKey]: {
            sessionId,
            updatedAt: Date.now(),
            providerOverride: "antigravity",
            modelOverride: "claude-opus-5-5",
            acp: {
              backend: "arc",
              agent: ANTIGRAVITY_HARNESS.id,
              runtimeSessionName: "arc:v1:test",
              mode: "persistent",
              state: "running",
              lastActivityAt: 0,
              runtimeOptions: { model: requestedOpus },
            },
          } as SessionEntry,
          [matchingKey]: {
            sessionId: matchingSessionId,
            updatedAt: Date.now(),
            providerOverride: "antigravity",
            modelOverride: "gemini-4-neon",
            acp: {
              backend: "arc",
              agent: ANTIGRAVITY_HARNESS.id,
              runtimeSessionName: "arc:v1:test",
              mode: "persistent",
              state: "running",
              lastActivityAt: 0,
              runtimeOptions: { model: requestedNeon },
            },
          } as SessionEntry,
        },
        opts: {},
      });
      const diffRow = result.sessions.find((session) => session.key === pinnedKey);
      expect(diffRow?.modelProvider).toBe("antigravity");
      expect(diffRow?.model).toBe("gemini-4-neon");
      expect(diffRow?.requestedModel).toBe(requestedOpus);

      const sameRow = result.sessions.find((session) => session.key === matchingKey);
      expect(sameRow?.modelProvider).toBe("antigravity");
      expect(sameRow?.model).toBe("gemini-4-neon");
      expect(sameRow?.requestedModel).toBeUndefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("lists the harness default rather than the instance route default for an unpinned Antigravity session before its first turn", async () => {
    // The route default comes from the routing store, not the config: seeded so a fallthrough shows up red.
    seedConnectedRoutingDefaultChain(["anthropic/claude-opus-5-5"]);
    closePlayerOneDb();
    try {
      await setAgentHarness(defaultAgentHarnessRow("agy-pc-d2", ANTIGRAVITY_HARNESS.id));
      const emptyKey = "agent:agy-pc-d2:acp:brand-new";
      const missingAcpKey = "agent:agy-pc-d2:acp:missing-meta";
      const claudeKey = "agent:claude:acp:brand-new";
      const result = listSessionsFromStore({
        cfg: createModelDefaultsConfig({ primary: "anthropic/claude-opus-5-5" }),
        storePath: "/tmp/nonexistent-sessions.json",
        store: {
          [emptyKey]: {
            sessionId: "sess-agy-empty",
            updatedAt: Date.now(),
            acp: {
              backend: "arc",
              agent: ANTIGRAVITY_HARNESS.id,
              runtimeSessionName: "arc:v1:test",
              mode: "persistent",
              state: "running",
              lastActivityAt: 0,
            },
          } as SessionEntry,
          [missingAcpKey]: {
            sessionId: "sess-agy-dead",
            updatedAt: Date.now(),
          } as SessionEntry,
          [claudeKey]: {
            sessionId: "sess-claude-empty",
            updatedAt: Date.now(),
            acp: {
              backend: "arc",
              agent: CLAUDE_HARNESS.id,
              runtimeSessionName: "arc:v1:claude",
              mode: "persistent",
              state: "running",
              lastActivityAt: 0,
            },
          } as SessionEntry,
        },
        opts: {},
      });

      const agyRow = result.sessions.find((session) => session.key === emptyKey);
      expect(agyRow?.modelProvider).toBe("antigravity");
      expect(agyRow?.model).toBe("gemini-4-neon");
      expect(agyRow?.requestedModel).toBeUndefined();

      // Even an `:acp:` row lacking `entry.acp` never falls through to the gateway's chat default.
      const deadAgyRow = result.sessions.find((session) => session.key === missingAcpKey);
      expect(deadAgyRow?.modelProvider).toBe("antigravity");
      expect(deadAgyRow?.model).toBe("gemini-4-neon");

      // A non-own-sign-in harness with no configured default lists no model rather than the gateway default.
      const claudeRow = result.sessions.find((session) => session.key === claudeKey);
      expect(claudeRow?.modelProvider).toBeUndefined();
      expect(claudeRow?.model).toBeUndefined();
    } finally {
      closePlayerOneDb();
      resetModelFallbackFixture();
    }
  });

  test("surfaces requestedModel on an embedded session when its pin differs from the model that ran", () => {
    const embeddedKey = "agent:main:subagent:failover";
    const row = listSessionsFromStore({
      cfg,
      storePath: "/tmp/nonexistent-sessions.json",
      store: {
        [embeddedKey]: {
          sessionId: "sess-failover",
          updatedAt: Date.now(),
          modelProvider: "anthropic",
          model: "claude-sonnet-5-5",
          providerOverride: "anthropic",
          modelOverride: "claude-opus-5-5",
        } as SessionEntry,
      },
      opts: {},
    }).sessions.find((session) => session.key === embeddedKey);
    expect(row?.modelProvider).toBe("anthropic");
    expect(row?.model).toBe("claude-sonnet-5-5");
    expect(row?.requestedModel).toBe("anthropic/claude-opus-5-5");
  });
});

describe("the sessions list names no route default for a coding harness's own subagent (A-1127)", () => {
  // On mai an Antigravity CLI subagent on its research role (not `self`) was listed on the instance default, Claude
  // Sonnet 5.5: its row has no model, and the reader fell through to the agent's route.
  const cfg = createModelDefaultsConfig({ primary: "anthropic/claude-sonnet-5-5" });
  const parentKey = "agent:agy:acp:98901e1e";
  const helper = (key: string, model?: { modelProvider: string; model: string }): SessionEntry => ({
    sessionId: `sess-${key}`,
    updatedAt: Date.now(),
    spawnedBy: parentKey,
    harnessSubagent: { harness: ANTIGRAVITY_HARNESS.id, parentSessionKey: parentKey },
    status: "done",
    ...model,
  });
  const ownRef = harnessOwnModelRef(ANTIGRAVITY_HARNESS, "gemini-4-neon");
  const slash = ownRef.indexOf("/");
  const store: Record<string, SessionEntry> = {
    "agent:agy:subagent:harness-research": helper("research"),
    "agent:agy:subagent:harness-self": helper("self", {
      modelProvider: ownRef.slice(0, slash),
      model: ownRef.slice(slash + 1),
    }),
    "agent:agy:main": { sessionId: "sess-main", updatedAt: Date.now() },
  };
  // The route default comes from the routing store, not the config: seeded, so that a row falling through to it shows.
  beforeEach(() => {
    seedConnectedRoutingDefaultChain(["anthropic/claude-sonnet-5-5"]);
  });
  afterEach(() => {
    resetModelFallbackFixture();
  });
  const rowOf = (key: string) =>
    listSessionsFromStore({ cfg, storePath: "/tmp/sessions.json", store, opts: {} }).sessions.find(
      (row) => row.key === key,
    );

  test("a subagent with no recorded model lists none, never the route default", () => {
    const row = rowOf("agent:agy:subagent:harness-research");
    expect(row).toBeDefined();
    expect(row?.model).toBeUndefined();
    expect(row?.modelProvider).toBeUndefined();
  });

  test("a subagent on its parent's model (`self`) lists that model", () => {
    const row = rowOf("agent:agy:subagent:harness-self");
    expect(`${row?.modelProvider}/${row?.model}`).toBe(ownRef);
  });

  test("an ordinary session with no model still lists the route default", () => {
    const row = rowOf("agent:agy:main");
    expect(`${row?.modelProvider}/${row?.model}`).toBe("anthropic/claude-sonnet-5-5");
  });
});

describe("deriveSessionTitle", () => {
  test("returns undefined for undefined entry", () => {
    expect(deriveSessionTitle(undefined)).toBeUndefined();
  });

  test("prefers displayName when set", () => {
    const entry = {
      sessionId: "abc123",
      updatedAt: Date.now(),
      displayName: "My Custom Session",
      subject: "Group Chat",
    } as SessionEntry;
    expect(deriveSessionTitle(entry)).toBe("My Custom Session");
  });

  test("falls back to subject when displayName is missing", () => {
    const entry = {
      sessionId: "abc123",
      updatedAt: Date.now(),
      subject: "Dev Team Chat",
    } as SessionEntry;
    expect(deriveSessionTitle(entry)).toBe("Dev Team Chat");
  });

  test("uses first user message when displayName and subject missing", () => {
    const entry = {
      sessionId: "abc123",
      updatedAt: Date.now(),
    } as SessionEntry;
    expect(deriveSessionTitle(entry, "Hello, how are you?")).toBe("Hello, how are you?");
  });

  test("truncates long first user message to 60 chars with ellipsis", () => {
    const entry = {
      sessionId: "abc123",
      updatedAt: Date.now(),
    } as SessionEntry;
    const longMsg = "This is a very long message that exceeds sixty characters and should be truncated appropriately";
    const result = deriveSessionTitle(entry, longMsg);
    expect(result).toBeDefined();
    expect(result!.length).toBeLessThanOrEqual(60);
    expect(result!.endsWith("…")).toBe(true);
  });

  test("truncates at word boundary when possible", () => {
    const entry = {
      sessionId: "abc123",
      updatedAt: Date.now(),
    } as SessionEntry;
    const longMsg = "This message has many words and should be truncated at a word boundary nicely";
    const result = deriveSessionTitle(entry, longMsg);
    expect(result).toBeDefined();
    expect(result!.endsWith("…")).toBe(true);
    expect(result!.includes("  ")).toBe(false);
  });

  test("falls back to sessionId prefix with date", () => {
    const entry = {
      sessionId: "abcd1234-5678-90ef-ghij-klmnopqrstuv",
      updatedAt: new Date("2024-03-15T10:30:00Z").getTime(),
    } as SessionEntry;
    const result = deriveSessionTitle(entry);
    expect(result).toBe("abcd1234 (2024-03-15)");
  });

  test("falls back to sessionId prefix without date when updatedAt missing", () => {
    const entry = {
      sessionId: "abcd1234-5678-90ef-ghij-klmnopqrstuv",
      updatedAt: 0,
    } as SessionEntry;
    const result = deriveSessionTitle(entry);
    expect(result).toBe("abcd1234");
  });

  test("trims whitespace from displayName", () => {
    const entry = {
      sessionId: "abc123",
      updatedAt: Date.now(),
      displayName: "  Padded Name  ",
    } as SessionEntry;
    expect(deriveSessionTitle(entry)).toBe("Padded Name");
  });

  test("ignores empty displayName and falls through", () => {
    const entry = {
      sessionId: "abc123",
      updatedAt: Date.now(),
      displayName: "   ",
      subject: "Actual Subject",
    } as SessionEntry;
    expect(deriveSessionTitle(entry)).toBe("Actual Subject");
  });
});

describe("listSessionsFromStore search", () => {
  const baseCfg = {
    session: { mainKey: "main" },
    agents: { list: [{ id: "main", default: true }] },
  } as PlayerOneConfig;

  const makeStore = (): Record<string, SessionEntry> => ({
    "agent:main:work-project": {
      sessionId: "sess-work-1",
      updatedAt: Date.now(),
      displayName: "Work Project Alpha",
      label: "work",
    } as SessionEntry,
    "agent:main:personal-chat": {
      sessionId: "sess-personal-1",
      updatedAt: Date.now() - 1000,
      displayName: "Personal Chat",
      subject: "Family Reunion Planning",
    } as SessionEntry,
    "agent:main:discord:group:dev-team": {
      sessionId: "sess-discord-1",
      updatedAt: Date.now() - 2000,
      label: "discord",
      subject: "Dev Team Discussion",
    } as SessionEntry,
  });

  test("returns all sessions when search is empty or missing", () => {
    const cases = [{ opts: { search: "" } }, { opts: {} }] as const;
    for (const testCase of cases) {
      const result = listSessionsFromStore({
        cfg: baseCfg,
        storePath: "/tmp/sessions.json",
        store: makeStore(),
        opts: testCase.opts,
      });
      expect(result.sessions).toHaveLength(3);
    }
  });

  test("filters sessions across display metadata and key fields", () => {
    const cases = [
      { search: "WORK PROJECT", expectedKey: "agent:main:work-project" },
      { search: "reunion", expectedKey: "agent:main:personal-chat" },
      { search: "discord", expectedKey: "agent:main:discord:group:dev-team" },
      { search: "sess-personal", expectedKey: "agent:main:personal-chat" },
      { search: "dev-team", expectedKey: "agent:main:discord:group:dev-team" },
      { search: "alpha", expectedKey: "agent:main:work-project" },
      { search: "  personal  ", expectedKey: "agent:main:personal-chat" },
      { search: "nonexistent-term", expectedKey: undefined },
    ] as const;

    for (const testCase of cases) {
      const result = listSessionsFromStore({
        cfg: baseCfg,
        storePath: "/tmp/sessions.json",
        store: makeStore(),
        opts: { search: testCase.search },
      });
      if (!testCase.expectedKey) {
        expect(result.sessions).toHaveLength(0);
        continue;
      }
      expect(result.sessions).toHaveLength(1);
      expect(result.sessions[0].key).toBe(testCase.expectedKey);
    }
  });

  test("hides cron run alias session keys from sessions list", () => {
    const now = Date.now();
    const store: Record<string, SessionEntry> = {
      "agent:main:cron:job-1": {
        sessionId: "run-abc",
        updatedAt: now,
        label: "Cron: job-1",
      } as SessionEntry,
      "agent:main:cron:job-1:run:run-abc": {
        sessionId: "run-abc",
        updatedAt: now,
        label: "Cron: job-1",
      } as SessionEntry,
    };

    const result = listSessionsFromStore({
      cfg: baseCfg,
      storePath: "/tmp/sessions.json",
      store,
      opts: {},
    });

    expect(result.sessions.map((session) => session.key)).toEqual(["agent:main:cron:job-1"]);
  });

  test.each([
    {
      name: "does not guess provider for legacy runtime model without modelProvider",
      cfg: createLegacyRuntimeListConfig(),
      runtimeModel: "claude-sonnet-4-6",
      expectedProvider: undefined,
    },
    {
      name: "infers provider for legacy runtime model when allowlist match is unique",
      cfg: createLegacyRuntimeListConfig({ "anthropic/claude-sonnet-4-6": {} }),
      runtimeModel: "claude-sonnet-4-6",
      expectedProvider: "anthropic",
    },
    {
      name: "infers wrapper provider for slash-prefixed legacy runtime model when allowlist match is unique",
      cfg: createLegacyRuntimeListConfig({
        "vercel-ai-gateway/anthropic/claude-sonnet-4-6": {},
      }),
      runtimeModel: "anthropic/claude-sonnet-4-6",
      expectedProvider: "vercel-ai-gateway",
    },
  ])("$name", ({ cfg, runtimeModel, expectedProvider }) => {
    const result = listSessionsFromStore({
      cfg,
      storePath: "/tmp/sessions.json",
      store: createLegacyRuntimeStore(runtimeModel),
      opts: {},
    });

    expect(result.sessions[0]?.modelProvider).toBe(expectedProvider);
    expect(result.sessions[0]?.model).toBe(runtimeModel);
  });

  test("exposes unknown totals when freshness is stale or missing", () => {
    const now = Date.now();
    const store: Record<string, SessionEntry> = {
      "agent:main:fresh": {
        sessionId: "sess-fresh",
        updatedAt: now,
        totalTokens: 1200,
        totalTokensFresh: true,
      } as SessionEntry,
      "agent:main:stale": {
        sessionId: "sess-stale",
        updatedAt: now - 1000,
        totalTokens: 2200,
        totalTokensFresh: false,
      } as SessionEntry,
      "agent:main:missing": {
        sessionId: "sess-missing",
        updatedAt: now - 2000,
        inputTokens: 100,
        outputTokens: 200,
      } as SessionEntry,
    };

    const result = listSessionsFromStore({
      cfg: baseCfg,
      storePath: "/tmp/sessions.json",
      store,
      opts: {},
    });

    const fresh = result.sessions.find((row) => row.key === "agent:main:fresh");
    const stale = result.sessions.find((row) => row.key === "agent:main:stale");
    const missing = result.sessions.find((row) => row.key === "agent:main:missing");
    expect(fresh?.totalTokens).toBe(1200);
    expect(fresh?.totalTokensFresh).toBe(true);
    expect(stale?.totalTokens).toBeUndefined();
    expect(stale?.totalTokensFresh).toBe(false);
    expect(missing?.totalTokens).toBeUndefined();
    expect(missing?.totalTokensFresh).toBe(false);
  });

  test("estimates a session whose last run an account on a plan served at zero", () => {
    // The fixture's priced provider with the plan switch, priced in config.
    const cfg = {
      session: { mainKey: "main" },
      agents: { list: [{ id: "main", default: true }] },
      models: {
        providers: {
          "player-one-fixture-l5-plan": {
            models: [
              {
                id: "plan-priced",
                label: "Fixture Plan Priced",
                baseUrl: "https://fixture.invalid/v1",
                cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 },
              },
            ],
          },
        },
      },
    } as unknown as PlayerOneConfig;
    const row = (usageAccountPlan: true | undefined) =>
      listSessionsFromStore({
        cfg,
        storePath: "/tmp/sessions.json",
        store: {
          "agent:main:main": {
            sessionId: "sess-main",
            updatedAt: Date.now(),
            modelProvider: "player-one-fixture-l5-plan",
            model: "plan-priced",
            inputTokens: 100_000,
            outputTokens: 10_000,
            usageModelProvider: "player-one-fixture-l5-plan",
            usageModel: "plan-priced",
            usageAccountPlan,
          } as SessionEntry,
        },
        opts: {},
      }).sessions[0];

    expect(row(true)?.estimatedCostUsd).toBe(0);
    expect(row(undefined)?.estimatedCostUsd).toBeCloseTo(0.45, 8);
  });

  test("includes estimated session cost when model pricing is configured", () => {
    const cfg = {
      session: { mainKey: "main" },
      agents: { list: [{ id: "main", default: true }] },
      models: {
        providers: {
          openai: {
            models: [
              {
                id: "gpt-5.4",
                label: "GPT 5.4",
                baseUrl: "https://api.openai.com/v1",
                cost: {
                  input: 1.25,
                  output: 10,
                  cacheRead: 0.125,
                  cacheWrite: 0.5,
                },
              },
            ],
          },
        },
      },
    } as unknown as PlayerOneConfig;
    const result = listSessionsFromStore({
      cfg,
      storePath: "/tmp/sessions.json",
      store: {
        "agent:main:main": {
          sessionId: "sess-main",
          updatedAt: Date.now(),
          modelProvider: "openai",
          model: "gpt-5.4",
          inputTokens: 2_000,
          outputTokens: 500,
          cacheRead: 1_000,
          cacheWrite: 200,
        } as SessionEntry,
      },
      opts: {},
    });

    expect(result.sessions[0]?.estimatedCostUsd).toBeCloseTo(0.007725, 8);
  });

  test("prefers persisted estimated session cost from the store", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-session-utils-store-cost-"));
    const storePath = path.join(tmpDir, "sessions.json");
    fs.writeFileSync(
      path.join(tmpDir, "sess-main.jsonl"),
      [
        JSON.stringify({ type: "session", version: 1, id: "sess-main" }),
        JSON.stringify({
          message: {
            role: "assistant",
            provider: "anthropic",
            model: "claude-sonnet-4-6",
            usage: {
              input: 2_000,
              output: 500,
              cacheRead: 1_200,
              cost: { total: 0.007725 },
            },
          },
        }),
      ].join("\n"),
      "utf-8",
    );

    try {
      const result = listSessionsFromStore({
        cfg: baseCfg,
        storePath,
        store: {
          "agent:main:main": {
            sessionId: "sess-main",
            updatedAt: Date.now(),
            modelProvider: "anthropic",
            model: "claude-sonnet-4-6",
            estimatedCostUsd: 0.1234,
            totalTokens: 0,
            totalTokensFresh: false,
          } as SessionEntry,
        },
        opts: {},
      });

      expect(result.sessions[0]?.estimatedCostUsd).toBe(0.1234);
      expect(result.sessions[0]?.totalTokens).toBe(3_200);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("keeps zero estimated session cost when configured model pricing resolves to free", () => {
    const cfg = {
      session: { mainKey: "main" },
      agents: { list: [{ id: "main", default: true }] },
      models: {
        providers: {
          "openai-codex": {
            models: [
              {
                id: "gpt-5.3-codex-spark",
                label: "GPT 5.3 Codex Spark",
                baseUrl: "https://api.openai.com/v1",
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              },
            ],
          },
        },
      },
    } as unknown as PlayerOneConfig;
    const result = listSessionsFromStore({
      cfg,
      storePath: "/tmp/sessions.json",
      store: {
        "agent:main:main": {
          sessionId: "sess-main",
          updatedAt: Date.now(),
          modelProvider: "openai-codex",
          model: "gpt-5.3-codex-spark",
          inputTokens: 5_107,
          outputTokens: 1_827,
          cacheRead: 1_536,
          cacheWrite: 0,
        } as SessionEntry,
      },
      opts: {},
    });

    expect(result.sessions[0]?.estimatedCostUsd).toBe(0);
  });

  test("falls back to transcript usage for totalTokens and zero estimatedCostUsd", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-session-utils-zero-cost-"));
    const storePath = path.join(tmpDir, "sessions.json");
    fs.writeFileSync(
      path.join(tmpDir, "sess-main.jsonl"),
      [
        JSON.stringify({ type: "session", version: 1, id: "sess-main" }),
        JSON.stringify({
          message: {
            role: "assistant",
            provider: "openai-codex",
            model: "gpt-5.3-codex-spark",
            usage: {
              input: 5_107,
              output: 1_827,
              cacheRead: 1_536,
              cost: { total: 0 },
            },
          },
        }),
      ].join("\n"),
      "utf-8",
    );

    try {
      const result = listSessionsFromStore({
        cfg: baseCfg,
        storePath,
        store: {
          "agent:main:main": {
            sessionId: "sess-main",
            updatedAt: Date.now(),
            modelProvider: "openai-codex",
            model: "gpt-5.3-codex-spark",
            totalTokens: 0,
            totalTokensFresh: false,
            inputTokens: 0,
            outputTokens: 0,
            cacheRead: 0,
            cacheWrite: 0,
          } as SessionEntry,
        },
        opts: {},
      });

      expect(result.sessions[0]?.totalTokens).toBe(6_643);
      expect(result.sessions[0]?.totalTokensFresh).toBe(true);
      expect(result.sessions[0]?.estimatedCostUsd).toBe(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("falls back to transcript usage for totalTokens and estimatedCostUsd, and derives contextTokens from the resolved model", () => {
    // A curated row, found by what it is: its window comes from the catalogue.
    const row = realCatalogue.where(
      "an anthropic row with a 1M window",
      (candidate) => candidate.provider === "anthropic" && (candidate.contextWindow ?? 0) >= 1_000_000,
    );
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-session-utils-"));
    const storePath = path.join(tmpDir, "sessions.json");
    const cfg = {
      session: { mainKey: "main" },
      agents: {
        list: [{ id: "main", default: true }],
        defaults: {
          models: {
            [row.ref]: {},
          },
        },
      },
    } as unknown as PlayerOneConfig;
    fs.writeFileSync(
      path.join(tmpDir, "sess-main.jsonl"),
      [
        JSON.stringify({ type: "session", version: 1, id: "sess-main" }),
        JSON.stringify({
          message: {
            role: "assistant",
            provider: "anthropic",
            model: row.id,
            usage: {
              input: 2_000,
              output: 500,
              cacheRead: 1_200,
              cost: { total: 0.007725 },
            },
          },
        }),
      ].join("\n"),
      "utf-8",
    );

    try {
      const result = listSessionsFromStore({
        cfg,
        storePath,
        store: {
          "agent:main:main": {
            sessionId: "sess-main",
            updatedAt: Date.now(),
            modelProvider: "anthropic",
            model: row.id,
            totalTokens: 0,
            totalTokensFresh: false,
            inputTokens: 0,
            outputTokens: 0,
            cacheRead: 0,
            cacheWrite: 0,
          } as SessionEntry,
        },
        opts: {},
      });

      expect(result.sessions[0]?.totalTokens).toBe(3_200);
      expect(result.sessions[0]?.totalTokensFresh).toBe(true);
      expect(result.sessions[0]?.contextTokens).toBe(row.row.contextWindow);
      expect(result.sessions[0]?.estimatedCostUsd).toBeCloseTo(0.007725, 8);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("uses subagent run model immediately for child sessions while transcript usage fills live totals", () => {
    // A current Claude row with a 1M window, found by what it is; its window is the catalogue's.
    const row = realCatalogue.where(
      "an anthropic row with a 1M window",
      (candidate) => candidate.provider === "anthropic" && (candidate.contextWindow ?? 0) >= 1_000_000,
    );
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-session-utils-subagent-"));
    const storePath = path.join(tmpDir, "sessions.json");
    const now = Date.now();
    const cfg = {
      session: { mainKey: "main" },
      agents: {
        list: [{ id: "main", default: true }],
        defaults: {
          models: {
            [row.ref]: {},
          },
        },
      },
    } as unknown as PlayerOneConfig;
    fs.writeFileSync(
      path.join(tmpDir, "sess-child.jsonl"),
      [
        JSON.stringify({ type: "session", version: 1, id: "sess-child" }),
        JSON.stringify({
          message: {
            role: "assistant",
            provider: "anthropic",
            model: row.id,
            usage: {
              input: 2_000,
              output: 500,
              cacheRead: 1_200,
              cost: { total: 0.007725 },
            },
          },
        }),
      ].join("\n"),
      "utf-8",
    );

    addSubagentRunForTests({
      runId: "run-child-live",
      childSessionKey: "agent:main:subagent:child-live",
      controllerSessionKey: "agent:main:main",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "child task",
      cleanup: "keep",
      createdAt: now - 5_000,
      startedAt: now - 4_000,
      model: row.ref,
    });

    try {
      const result = listSessionsFromStore({
        cfg,
        storePath,
        store: {
          "agent:main:subagent:child-live": {
            sessionId: "sess-child",
            updatedAt: now,
            spawnedBy: "agent:main:main",
            totalTokens: 0,
            totalTokensFresh: false,
          } as SessionEntry,
        },
        opts: {},
      });

      expect(result.sessions[0]).toMatchObject({
        key: "agent:main:subagent:child-live",
        status: "running",
        modelProvider: "anthropic",
        model: row.id,
        totalTokens: 3_200,
        totalTokensFresh: true,
        contextTokens: row.row.contextWindow,
      });
      expect(result.sessions[0]?.estimatedCostUsd).toBeCloseTo(0.007725, 8);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("listSessionsFromStore subagent metadata", () => {
  afterEach(() => {
    resetSubagentRegistryForTests({ persist: false });
  });
  beforeEach(() => {
    resetSubagentRegistryForTests({ persist: false });
  });

  const cfg = {
    session: { mainKey: "main" },
    agents: { list: [{ id: "main", default: true }] },
  } as PlayerOneConfig;

  test("includes subagent status timing and direct child session keys", () => {
    const now = Date.now();
    const store: Record<string, SessionEntry> = {
      "agent:main:main": {
        sessionId: "sess-main",
        updatedAt: now,
      } as SessionEntry,
      "agent:main:subagent:parent": {
        sessionId: "sess-parent",
        updatedAt: now - 2_000,
        spawnedBy: "agent:main:main",
      } as SessionEntry,
      "agent:main:subagent:child": {
        sessionId: "sess-child",
        updatedAt: now - 1_000,
        spawnedBy: "agent:main:subagent:parent",
      } as SessionEntry,
      "agent:main:subagent:failed": {
        sessionId: "sess-failed",
        updatedAt: now - 500,
        spawnedBy: "agent:main:main",
      } as SessionEntry,
    };

    addSubagentRunForTests({
      runId: "run-parent",
      childSessionKey: "agent:main:subagent:parent",
      controllerSessionKey: "agent:main:main",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "parent task",
      cleanup: "keep",
      createdAt: now - 10_000,
      startedAt: now - 9_000,
      model: "openai/gpt-5.4",
    });
    addSubagentRunForTests({
      runId: "run-child",
      childSessionKey: "agent:main:subagent:child",
      controllerSessionKey: "agent:main:subagent:parent",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "child task",
      cleanup: "keep",
      createdAt: now - 8_000,
      startedAt: now - 7_500,
      endedAt: now - 2_500,
      outcome: { status: "ok" },
      model: "openai/gpt-5.4",
    });
    addSubagentRunForTests({
      runId: "run-failed",
      childSessionKey: "agent:main:subagent:failed",
      controllerSessionKey: "agent:main:main",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "failed task",
      cleanup: "keep",
      createdAt: now - 6_000,
      startedAt: now - 5_500,
      endedAt: now - 500,
      outcome: { status: "error", error: "boom" },
      model: "openai/gpt-5.4",
    });

    const result = listSessionsFromStore({
      cfg,
      storePath: "/tmp/sessions.json",
      store,
      opts: {},
    });

    const main = result.sessions.find((session) => session.key === "agent:main:main");
    // Ascending by key. It used to be registry-run order (run-parent was added
    // before run-failed) followed by store-iteration order, which was two
    // incidental orders concatenated; #727 settled it on one rule, applied in
    // `resolveChildSessionKeys` so both the SQL page and the whole-map fallback
    // answer the same way.
    expect(main?.childSessions).toEqual(["agent:main:subagent:failed", "agent:main:subagent:parent"]);
    expect(main?.status).toBeUndefined();

    const parent = result.sessions.find((session) => session.key === "agent:main:subagent:parent");
    expect(parent?.status).toBe("running");
    expect(parent?.startedAt).toBe(now - 9_000);
    expect(parent?.endedAt).toBeUndefined();
    expect(parent?.runtimeMs).toBeGreaterThanOrEqual(9_000);
    expect(parent?.childSessions).toEqual(["agent:main:subagent:child"]);

    const child = result.sessions.find((session) => session.key === "agent:main:subagent:child");
    expect(child?.status).toBe("done");
    expect(child?.startedAt).toBe(now - 7_500);
    expect(child?.endedAt).toBe(now - 2_500);
    expect(child?.runtimeMs).toBe(5_000);
    expect(child?.childSessions).toBeUndefined();

    const failed = result.sessions.find((session) => session.key === "agent:main:subagent:failed");
    expect(failed?.status).toBe("failed");
    expect(failed?.runtimeMs).toBe(5_000);
  });

  test("cooperative listing returns exactly what the sync listing returns", async () => {
    // Parity guard for the issue #372 refactor: both drivers run the same
    // generator, so any drift here means the shared core regressed. The store
    // exercises registry children, spawnedBy children, parentSessionKey
    // children, and the spawnedBy === parentSessionKey dedup case.
    const now = Date.now();
    const store: Record<string, SessionEntry> = {
      "agent:main:main": {
        sessionId: "sess-main",
        updatedAt: now,
      } as SessionEntry,
      "agent:main:subagent:spawned": {
        sessionId: "sess-spawned",
        updatedAt: now - 1_000,
        spawnedBy: "agent:main:main",
      } as SessionEntry,
      "agent:main:subagent:adopted": {
        sessionId: "sess-adopted",
        updatedAt: now - 2_000,
        parentSessionKey: "agent:main:main",
      } as SessionEntry,
      "agent:main:subagent:both": {
        sessionId: "sess-both",
        updatedAt: now - 3_000,
        spawnedBy: "agent:main:subagent:spawned",
        parentSessionKey: "agent:main:subagent:spawned",
      } as SessionEntry,
      "agent:main:aa:labelled": {
        sessionId: "sess-labelled",
        updatedAt: now - 4_000,
        label: "needle-label",
      } as SessionEntry,
    };

    addSubagentRunForTests({
      runId: "run-registry-child",
      childSessionKey: "agent:main:subagent:registry-only",
      controllerSessionKey: "agent:main:main",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "registry-only child",
      cleanup: "keep",
      createdAt: now - 5_000,
      startedAt: now - 4_500,
      endedAt: now - 4_000,
      outcome: { status: "ok" },
      model: "openai/gpt-5.4",
    });

    const normalize = (result: ReturnType<typeof listSessionsFromStore>) => ({
      ...result,
      ts: 0,
      sessions: result.sessions.map((session) => ({
        ...session,
        runtimeMs: undefined,
      })),
    });

    for (const opts of [{}, { search: "needle" }, { skip: 1, limit: 2 }, { spawnedBy: "agent:main:main" }]) {
      const sync = listSessionsFromStore({
        cfg,
        storePath: "/tmp/sessions.json",
        store,
        opts,
      });
      const cooperative = await listSessionsFromStoreCooperatively({
        cfg,
        storePath: "/tmp/sessions.json",
        store,
        opts,
      });
      expect(normalize(cooperative)).toEqual(normalize(sync));
    }

    // And the relationship content itself stays correct through the index.
    const result = listSessionsFromStore({
      cfg,
      storePath: "/tmp/sessions.json",
      store,
      opts: {},
    });
    const main = result.sessions.find((session) => session.key === "agent:main:main");
    // Ascending by key, registry children and store children alike (see above).
    expect(main?.childSessions).toEqual([
      "agent:main:subagent:adopted",
      "agent:main:subagent:registry-only",
      "agent:main:subagent:spawned",
    ]);
    const spawned = result.sessions.find((session) => session.key === "agent:main:subagent:spawned");
    expect(spawned?.childSessions).toEqual(["agent:main:subagent:both"]);
  });

  test("preserves original session timing across follow-up replacement runs", () => {
    const now = Date.now();
    const store: Record<string, SessionEntry> = {
      "agent:main:subagent:followup": {
        sessionId: "sess-followup",
        updatedAt: now,
        spawnedBy: "agent:main:main",
      } as SessionEntry,
    };

    addSubagentRunForTests({
      runId: "run-followup-new",
      childSessionKey: "agent:main:subagent:followup",
      controllerSessionKey: "agent:main:main",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "follow-up task",
      cleanup: "keep",
      createdAt: now - 10_000,
      startedAt: now - 30_000,
      sessionStartedAt: now - 150_000,
      accumulatedRuntimeMs: 120_000,
      model: "openai/gpt-5.4",
    });

    const result = listSessionsFromStore({
      cfg,
      storePath: "/tmp/sessions.json",
      store,
      opts: {},
    });

    const followup = result.sessions.find((session) => session.key === "agent:main:subagent:followup");
    expect(followup?.status).toBe("running");
    expect(followup?.startedAt).toBe(now - 150_000);
    expect(followup?.runtimeMs).toBeGreaterThanOrEqual(150_000);
  });

  test("uses persisted active subagent runs when the local worker only has terminal snapshots", async () => {
    await withStateDirEnv("player-one-session-utils-subagent-", async ({ stateDir }) => {
      const now = Date.now();
      const childSessionKey = "agent:main:subagent:disk-live";
      const registryPath = path.join(stateDir, "subagents", "runs.json");
      fs.mkdirSync(path.dirname(registryPath), { recursive: true });
      fs.writeFileSync(
        registryPath,
        JSON.stringify(
          {
            version: 2,
            runs: {
              "run-complete": {
                runId: "run-complete",
                childSessionKey,
                requesterSessionKey: "agent:main:main",
                requesterDisplayKey: "main",
                task: "finished too early",
                cleanup: "keep",
                createdAt: now - 2_000,
                startedAt: now - 1_900,
                endedAt: now - 1_800,
                outcome: { status: "ok" },
              },
              "run-live": {
                runId: "run-live",
                childSessionKey,
                requesterSessionKey: "agent:main:main",
                requesterDisplayKey: "main",
                task: "still running",
                cleanup: "keep",
                createdAt: now - 10_000,
                startedAt: now - 9_000,
              },
            },
          },
          null,
          2,
        ),
        "utf-8",
      );

      const row = withEnv({ VITEST: undefined, NODE_ENV: "development" }, () => {
        const result = listSessionsFromStore({
          cfg,
          storePath: "/tmp/sessions.json",
          store: {
            [childSessionKey]: {
              sessionId: "sess-disk-live",
              updatedAt: now,
              spawnedBy: "agent:main:main",
              status: "done",
              endedAt: now - 1_800,
              runtimeMs: 100,
            } as SessionEntry,
          },
          opts: {},
        });
        return result.sessions.find((session) => session.key === childSessionKey);
      });

      expect(row?.status).toBe("running");
      expect(row?.startedAt).toBe(now - 9_000);
      expect(row?.endedAt).toBeUndefined();
      expect(row?.runtimeMs).toBeGreaterThanOrEqual(9_000);
    });
  });

  test("includes explicit parentSessionKey relationships for dashboard child sessions", () => {
    resetSubagentRegistryForTests({ persist: false });
    const now = Date.now();
    const store: Record<string, SessionEntry> = {
      "agent:main:main": {
        sessionId: "sess-main",
        updatedAt: now,
      } as SessionEntry,
      "agent:main:dashboard:child": {
        sessionId: "sess-child",
        updatedAt: now - 1_000,
        parentSessionKey: "agent:main:main",
      } as SessionEntry,
    };

    const result = listSessionsFromStore({
      cfg,
      storePath: "/tmp/sessions.json",
      store,
      opts: {},
    });

    const main = result.sessions.find((session) => session.key === "agent:main:main");
    const child = result.sessions.find((session) => session.key === "agent:main:dashboard:child");
    expect(main?.childSessions).toEqual(["agent:main:dashboard:child"]);
    expect(child?.parentSessionKey).toBe("agent:main:main");
  });

  // Protocol test 5b: after a reparent the tree tool showed the getting-there manager under
  // its new manager while sessions.list still named the top chat as its parent. The row's
  // parent is the one reader's answer (`leadKeyOf`), and `spawnedBy` stays the history.
  test("a moved session's parentSessionKey is its new manager, and spawnedBy stays who started it", () => {
    resetSubagentRegistryForTests({ persist: false });
    const now = Date.now();
    const top = "agent:main:main";
    const firstManager = "agent:main:subagent:first-manager";
    const moved = "agent:main:subagent:getting-there-manager";
    const store: Record<string, SessionEntry> = {
      [top]: { sessionId: "sess-top", updatedAt: now } as SessionEntry,
      [firstManager]: { sessionId: "sess-first", updatedAt: now - 1_000, spawnedBy: top } as SessionEntry,
      [moved]: {
        sessionId: "sess-moved",
        updatedAt: now - 2_000,
        spawnedBy: top,
        reportsTo: firstManager,
      } as SessionEntry,
    };

    const result = listSessionsFromStore({ cfg, storePath: "/tmp/sessions.json", store, opts: {} });
    const row = (key: string) => result.sessions.find((session) => session.key === key);

    expect(row(moved)?.parentSessionKey).toBe(firstManager);
    expect(row(moved)?.spawnedBy).toBe(top);
    // The two views of the same session agree: the manager above it lists it, the top chat does not.
    expect(row(firstManager)?.childSessions).toEqual([moved]);
    expect(row(top)?.childSessions).toEqual([firstManager]);
    // A session nobody moved reads its spawner, as before, and the top chat has no parent.
    expect(row(firstManager)?.parentSessionKey).toBe(top);
    expect(row(top)?.parentSessionKey).toBeUndefined();
  });

  test("falls back to persisted subagent timing after run archival", () => {
    const now = Date.now();
    const store: Record<string, SessionEntry> = {
      "agent:main:subagent:archived": {
        sessionId: "sess-archived",
        updatedAt: now,
        spawnedBy: "agent:main:main",
        startedAt: now - 20_000,
        endedAt: now - 5_000,
        runtimeMs: 15_000,
        status: "done",
      } as SessionEntry,
    };

    const result = listSessionsFromStore({
      cfg,
      storePath: "/tmp/sessions.json",
      store,
      opts: {},
    });

    const archived = result.sessions.find((session) => session.key === "agent:main:subagent:archived");
    expect(archived?.status).toBe("done");
    expect(archived?.startedAt).toBe(now - 20_000);
    expect(archived?.endedAt).toBe(now - 5_000);
    expect(archived?.runtimeMs).toBe(15_000);
  });

  test("maps timeout outcomes to timeout status and clamps negative runtime", () => {
    const now = Date.now();
    const store: Record<string, SessionEntry> = {
      "agent:main:subagent:timeout": {
        sessionId: "sess-timeout",
        updatedAt: now,
        spawnedBy: "agent:main:main",
      } as SessionEntry,
    };

    addSubagentRunForTests({
      runId: "run-timeout",
      childSessionKey: "agent:main:subagent:timeout",
      controllerSessionKey: "agent:main:main",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "timeout task",
      cleanup: "keep",
      createdAt: now - 10_000,
      startedAt: now - 1_000,
      endedAt: now - 2_000,
      outcome: { status: "timeout" },
      model: "openai/gpt-5.4",
    });

    const result = listSessionsFromStore({
      cfg,
      storePath: "/tmp/sessions.json",
      store,
      opts: {},
    });

    const timeout = result.sessions.find((session) => session.key === "agent:main:subagent:timeout");
    expect(timeout?.status).toBe("timeout");
    expect(timeout?.runtimeMs).toBe(0);
  });
});

describe("loadCombinedSessionStoreForGateway includes disk-only agents (#32804)", () => {
  test("ACP agent sessions are visible even when agents.list is configured", async () => {
    await withStateDirEnv("player-one-acp-vis-", async ({ stateDir }) => {
      const customRoot = path.join(stateDir, "custom-state");
      const agentsDir = path.join(customRoot, "agents");
      const mainDir = path.join(agentsDir, "main", "sessions");
      const codexDir = path.join(agentsDir, "codex", "sessions");
      fs.mkdirSync(mainDir, { recursive: true });
      fs.mkdirSync(codexDir, { recursive: true });

      fs.writeFileSync(
        path.join(mainDir, "sessions.json"),
        JSON.stringify({
          "agent:main:main": { sessionId: "s-main", updatedAt: 100 },
        }),
        "utf8",
      );

      fs.writeFileSync(
        path.join(codexDir, "sessions.json"),
        JSON.stringify({
          "agent:codex:acp-task": { sessionId: "s-codex", updatedAt: 200 },
        }),
        "utf8",
      );

      const cfg = {
        session: {
          mainKey: "main",
          store: path.join(customRoot, "agents", "{agentId}", "sessions", "sessions.json"),
        },
        agents: {
          list: [{ id: "main", default: true }],
        },
      } as PlayerOneConfig;

      const { store } = loadCombinedSessionStoreForGateway(cfg, "test");
      expect(store["agent:main:main"]).toBeDefined();
      expect(store["agent:codex:acp-task"]).toBeDefined();
    });
  });
});

describe("listAgentsForGateway names each agent from its contact card (operator rulings, 2026-10-16 and 2026-10-27)", () => {
  useAgentCardStoreForTests();

  test("a bootstrap main, and a main with no card, show as Ready; any other agent shows its id", () => {
    expect(listAgentsForGateway({} as PlayerOneConfig).agents[0]).toMatchObject({ id: "main", name: "Ready" });
    const cfg = { agents: { list: [{ id: "main", default: true }, { id: "helper" }] } } as PlayerOneConfig;
    const [main, helper] = listAgentsForGateway(cfg).agents;
    expect(main).toMatchObject({ id: "main", name: "Ready" });
    expect(helper).toMatchObject({ id: "helper", name: "helper" });
    expect(helper?.contactId).toBeUndefined();
  });

  test("the card's name wins over both old registration fields, which are no longer read", () => {
    // The split this replaced: renamed on the Agent page, which wrote only `name`.
    const split = {
      agents: {
        list: [
          {
            id: "main",
            default: true,
            name: "Tester",
            identity: { name: "Easy", emoji: "x", avatar: "avatar.webp", theme: "dusk" },
          },
        ],
      },
    } as unknown as PlayerOneConfig;
    nameAgentsForTests({ main: "Tester" });
    const [row] = listAgentsForGateway(split).agents;
    expect(row).toMatchObject({ id: "main", name: "Tester" });
    expect(row?.contactId).toMatch(/^contact_/);
    // Only the theme is still the registration's; the emoji and picture an
    // older build left there are not read, and `identity.avatar` is never sent.
    expect(row?.identity).toEqual({ theme: "dusk" });
  });

  test("the row's emoji and picture are the card's (operator ruling, 2026-10-27)", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "session-utils-card-face-"));
    const previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    try {
      ensureAgentCard({ agentId: "main", name: "Tester", emoji: "🦊" });
      const sharp = (await import("sharp")).default;
      const bytes = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#123456" } })
        .png()
        .toBuffer();
      const placed = await setAgentCardPicture({ agentId: "main", bytes, source: "operator" });
      expect(placed.ok).toBe(true);

      const [row] = listAgentsForGateway({
        agents: { list: [{ id: "main", default: true }] },
      } as PlayerOneConfig).agents;
      expect(row?.identity).toEqual({
        emoji: "🦊",
        avatarUrl: placed.ok ? placed.avatarRef : "unreachable",
      });
      // A bare same-origin path, fingerprinted, so a new picture is a new URL.
      expect(row?.identity?.avatarUrl).toMatch(/^\/__avatars__\/shared\/contact-[0-9a-f]{40}\?v=[0-9a-z]+$/);
    } finally {
      if (previousStateDir === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
      }
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("an imported A2A agent's name is its card's too, and its share card's copy in the registration is not read", () => {
    const imported = {
      agents: { list: [{ id: "peer-mai", name: "Mai", runtime: { type: "a2a" } }] },
    } as unknown as PlayerOneConfig;
    const before = listAgentsForGateway(imported).agents.find((agent) => agent.id === "peer-mai");
    expect(before).toMatchObject({ name: "peer-mai" });
    expect(before?.contactId).toBeUndefined();

    const card = ensureAgentCard({ agentId: "peer-mai", name: "Mai", kind: "external" });
    const after = listAgentsForGateway(imported).agents.find((agent) => agent.id === "peer-mai");
    expect(after).toMatchObject({ name: "Mai", contactId: card.id, executionKind: "a2a" });
  });
});

/**
 * What `agents.list` says about WHERE each agent runs.
 *
 * One field, four consequences: the "Shared with you" badge on the gallery and
 * the picker, the controls a shared agent's detail page withholds, and whether
 * the composer tells the operator their message leaves this instance. All four
 * read this projection and nothing else, so the permissive answer -- "local" --
 * is the dangerous one, and an id this function cannot describe has to report
 * no kind rather than the default.
 *
 * The one id that legitimately has no entry to read is the platform's bootstrap
 * `main`, which an installation that has registered nothing still answers with.
 * That agent runs here, and saying so is not a guess.
 */
describe("listAgentsForGateway execution kinds", () => {
  test("an installation with no registrations of its own still calls its bootstrap main local", () => {
    const { agents } = listAgentsForGateway({} as PlayerOneConfig);
    expect(agents.map((agent) => [agent.id, agent.executionKind])).toEqual([["main", "embedded"]]);
  });

  test("reads each kind off its own entry, and an imported agent is not local", () => {
    const cfg = {
      agents: {
        list: [
          { id: "main", default: true },
          { id: "harness", runtime: { type: "acp" } },
          {
            id: "acme-researcher",
            runtime: { type: "a2a" },
          },
        ],
      },
    } as PlayerOneConfig;

    expect(listAgentsForGateway(cfg).agents.map((agent) => [agent.id, agent.executionKind])).toEqual([
      // No runtime block means embedded, because that is what every entry
      // written before the block existed means.
      ["main", "embedded"],
      ["harness", "acp"],
      ["acme-researcher", "a2a"],
    ]);
  });

  test("reports NO kind for an entry naming a kind this build does not know", () => {
    const cfg = { agents: { list: [{ id: "future", runtime: { type: "quantum" } }] } } as unknown as PlayerOneConfig;
    const row = listAgentsForGateway(cfg).agents[0];
    expect(row?.id).toBe("future");
    // Not "embedded". A newer config naming a kind we cannot reason about must
    // not be handed this instance's model, tools and workspace controls.
    expect(row?.executionKind).toBeUndefined();
  });

  test("keeps the kinds through the per-agent files that are the production storage model", async () => {
    // `agentFilesMode` defaults to "only" outside vitest: the on-disk config
    // carries no `agents.list` at all and every entry lives in
    // `<state>/agents/<id>/agent.json`. If that round trip dropped the runtime
    // block, an imported agent would come back looking local on the next
    // composed read -- which is a restart away, and exactly the symptom this
    // lane was sent after.
    await withStateDirEnv("player-one-agent-files-kinds-", async ({ stateDir }) => {
      withEnv({ PLAYER_ONE_AGENT_FILES: "only" }, () => {
        for (const entry of [
          { id: "main", default: true },
          { id: "acme-researcher", runtime: { type: "a2a" } },
        ]) {
          const dir = path.join(stateDir, "agents", entry.id);
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(
            path.join(dir, "agent.json"),
            JSON.stringify({ schemaVersion: 1, agent: entry }, null, 2),
            "utf8",
          );
        }

        // Exactly what the disk holds in this mode, composed the way every
        // real reader composes it.
        const composed = composeAgentsIntoConfig({ session: { mainKey: "main" } } as PlayerOneConfig);
        const { agents } = listAgentsForGateway(composed);

        // Sorted, because composition appends file-only agents in id order and
        // this case is about the kinds, not the ordering.
        expect(
          agents.toSorted((a, b) => a.id.localeCompare(b.id)).map((agent) => [agent.id, agent.executionKind]),
        ).toEqual([
          ["acme-researcher", "a2a"],
          ["main", "embedded"],
        ]);
      });
    });
  });
});
