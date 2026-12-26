import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";

// A switchable auth store for the provider-connected arm: null means the real
// store (empty under vitest, which fails the arm open), a value stands in for
// an instance with accounts connected.
const authStoreMock = vi.hoisted(() => ({ store: null as null | Record<string, unknown> }));
vi.mock("../agents/auth-profiles.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/auth-profiles.js")>();
  return {
    ...actual,
    ensureAuthProfileStore: (...args: Parameters<typeof actual.ensureAuthProfileStore>) =>
      (authStoreMock.store as ReturnType<typeof actual.ensureAuthProfileStore> | null) ??
      actual.ensureAuthProfileStore(...args),
  };
});
// Whether a decision model can answer, for the Auto arm: answering by
// default, switched off by a test.
const autoMock = vi.hoisted(() => ({ unavailable: undefined as string | undefined }));
vi.mock("../agents/auto-model/available.js", () => ({
  autoModelUnavailable: () => autoMock.unavailable,
}));
import { recordAccountModelList, resetAccountModelListsForTests } from "../agents/providers/router-account-lists.js";
import { setProvidersDbPathForTests, upsertProvider } from "../agents/providers/store.js";
import { flushRouterCaches } from "../agents/routing/router.js";
import { flagModelUnavailable, setRoutingDbPathForTests, writeRoutingTable } from "../agents/routing/store.js";
import {
  beginVoiceRoutingSession,
  resetVoiceRoutingSessionsForTests,
  shouldVoiceRouteOverrideSessionModel,
} from "../agents/routing/voice-session.js";
import {
  resetModelFallbackFixture,
  seedRoutingDefaultChain,
} from "../agents/test-helpers/model-fallback-config-fixture.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import { isSpawnedAccountPin } from "../config/sessions/account-pin-source.js";
import { countedChatFastMode, shownChatFastMode } from "../config/sessions/chat-fast-mode.js";
import { applySessionsPatchToStore } from "./sessions-patch.js";

const SUBAGENT_MODEL = "synthetic/hf:moonshotai/Kimi-K2.5";
const KIMI_SUBAGENT_KEY = "agent:kimi:subagent:child";
const MAIN_SESSION_KEY = "agent:main:main";
const EMPTY_CFG = {} as PlayerOneConfig;

afterEach(() => {
  authStoreMock.store = null;
  autoMock.unavailable = undefined;
  resetVoiceRoutingSessionsForTests();
  resetModelFallbackFixture();
});

type ApplySessionsPatchArgs = Parameters<typeof applySessionsPatchToStore>[0];

async function runPatch(params: {
  patch: ApplySessionsPatchArgs["patch"];
  store?: Record<string, SessionEntry>;
  cfg?: PlayerOneConfig;
  storeKey?: string;
  loadGatewayModelCatalog?: ApplySessionsPatchArgs["loadGatewayModelCatalog"];
}) {
  return applySessionsPatchToStore({
    cfg: params.cfg ?? EMPTY_CFG,
    store: params.store ?? {},
    storeKey: params.storeKey ?? MAIN_SESSION_KEY,
    patch: params.patch,
    loadGatewayModelCatalog: params.loadGatewayModelCatalog,
  });
}

/** The main session's row: an agent's patch changes a session that exists. */
function liveMainSession(): Record<string, SessionEntry> {
  return { [MAIN_SESSION_KEY]: { sessionId: "s-main", updatedAt: 1 } };
}

function expectPatchOk(result: Awaited<ReturnType<typeof applySessionsPatchToStore>>): SessionEntry {
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  return result.entry;
}

function expectPatchError(result: Awaited<ReturnType<typeof applySessionsPatchToStore>>, message: string): void {
  expect(result.ok).toBe(false);
  if (result.ok) {
    throw new Error(`Expected patch failure containing: ${message}`);
  }
  expect(result.error.message).toContain(message);
}

async function applySubagentModelPatch(cfg: PlayerOneConfig) {
  return expectPatchOk(
    await runPatch({
      cfg,
      storeKey: KIMI_SUBAGENT_KEY,
      patch: {
        key: KIMI_SUBAGENT_KEY,
        model: SUBAGENT_MODEL,
      },
      loadGatewayModelCatalog: async () => [
        { provider: "anthropic", id: "claude-sonnet-4-6", name: "sonnet" },
        { provider: "synthetic", id: "hf:moonshotai/Kimi-K2.5", name: "kimi" },
      ],
    }),
  );
}

function makeKimiSubagentCfg(params: {
  agentPrimaryModel: string;
  agentSubagentModel?: string;
  defaultsSubagentModel?: string;
}): PlayerOneConfig {
  return {
    agents: {
      defaults: {
        model: { primary: "anthropic/claude-sonnet-4-6" },
        subagents: params.defaultsSubagentModel ? { model: params.defaultsSubagentModel } : undefined,
        models: {
          "anthropic/claude-sonnet-4-6": { alias: "default" },
        },
      },
      list: [
        {
          id: "kimi",
          model: { primary: params.agentPrimaryModel },
          subagents: params.agentSubagentModel ? { model: params.agentSubagentModel } : undefined,
        },
      ],
    },
  } as PlayerOneConfig;
}

function createAllowlistedAnthropicModelCfg(): PlayerOneConfig {
  return {
    agents: {
      defaults: {
        model: { primary: "openai/gpt-5.2" },
        models: {
          "anthropic/claude-sonnet-4-6": { alias: "sonnet" },
        },
      },
    },
  } as PlayerOneConfig;
}

describe("gateway sessions patch", () => {
  test("persists thinkingLevel=off (does not clear)", async () => {
    // On a model that can switch thinking off: the always-thinking flagship
    // would clamp "off" to its lowest rung instead.
    const store: Record<string, SessionEntry> = {
      [MAIN_SESSION_KEY]: { providerOverride: "anthropic", modelOverride: "claude-sonnet-5" } as SessionEntry,
    };
    const entry = expectPatchOk(
      await runPatch({
        store,
        patch: { key: MAIN_SESSION_KEY, thinkingLevel: "off" },
      }),
    );
    expect(entry.thinkingLevel).toBe("off");
  });

  test("clears thinkingLevel when patch sets null", async () => {
    const store: Record<string, SessionEntry> = {
      [MAIN_SESSION_KEY]: { thinkingLevel: "low" } as SessionEntry,
    };
    const entry = expectPatchOk(
      await runPatch({
        store,
        patch: { key: MAIN_SESSION_KEY, thinkingLevel: null },
      }),
    );
    expect(entry.thinkingLevel).toBeUndefined();
  });

  test("rejects an unsupported explicit thinking level when strict validation is requested", async () => {
    const result = await runPatch({
      cfg: {
        agents: {
          defaults: {
            model: { primary: "anthropic/claude-sonnet-4-6" },
            models: { "anthropic/claude-haiku-4-5-20251001": {} },
          },
        },
      } as PlayerOneConfig,
      patch: {
        key: MAIN_SESSION_KEY,
        model: "anthropic/claude-haiku-4-5-20251001",
        thinkingLevel: "max",
        rejectUnsupportedThinkingLevel: true,
      },
      loadGatewayModelCatalog: async () => [
        {
          provider: "anthropic",
          id: "claude-haiku-4-5-20251001",
          name: "Claude Haiku 4.5",
        },
      ],
    });

    expectPatchError(result, "thinkingLevel max is not supported");
  });

  test("persists reasoningLevel=off (does not clear)", async () => {
    const entry = expectPatchOk(
      await runPatch({
        patch: { key: MAIN_SESSION_KEY, reasoningLevel: "off" },
      }),
    );
    expect(entry.reasoningLevel).toBe("off");
  });

  test("clears reasoningLevel when patch sets null", async () => {
    const store: Record<string, SessionEntry> = {
      [MAIN_SESSION_KEY]: { reasoningLevel: "stream" } as SessionEntry,
    };
    const entry = expectPatchOk(
      await runPatch({
        store,
        patch: { key: MAIN_SESSION_KEY, reasoningLevel: null },
      }),
    );
    expect(entry.reasoningLevel).toBeUndefined();
  });

  test("persists fastMode=false (does not clear)", async () => {
    const entry = expectPatchOk(
      await runPatch({
        patch: { key: MAIN_SESSION_KEY, fastMode: false },
      }),
    );
    expect(entry.fastMode).toBe(false);
  });

  test("persists fastMode=true from a sender that showed its cost, and from no other", async () => {
    const turnOn = async (row: Partial<SessionEntry>, shown: { fastModeCostShown?: true }) => {
      const store = { [MAIN_SESSION_KEY]: { sessionId: "s", updatedAt: 1, ...row } as SessionEntry };
      const { fastMode, fastModeCostShown } = expectPatchOk(
        await runPatch({ store, patch: { key: MAIN_SESSION_KEY, fastMode: true, ...shown } }),
      );
      return { fastMode, fastModeCostShown };
    };
    const counted = { fastMode: true, fastModeCostShown: true };

    expect(await turnOn({}, { fastModeCostShown: true })).toEqual(counted);
    // A page left open from before the cost was shown sends the switch alone.
    expect(shownChatFastMode(await turnOn({}, {}))).toBe(false);
    expect(countedChatFastMode(await turnOn({}, {}))).toBeUndefined();
    expect(await turnOn({ fastMode: true }, {})).toEqual({ fastMode: true, fastModeCostShown: undefined });
    expect(await turnOn({ fastMode: false }, {})).toEqual({ fastMode: false, fastModeCostShown: undefined });
    expect(await turnOn({ fastMode: true, fastModeCostShown: true }, {})).toEqual(counted);
  });

  test("a switch turned on earlier starts to count once it is turned on again", async () => {
    const applied = await runPatch({
      store: { [MAIN_SESSION_KEY]: { sessionId: "s", updatedAt: 1, fastMode: true } as SessionEntry },
      patch: { key: MAIN_SESSION_KEY, fastMode: true, fastModeCostShown: true },
    });
    expect(expectPatchOk(applied)).toMatchObject({ fastMode: true, fastModeCostShown: true });
    expect(applied.ok && applied.changes?.fastMode).toEqual({ from: undefined, to: true });
  });

  test("turns fast mode on for the account the chat had when it was picked, and leaves Arc's move on record", async () => {
    const onKey = {
      authProfileOverride: "openai:key",
      authProfileOverrideSource: "auto" as const,
      authProfileMove: { from: "openai:plan", to: "openai:key", at: 5, cause: "limit" as const },
    };
    const accounts = async (pickedAt?: number) => {
      const entry = expectPatchOk(
        await applySessionsPatchToStore({
          cfg: EMPTY_CFG,
          store: { [MAIN_SESSION_KEY]: { sessionId: "s", updatedAt: 1, ...onKey } },
          storeKey: MAIN_SESSION_KEY,
          patch: { key: MAIN_SESSION_KEY, fastMode: true, fastModeCostShown: true },
          ...(pickedAt !== undefined ? { pickedAt } : {}),
        }),
      );
      expect(entry).toMatchObject(onKey);
      return entry.fastModeFor?.accounts;
    };
    expect(await accounts(4)).toEqual(["openai:plan", "openai:key"]);
    expect(await accounts(6)).toEqual(["openai:key"]);
    expect(await accounts()).toEqual(["openai:key"]);
  });

  test("clears fastMode when patch sets null", async () => {
    const store: Record<string, SessionEntry> = {
      [MAIN_SESSION_KEY]: { fastMode: true, fastModeCostShown: true } as SessionEntry,
    };
    const entry = expectPatchOk(
      await runPatch({
        store,
        patch: { key: MAIN_SESSION_KEY, fastMode: null },
      }),
    );
    expect(entry.fastMode).toBeUndefined();
    expect(entry.fastModeCostShown).toBeUndefined();
  });

  test("persists elevatedLevel=off (does not clear)", async () => {
    const entry = expectPatchOk(
      await runPatch({
        patch: { key: MAIN_SESSION_KEY, elevatedLevel: "off" },
      }),
    );
    expect(entry.elevatedLevel).toBe("off");
  });

  test("persists elevatedLevel=on", async () => {
    const entry = expectPatchOk(
      await runPatch({
        patch: { key: MAIN_SESSION_KEY, elevatedLevel: "on" },
      }),
    );
    expect(entry.elevatedLevel).toBe("on");
  });

  test("clears elevatedLevel when patch sets null", async () => {
    const store: Record<string, SessionEntry> = {
      [MAIN_SESSION_KEY]: { elevatedLevel: "off" } as SessionEntry,
    };
    const entry = expectPatchOk(
      await runPatch({
        store,
        patch: { key: MAIN_SESSION_KEY, elevatedLevel: null },
      }),
    );
    expect(entry.elevatedLevel).toBeUndefined();
  });

  test("rejects invalid elevatedLevel values", async () => {
    const result = await runPatch({
      patch: { key: MAIN_SESSION_KEY, elevatedLevel: "maybe" },
    });
    expectPatchError(result, "invalid elevatedLevel");
  });

  test("a swap to another model drops the chat's own thinking level (O3)", async () => {
    const store: Record<string, SessionEntry> = {
      [MAIN_SESSION_KEY]: {
        providerOverride: "anthropic",
        modelOverride: "claude-sonnet-4-6",
        thinkingLevel: "high",
      } as SessionEntry,
    };
    const entry = expectPatchOk(
      await runPatch({
        cfg: createAllowlistedAnthropicModelCfg(),
        store,
        patch: { key: MAIN_SESSION_KEY, model: "openai/gpt-5.2" },
        loadGatewayModelCatalog: async () => [
          { provider: "anthropic", id: "claude-sonnet-4-6", name: "sonnet" },
          { provider: "openai", id: "gpt-5.2", name: "gpt" },
        ],
      }),
    );
    expect(entry.modelOverride).toBe("gpt-5.2");
    expect(entry.thinkingLevel).toBeUndefined();
  });

  test("a swap that names a level alongside the model keeps that level", async () => {
    const store: Record<string, SessionEntry> = {
      [MAIN_SESSION_KEY]: {
        providerOverride: "anthropic",
        modelOverride: "claude-sonnet-4-6",
        thinkingLevel: "high",
      } as SessionEntry,
    };
    const entry = expectPatchOk(
      await runPatch({
        cfg: createAllowlistedAnthropicModelCfg(),
        store,
        patch: { key: MAIN_SESSION_KEY, model: "openai/gpt-5.2", thinkingLevel: "low" },
        loadGatewayModelCatalog: async () => [
          { provider: "anthropic", id: "claude-sonnet-4-6", name: "sonnet" },
          { provider: "openai", id: "gpt-5.2", name: "gpt" },
        ],
      }),
    );
    expect(entry.modelOverride).toBe("gpt-5.2");
    expect(entry.thinkingLevel).toBe("low");
  });

  test("re-picking the model the chat is already on keeps its thinking level", async () => {
    const store: Record<string, SessionEntry> = {
      [MAIN_SESSION_KEY]: {
        providerOverride: "anthropic",
        modelOverride: "claude-sonnet-4-6",
        thinkingLevel: "high",
      } as SessionEntry,
    };
    const entry = expectPatchOk(
      await runPatch({
        cfg: createAllowlistedAnthropicModelCfg(),
        store,
        patch: { key: MAIN_SESSION_KEY, model: "anthropic/claude-sonnet-4-6" },
        loadGatewayModelCatalog: async () => [{ provider: "anthropic", id: "claude-sonnet-4-6", name: "sonnet" }],
      }),
    );
    expect(entry.thinkingLevel).toBe("high");
  });

  test("clears auth overrides when model patch changes", async () => {
    const store: Record<string, SessionEntry> = {
      "agent:main:main": {
        sessionId: "sess",
        updatedAt: 1,
        providerOverride: "anthropic",
        modelOverride: "claude-opus-4-5",
        authProfileOverride: "anthropic:default",
        authProfileOverrideSource: "user",
        authProfileOverrideCompactionCount: 3,
      } as SessionEntry,
    };
    const entry = expectPatchOk(
      await runPatch({
        store,
        patch: { key: MAIN_SESSION_KEY, model: "openai/gpt-5.2" },
        loadGatewayModelCatalog: async () => [{ provider: "openai", id: "gpt-5.2", name: "gpt-5.2" }],
      }),
    );
    expect(entry.providerOverride).toBe("openai");
    expect(entry.modelOverride).toBe("gpt-5.2");
    expect(entry.authProfileOverride).toBeUndefined();
    expect(entry.authProfileOverrideSource).toBeUndefined();
    expect(entry.authProfileOverrideCompactionCount).toBeUndefined();
  });

  test("refuses a pin on an ignored model at write time, keeping the current model (ruling 25)", async () => {
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "patch-model-ignored-"));
    setRoutingDbPathForTests(path.join(dbDir, "routing.db"));
    try {
      flagModelUnavailable({
        modelKey: "openai/gpt-5.2",
        reason: "operator_ignored",
        catalogSignature: "",
      });
      const store: Record<string, SessionEntry> = {
        "agent:main:main": {
          sessionId: "sess",
          updatedAt: 1,
          providerOverride: "anthropic",
          modelOverride: "claude-opus-4-5",
        } as SessionEntry,
      };
      const result = await runPatch({
        store,
        patch: { key: MAIN_SESSION_KEY, model: "openai/gpt-5.2" },
        loadGatewayModelCatalog: async () => [{ provider: "openai", id: "gpt-5.2", name: "gpt-5.2" }],
      });
      const entry = expectPatchOk(result);
      // Refuses-but-answers, same shape as the provider arm: the pin is NOT
      // written ("hence ignored" -- a half-enforced ignore is the mistake the
      // operator named for providers).
      expect(entry.providerOverride).toBe("anthropic");
      expect(entry.modelOverride).toBe("claude-opus-4-5");
      expect(result.ok && result.modelRefused).toMatchObject({
        kind: "MODEL_IGNORED",
        candidate: "openai/gpt-5.2",
        message: 'Model "openai/gpt-5.2" is ignored. Unignore it from the model\'s info panel to use it.',
      });
    } finally {
      setRoutingDbPathForTests(null);
      fs.rmSync(dbDir, { recursive: true, force: true });
    }
  });

  test("refuses an older id that is sent as an ignored model, naming the ignored one", async () => {
    const older = realCatalogue.superseded("anthropic");
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "patch-older-ignored-"));
    setRoutingDbPathForTests(path.join(dbDir, "routing.db"));
    try {
      flagModelUnavailable({
        modelKey: older.successor.ref,
        reason: "operator_ignored",
        catalogSignature: "",
      });
      const result = await runPatch({
        store: { "agent:main:main": { sessionId: "sess", updatedAt: 1 } as SessionEntry },
        patch: { key: MAIN_SESSION_KEY, model: older.ref },
        loadGatewayModelCatalog: async () => [
          { provider: older.provider, id: older.id, name: older.id },
          { provider: older.provider, id: older.successor.id, name: older.successor.id },
        ],
      });
      expect(expectPatchOk(result).modelOverride).toBeUndefined();
      expect(result.ok && result.modelRefused).toMatchObject({
        kind: "MODEL_IGNORED",
        candidate: older.successor.ref,
      });
    } finally {
      setRoutingDbPathForTests(null);
      fs.rmSync(dbDir, { recursive: true, force: true });
    }
  });

  test("refuses a pin on a switched-off provider at write time, keeping the current model (#488)", async () => {
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "patch-provider-off-"));
    setProvidersDbPathForTests(path.join(dbDir, "providers.db"));
    try {
      upsertProvider({ id: "openai", type: "openai", enabled: false, discovery: false }, "operator");
      const store: Record<string, SessionEntry> = {
        "agent:main:main": {
          sessionId: "sess",
          updatedAt: 1,
          providerOverride: "anthropic",
          modelOverride: "claude-opus-4-5",
        } as SessionEntry,
      };
      const result = await runPatch({
        store,
        patch: { key: MAIN_SESSION_KEY, model: "openai/gpt-5.2" },
        loadGatewayModelCatalog: async () => [{ provider: "openai", id: "gpt-5.2", name: "gpt-5.2" }],
      });
      const entry = expectPatchOk(result);
      // Refuses-but-answers: the refusal rides the result, the pin is NOT written.
      expect(entry.providerOverride).toBe("anthropic");
      expect(entry.modelOverride).toBe("claude-opus-4-5");
      expect(result.ok && result.modelRefused).toMatchObject({
        kind: "PROVIDER_SWITCHED_OFF",
        candidate: "openai/gpt-5.2",
        message:
          'Provider "openai" is switched off. Re-enable it under Admin → Accounts & Pools to use "openai/gpt-5.2".',
      });

      // Switched back on: the same patch is accepted.
      upsertProvider({ id: "openai", type: "openai", enabled: true, discovery: false }, "operator");
      const accepted = expectPatchOk(
        await runPatch({
          store,
          patch: { key: MAIN_SESSION_KEY, model: "openai/gpt-5.2" },
          loadGatewayModelCatalog: async () => [{ provider: "openai", id: "gpt-5.2", name: "gpt-5.2" }],
        }),
      );
      expect(accepted.modelOverride).toBe("gpt-5.2");
    } finally {
      setProvidersDbPathForTests(null);
      fs.rmSync(dbDir, { recursive: true, force: true });
    }
  });

  test("a concrete pick pins even when it equals the resolved default (ruling, #488)", async () => {
    const store: Record<string, SessionEntry> = {
      "agent:main:main": { sessionId: "sess", updatedAt: 1 } as SessionEntry,
    };
    // The routing default names a provider's recommended row (read by role);
    // pick exactly that model.
    const routed = realCatalogue.recommended("anthropic");
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "patch-model-default-"));
    setRoutingDbPathForTests(path.join(dbDir, "routing.db"));
    try {
      flushRouterCaches();
      writeRoutingTable({ default: { models: [routed.ref] } });
      const entry = expectPatchOk(
        await runPatch({
          store,
          patch: { key: MAIN_SESSION_KEY, model: routed.ref },
          loadGatewayModelCatalog: async () => [{ provider: routed.provider, id: routed.id, name: routed.row.name }],
        }),
      );
      // Stored as a pin, not flattened to "no override": the default is a
      // derivation that can move; the operator's choice must not.
      expect(entry.providerOverride).toBe(routed.provider);
      expect(entry.modelOverride).toBe(routed.id);
    } finally {
      setRoutingDbPathForTests(null);
      flushRouterCaches();
      fs.rmSync(dbDir, { recursive: true, force: true });
    }
  });

  test("an accepted same-model patch takes over a live voice call", async () => {
    const store: Record<string, SessionEntry> = {
      [MAIN_SESSION_KEY]: {
        sessionId: "sess",
        updatedAt: 1,
        providerOverride: "openai",
        modelOverride: "gpt-5.2",
      } as SessionEntry,
    };
    beginVoiceRoutingSession({ sessionKey: MAIN_SESSION_KEY, instanceId: "call-1" });
    expect(shouldVoiceRouteOverrideSessionModel(MAIN_SESSION_KEY)).toBe(true);

    expectPatchOk(
      await runPatch({
        store,
        patch: { key: MAIN_SESSION_KEY, model: "openai/gpt-5.2" },
        loadGatewayModelCatalog: async () => [{ provider: "openai", id: "gpt-5.2", name: "gpt-5.2" }],
      }),
    );

    expect(shouldVoiceRouteOverrideSessionModel(MAIN_SESSION_KEY)).toBe(false);
  });

  test("a rejected model patch does not take over a live voice call", async () => {
    beginVoiceRoutingSession({ sessionKey: MAIN_SESSION_KEY, instanceId: "call-1" });

    const result = await runPatch({
      cfg: createAllowlistedAnthropicModelCfg(),
      patch: { key: MAIN_SESSION_KEY, model: "openai/not-allowed" },
      loadGatewayModelCatalog: async () => [{ provider: "openai", id: "gpt-5.2", name: "gpt-5.2" }],
    });

    expect(result.ok).toBe(false);
    expect(shouldVoiceRouteOverrideSessionModel(MAIN_SESSION_KEY)).toBe(true);
  });

  test.each([
    {
      name: "accepts explicit allowlisted provider/model refs from sessions.patch",
      catalog: [
        { provider: "anthropic", id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
        { provider: "anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
      ],
    },
  ])("$name", async ({ catalog }) => {
    const entry = expectPatchOk(
      await runPatch({
        cfg: createAllowlistedAnthropicModelCfg(),
        patch: { key: MAIN_SESSION_KEY, model: "anthropic/claude-sonnet-4-6" },
        loadGatewayModelCatalog: async () => catalog,
      }),
    );
    expect(entry.providerOverride).toBe("anthropic");
    expect(entry.modelOverride).toBe("claude-sonnet-4-6");
  });

  test("accepts an uncurated provider's allowlisted ref absent from the bundled catalog", async () => {
    const entry = expectPatchOk(
      await runPatch({
        cfg: { agents: { defaults: { models: { "custom-proxy/some-model": {} } } } } as PlayerOneConfig,
        patch: { key: MAIN_SESSION_KEY, model: "custom-proxy/some-model" },
        loadGatewayModelCatalog: async () => [
          { provider: "anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
        ],
      }),
    );
    expect(entry.providerOverride).toBe("custom-proxy");
    expect(entry.modelOverride).toBe("some-model");
  });

  test("accepts a catalogue model when another model carries per-model settings", async () => {
    const cfg = {
      agents: {
        defaults: {
          models: {
            "openai-codex/gpt-5.6-terra": { params: { thinking: "high" } },
          },
        },
      },
    } as PlayerOneConfig;

    const entry = expectPatchOk(
      await runPatch({
        cfg,
        patch: { key: MAIN_SESSION_KEY, model: "openai-codex/gpt-5.6-sol" },
        loadGatewayModelCatalog: async () => [
          { provider: "openai-codex", id: "gpt-5.6-sol", name: "GPT-5.6 Sol" },
          { provider: "openai-codex", id: "gpt-5.6-terra", name: "GPT-5.6 Terra" },
        ],
      }),
    );

    expect(entry.providerOverride).toBe("openai-codex");
    expect(entry.modelOverride).toBe("gpt-5.6-sol");
  });

  test("sets spawnDepth for subagent sessions", async () => {
    const entry = expectPatchOk(
      await runPatch({
        storeKey: "agent:main:subagent:child",
        patch: { key: "agent:main:subagent:child", spawnDepth: 2 },
      }),
    );
    expect(entry.spawnDepth).toBe(2);
  });

  test("sets spawnedBy for ACP sessions", async () => {
    const entry = expectPatchOk(
      await runPatch({
        storeKey: "agent:main:acp:child",
        patch: {
          key: "agent:main:acp:child",
          spawnedBy: "agent:main:main",
        },
      }),
    );
    expect(entry.spawnedBy).toBe("agent:main:main");
  });

  test("sets spawnedWorkspaceDir for subagent sessions", async () => {
    const entry = expectPatchOk(
      await runPatch({
        storeKey: "agent:main:subagent:child",
        patch: {
          key: "agent:main:subagent:child",
          spawnedWorkspaceDir: "/tmp/subagent-workspace",
        },
      }),
    );
    expect(entry.spawnedWorkspaceDir).toBe("/tmp/subagent-workspace");
  });

  test("sets an immutable subagent capability routing scope", async () => {
    const key = "agent:main:subagent:child";
    const entry = expectPatchOk(
      await runPatch({
        storeKey: key,
        patch: { key, subagentRoutingScope: " Reasoning " },
      }),
    );
    expect(entry.subagentRoutingScope).toBe("reasoning");

    const result = await runPatch({
      storeKey: key,
      store: { [key]: entry },
      patch: { key, subagentRoutingScope: "coding" },
    });
    expectPatchError(result, "subagentRoutingScope cannot be changed");
  });

  test("rejects invalid subagent capability routing scopes", async () => {
    const key = "agent:main:subagent:child";
    const existing = {
      sessionId: "session-child",
      updatedAt: Date.now(),
      subagentRoutingScope: "reasoning",
    } satisfies SessionEntry;

    expectPatchError(
      await runPatch({
        storeKey: key,
        store: { [key]: existing },
        patch: { key, subagentRoutingScope: null },
      }),
      "subagentRoutingScope cannot be cleared",
    );
    expectPatchError(
      await runPatch({
        patch: { key: MAIN_SESSION_KEY, subagentRoutingScope: "reasoning" },
      }),
      "subagentRoutingScope is only supported",
    );
    for (const invalidScope of ["agentic", "unknown-role"]) {
      expectPatchError(
        await runPatch({
          storeKey: key,
          patch: { key, subagentRoutingScope: invalidScope },
        }),
        "invalid subagentRoutingScope",
      );
    }
  });

  test("sets spawnDepth for ACP sessions", async () => {
    const entry = expectPatchOk(
      await runPatch({
        storeKey: "agent:main:acp:child",
        patch: { key: "agent:main:acp:child", spawnDepth: 2 },
      }),
    );
    expect(entry.spawnDepth).toBe(2);
  });

  test("rejects spawnDepth on non-subagent sessions", async () => {
    const result = await runPatch({
      patch: { key: MAIN_SESSION_KEY, spawnDepth: 1 },
    });
    expectPatchError(result, "spawnDepth is only supported");
  });

  test("records the origin of the turn that started a helper, for good", async () => {
    const key = "agent:main:subagent:child";
    const entry = expectPatchOk(await runPatch({ storeKey: key, patch: { key, messageOrigin: "contact" } }));
    expect(entry.messageOrigin).toBe("contact");
    // The same origin again is no change.
    expectPatchOk(await runPatch({ storeKey: key, store: { [key]: entry }, patch: { key, messageOrigin: "contact" } }));

    expectPatchError(
      await runPatch({ storeKey: key, store: { [key]: entry }, patch: { key, messageOrigin: null } }),
      "messageOrigin cannot be cleared once set",
    );
    expectPatchError(
      await runPatch({ storeKey: key, store: { [key]: entry }, patch: { key, messageOrigin: "operator" } }),
      "messageOrigin cannot be changed once set",
    );
  });

  // The review of lane G, G1: every later turn of a helper a scheduled turn started carries its jobs.
  test("records the scheduled jobs a helper's starting turn descends from, for good, and on helpers only", async () => {
    const key = "agent:main:subagent:child";
    const entry = expectPatchOk(
      await runPatch({ storeKey: key, patch: { key, messageOrigin: "operator", scheduledJobs: ["job-worker"] } }),
    );
    expect(entry.scheduledJobs).toEqual(["job-worker"]);
    expectPatchOk(
      await runPatch({ storeKey: key, store: { [key]: entry }, patch: { key, scheduledJobs: ["job-worker"] } }),
    );
    expectPatchError(
      await runPatch({ storeKey: key, store: { [key]: entry }, patch: { key, scheduledJobs: ["job-other"] } }),
      "scheduledJobs cannot be changed once set",
    );
    expectPatchError(
      await runPatch({ patch: { key: MAIN_SESSION_KEY, scheduledJobs: ["job-worker"] } }),
      "scheduledJobs is only supported",
    );
  });

  // A helper a timer's turn started carries who made that timer for good: the timer itself is gone once it fires.
  test("records the jobs' maker stamps with them, and never adds or changes one afterwards", async () => {
    const key = "agent:main:subagent:child";
    const stamps = { "timer-45s": { makerSessionKey: "agent:main:main", timer: true as const } };
    const entry = expectPatchOk(
      await runPatch({ storeKey: key, patch: { key, scheduledJobs: ["timer-45s"], scheduledJobMakers: stamps } }),
    );
    expect(entry.scheduledJobMakers).toEqual(stamps);
    const restated = expectPatchOk(
      await runPatch({
        storeKey: key,
        store: { [key]: entry },
        patch: { key, scheduledJobs: ["timer-45s"], scheduledJobMakers: { "timer-45s": { writtenBy: "operator" } } },
      }),
    );
    expect(restated.scheduledJobMakers).toEqual(stamps);
    expectPatchError(
      await runPatch({ storeKey: key, patch: { key, scheduledJobMakers: stamps } }),
      "scheduledJobMakers is set only with scheduledJobs",
    );
  });

  test("keeps a helper an older build stamped as outside: its origin cannot be set inside", async () => {
    const key = "agent:main:subagent:child";
    const legacy = { sessionId: "s-legacy", updatedAt: 1, operatorDeviceDenial: "channel-stranger" } as SessionEntry;
    expectPatchError(
      await runPatch({ storeKey: key, store: { [key]: legacy }, patch: { key, messageOrigin: "operator" } }),
      "messageOrigin cannot be changed once set",
    );
    expectPatchError(
      await runPatch({ storeKey: key, store: { [key]: legacy }, patch: { key, messageOrigin: null } }),
      "messageOrigin cannot be cleared once set",
    );
  });

  test("refuses an origin on an ordinary chat, or one that names no origin", async () => {
    expectPatchError(
      await runPatch({ patch: { key: MAIN_SESSION_KEY, messageOrigin: "contact" } }),
      "messageOrigin is only supported",
    );
    const key = "agent:main:subagent:child";
    expectPatchError(
      await runPatch({ storeKey: key, patch: { key, messageOrigin: "because" as never } }),
      "invalid messageOrigin",
    );
  });

  test("rejects spawnedWorkspaceDir on non-subagent sessions", async () => {
    const result = await runPatch({
      patch: { key: MAIN_SESSION_KEY, spawnedWorkspaceDir: "/tmp/nope" },
    });
    expectPatchError(result, "spawnedWorkspaceDir is only supported");
  });

  test("normalizes exec/send/group patches", async () => {
    const entry = expectPatchOk(
      await runPatch({
        patch: {
          key: MAIN_SESSION_KEY,
          execHost: " NODE ",
          execSecurity: " ALLOWLIST ",
          execAsk: " ON-MISS ",
          execNode: " worker-1 ",
          sendPolicy: "DENY" as unknown as "allow",
          groupActivation: "Always" as unknown as "mention",
        },
      }),
    );
    expect(entry.execHost).toBe("node");
    expect(entry.execSecurity).toBe("allowlist");
    expect(entry.execAsk).toBe("on-miss");
    expect(entry.execNode).toBe("worker-1");
    expect(entry.sendPolicy).toBe("deny");
    expect(entry.groupActivation).toBe("always");
  });

  test("rejects invalid execHost values", async () => {
    const result = await runPatch({
      patch: { key: MAIN_SESSION_KEY, execHost: "edge" },
    });
    expectPatchError(result, "invalid execHost");
  });

  test("rejects invalid sendPolicy values", async () => {
    const result = await runPatch({
      patch: { key: MAIN_SESSION_KEY, sendPolicy: "ask" as unknown as "allow" },
    });
    expectPatchError(result, "invalid sendPolicy");
  });

  test("rejects invalid groupActivation values", async () => {
    const result = await runPatch({
      patch: { key: MAIN_SESSION_KEY, groupActivation: "never" as unknown as "mention" },
    });
    expectPatchError(result, "invalid groupActivation");
  });

  test("allows target agent own model for subagent session even when missing from global allowlist", async () => {
    const cfg = makeKimiSubagentCfg({
      agentPrimaryModel: "synthetic/hf:moonshotai/Kimi-K2.5",
    });
    // The per-agent model chain is owned by the routing store; only the runtime
    // migrates agents.list[].model into it, so a unit test has to seed the rule
    // itself or the agent resolves to the platform default.
    seedRoutingDefaultChain(["anthropic/claude-sonnet-4-6"]);
    writeRoutingTable({
      rules: [
        {
          id: "agent-kimi",
          when: [{ provider: "agent", value: "kimi" }],
          use: { models: [SUBAGENT_MODEL] },
        },
      ],
      default: { models: ["anthropic/claude-sonnet-4-6"] },
    });

    const entry = await applySubagentModelPatch(cfg);
    // The subject: the target agent's OWN model is ACCEPTED past the global
    // allowlist. Before the concrete-pick-pins ruling (#488) the patch was
    // then flattened to "no override" because it equalled the agent default;
    // now the pick is stored as a pin -- the default is a derivation that can
    // move, the operator's choice must not move with it.
    expect(entry.providerOverride).toBe("synthetic");
    expect(entry.modelOverride).toBe("hf:moonshotai/Kimi-K2.5");
  });

  test("allows target agent subagents.model for subagent session even when missing from global allowlist", async () => {
    const cfg = makeKimiSubagentCfg({
      agentPrimaryModel: "anthropic/claude-sonnet-4-6",
      agentSubagentModel: SUBAGENT_MODEL,
    });

    const entry = await applySubagentModelPatch(cfg);
    expect(entry.providerOverride).toBe("synthetic");
    expect(entry.modelOverride).toBe("hf:moonshotai/Kimi-K2.5");
  });

  test("allows global defaults.subagents.model for subagent session even when missing from global allowlist", async () => {
    const cfg = makeKimiSubagentCfg({
      agentPrimaryModel: "anthropic/claude-sonnet-4-6",
      defaultsSubagentModel: SUBAGENT_MODEL,
    });

    const entry = await applySubagentModelPatch(cfg);
    expect(entry.providerOverride).toBe("synthetic");
    expect(entry.modelOverride).toBe("hf:moonshotai/Kimi-K2.5");
  });
});

describe("an agent's pin is strict about the catalogue; the operator's is not", () => {
  const CATALOG = async () => [
    { provider: "anthropic", id: "claude-sonnet-4-6", name: "sonnet" },
    { provider: "anthropic", id: "claude-opus-4-8", name: "opus" },
  ];

  test("refuses an agent's pin on a catalogue row whose provider has no account connected", async () => {
    // [BEHAVIOUR, tenant-1a2b3c4e 0.3.219 shakedown A3] The row was in the
    // catalogue, so the pin was written, and every run after it walked the
    // chain. An instance with accounts (here: one, for anthropic) refuses the
    // agent's pin to a provider with none; the operator's pin is untouched.
    authStoreMock.store = {
      version: 1,
      profiles: { "anthropic:default": { type: "api_key", provider: "anthropic", key: "sk-test" } },
      usageStats: {},
    };
    const catalogue = async () => [
      { provider: "anthropic", id: "claude-opus-4-8", name: "opus" },
      { provider: "nobody", id: "ghost-1", name: "ghost" },
    ];
    const refused = await runPatch({
      patch: { key: MAIN_SESSION_KEY, model: "nobody/ghost-1", initiatedBy: "agent" },
      store: liveMainSession(),
      loadGatewayModelCatalog: catalogue,
    });
    const entry = expectPatchOk(refused);
    expect(refused.ok && refused.modelRefused).toMatchObject({
      kind: "PROVIDER_NOT_CONNECTED",
      candidate: "nobody/ghost-1",
    });
    expect(String((refused as { modelRefused?: { message?: string } }).modelRefused?.message)).toContain(
      "no account connected",
    );
    expect(entry.modelOverride).toBeUndefined();

    // The control: the connected provider's row still pins.
    const pinned = await runPatch({
      patch: { key: MAIN_SESSION_KEY, model: "anthropic/claude-opus-4-8", initiatedBy: "agent" },
      store: liveMainSession(),
      loadGatewayModelCatalog: catalogue,
    });
    expect(expectPatchOk(pinned).modelOverride).toBe("claude-opus-4-8");
    expect(pinned.ok && pinned.modelRefused).toBeUndefined();

    // And the operator's pin to the same row is theirs to make.
    const operator = await runPatch({
      patch: { key: MAIN_SESSION_KEY, model: "nobody/ghost-1" },
      loadGatewayModelCatalog: catalogue,
    });
    expect(expectPatchOk(operator).modelOverride).toBe("ghost-1");
  });

  test("refuses an agent's pin on a model the catalogue does not carry, by name", async () => {
    const result = await runPatch({
      patch: { key: MAIN_SESSION_KEY, model: "anthropic/claude-imaginary-9", initiatedBy: "agent" },
      store: liveMainSession(),
      loadGatewayModelCatalog: CATALOG,
    });
    const entry = expectPatchOk(result);

    expect(result.ok && result.modelRefused).toMatchObject({
      kind: "MODEL_NOT_IN_CATALOGUE",
      candidate: "anthropic/claude-imaginary-9",
    });
    expect(String((result as { modelRefused?: { message?: string } }).modelRefused?.message)).toContain(
      "claude-imaginary-9",
    );
    // Refused means NOT pinned: nothing was substituted and nothing was written.
    expect(entry.modelOverride).toBeUndefined();
  });

  test("leaves the OPERATOR free to pin ahead of a stale catalogue", async () => {
    // `buildAllowedModelSet` trusts explicit operator intent even when the
    // bundled catalogue has not caught up; narrowing that is not this work.
    const result = await runPatch({
      patch: { key: MAIN_SESSION_KEY, model: "anthropic/claude-imaginary-9" },
      loadGatewayModelCatalog: CATALOG,
    });
    const entry = expectPatchOk(result);

    expect((result as { modelRefused?: unknown }).modelRefused).toBeUndefined();
    expect(entry.modelOverride).toBe("claude-imaginary-9");
  });

  test("admits an agent's pin on a model the catalogue does carry", async () => {
    const result = await runPatch({
      patch: { key: MAIN_SESSION_KEY, model: "anthropic/claude-opus-4-8", initiatedBy: "agent" },
      store: liveMainSession(),
      loadGatewayModelCatalog: CATALOG,
    });
    const entry = expectPatchOk(result);

    expect((result as { modelRefused?: unknown }).modelRefused).toBeUndefined();
    expect(entry.modelOverride).toBe("claude-opus-4-8");
    expect(entry.modelInitiatedBy).toBe("agent");
  });

  test("fails OPEN on an empty catalogue rather than refusing every agent pin", async () => {
    const result = await runPatch({
      patch: { key: MAIN_SESSION_KEY, model: "anthropic/claude-imaginary-9", initiatedBy: "agent" },
      store: liveMainSession(),
      loadGatewayModelCatalog: async () => [],
    });
    const entry = expectPatchOk(result);

    expect((result as { modelRefused?: unknown }).modelRefused).toBeUndefined();
    expect(entry.modelOverride).toBe("claude-imaginary-9");
  });
  test("autoModel starts a chat with no pin on Auto, as an agent's start", async () => {
    const entry = expectPatchOk(
      await runPatch({
        storeKey: "agent:main:subagent:child",
        patch: { key: "agent:main:subagent:child", autoModel: true },
      }),
    );
    expect(entry.autoModelPending).toBe(true);
    // Only agents start a chat on Auto through sessions.patch, and their start never overrides the operator's rule.
    expect(entry.autoModelStartedByAgent).toBe(true);
  });

  test.each([
    ["routing's own", null],
    ["a named", "anthropic/claude-opus-4-8"],
  ])("%s model ends a start on Auto that no turn has used yet", async (_name, model) => {
    const started = { sessionId: "s1", updatedAt: 1, autoModelPending: true, autoModelStartedByAgent: true } as const;
    const change = async (patch: Record<string, unknown>) =>
      expectPatchOk(
        await runPatch({
          store: { [MAIN_SESSION_KEY]: { ...started } },
          patch: { key: MAIN_SESSION_KEY, ...patch },
          loadGatewayModelCatalog: CATALOG,
        }),
      );
    const entry = await change({ model });
    expect(entry).not.toHaveProperty("autoModelPending");
    expect(entry).not.toHaveProperty("autoModelStartedByAgent");
    expect(await change({ thinkingLevel: null })).toMatchObject({ autoModelPending: true });
  });

  test("autoModel is refused beside a named model or effort", async () => {
    expectPatchError(
      await runPatch({ patch: { key: MAIN_SESSION_KEY, autoModel: true, model: "anthropic/claude-opus-5-5" } }),
      "autoModel chooses the model and the effort",
    );
    expectPatchError(
      await runPatch({ patch: { key: MAIN_SESSION_KEY, autoModel: true, thinkingLevel: "high" } }),
      "autoModel chooses the model and the effort",
    );
  });

  test("autoModel is refused on a pinned chat", async () => {
    const store: Record<string, SessionEntry> = {
      [MAIN_SESSION_KEY]: {
        sessionId: "s1",
        updatedAt: 1,
        providerOverride: "anthropic",
        modelOverride: "claude-opus-5-5",
      },
    };
    expectPatchError(
      await runPatch({ store, patch: { key: MAIN_SESSION_KEY, autoModel: true } }),
      "pinned to anthropic/claude-opus-5-5",
    );
  });

  test("autoModel is refused while no decision model can answer", async () => {
    autoMock.unavailable = "Auto needs a decision model connected";
    expectPatchError(
      await runPatch({ patch: { key: MAIN_SESSION_KEY, autoModel: true } }),
      "Auto needs a decision model connected",
    );
  });
});

describe("an account named with the model (model@account)", () => {
  const catalogue = async () => [{ provider: "anthropic", id: "claude-sonnet-4-6", name: "sonnet" }];
  const accounts = () => ({
    version: 1,
    profiles: {
      "anthropic:d1": {
        type: "oauth",
        provider: "anthropic",
        access: "at",
        refresh: "rt",
        expires: Date.now() + 3_600_000,
      },
      "openai:work": { type: "api_key", provider: "openai", key: "sk-x" },
    },
  });

  test("is the session's account, named on purpose, so the placer never replaces it", async () => {
    authStoreMock.store = accounts();
    const entry = expectPatchOk(
      await runPatch({
        cfg: createAllowlistedAnthropicModelCfg(),
        store: liveMainSession(),
        patch: { key: MAIN_SESSION_KEY, model: "anthropic/claude-sonnet-4-6@anthropic:d1" },
        loadGatewayModelCatalog: catalogue,
      }),
    );
    expect(entry).toMatchObject({
      providerOverride: "anthropic",
      modelOverride: "claude-sonnet-4-6",
      authProfileOverride: "anthropic:d1",
      authProfileOverrideSource: "user",
    });
  });

  test("a spawned helper's inherited account is a user pin labeled as the spawn's", async () => {
    authStoreMock.store = accounts();
    const childKey = "agent:main:subagent:child";
    const entry = expectPatchOk(
      await runPatch({
        cfg: createAllowlistedAnthropicModelCfg(),
        storeKey: childKey,
        store: { [childKey]: { sessionId: "s-child", updatedAt: 1, spawnedBy: MAIN_SESSION_KEY } },
        patch: { key: childKey, model: "anthropic/claude-sonnet-4-6@anthropic:d1", accountPinSource: "spawn" },
        loadGatewayModelCatalog: catalogue,
      }),
    );
    // Stored as `user`, so every routing reader (and a build without the label) binds it exactly as one.
    expect(entry).toMatchObject({
      authProfileOverride: "anthropic:d1",
      authProfileOverrideSource: "user",
      authProfileOverrideSpawned: true,
    });
    expect(isSpawnedAccountPin(entry)).toBe(true);
  });

  test("the spawn's label is ignored on a chat no spawn made: the pick stays the user's", async () => {
    authStoreMock.store = accounts();
    const entry = expectPatchOk(
      await runPatch({
        cfg: createAllowlistedAnthropicModelCfg(),
        store: liveMainSession(),
        patch: { key: MAIN_SESSION_KEY, model: "anthropic/claude-sonnet-4-6@anthropic:d1", accountPinSource: "spawn" },
        loadGatewayModelCatalog: catalogue,
      }),
    );
    expect(entry).toMatchObject({ authProfileOverride: "anthropic:d1", authProfileOverrideSource: "user" });
    expect(entry.authProfileOverrideSpawned).toBeUndefined();
  });

  test("a later pick in a spawned helper's chat, with no spawn label, is the user's", async () => {
    authStoreMock.store = accounts();
    const childKey = "agent:main:subagent:child";
    const entry = expectPatchOk(
      await runPatch({
        cfg: createAllowlistedAnthropicModelCfg(),
        storeKey: childKey,
        store: {
          [childKey]: {
            sessionId: "s-child",
            updatedAt: 1,
            spawnedBy: MAIN_SESSION_KEY,
            authProfileOverride: "anthropic:d1",
            authProfileOverrideSource: "user",
            authProfileOverrideSpawned: true,
          },
        },
        patch: { key: childKey, model: "anthropic/claude-sonnet-4-6@anthropic:d1" },
        loadGatewayModelCatalog: catalogue,
      }),
    );
    expect(entry.authProfileOverrideSource).toBe("user");
    expect(entry.authProfileOverrideSpawned).toBeUndefined();
  });

  test("is refused when no account of the model's provider has that id", async () => {
    authStoreMock.store = accounts();
    for (const named of ["anthropic:missing", "openai:work"]) {
      expectPatchError(
        await runPatch({
          cfg: createAllowlistedAnthropicModelCfg(),
          store: liveMainSession(),
          patch: { key: MAIN_SESSION_KEY, model: `anthropic/claude-sonnet-4-6@${named}` },
          loadGatewayModelCatalog: catalogue,
        }),
        `unknown account: ${named}`,
      );
    }
  });

  test("is refused when the account's own model list (a per-key router) lacks the model (T-1207 step 4)", async () => {
    authStoreMock.store = accounts();
    await recordAccountModelList("anthropic", "anthropic:d1", {
      models: [
        {
          id: "claude-opus-5-5",
          name: "opus",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 8192,
          maxTokens: 4096,
        },
      ],
      fetchedAt: 1,
    });
    try {
      expectPatchError(
        await runPatch({
          cfg: createAllowlistedAnthropicModelCfg(),
          store: liveMainSession(),
          patch: { key: MAIN_SESSION_KEY, model: "anthropic/claude-sonnet-4-6@anthropic:d1" },
          loadGatewayModelCatalog: catalogue,
        }),
        'account "anthropic:d1" does not serve model "anthropic/claude-sonnet-4-6"',
      );
    } finally {
      resetAccountModelListsForTests();
    }
  });
});
