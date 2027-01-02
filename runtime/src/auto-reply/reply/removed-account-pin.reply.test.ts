import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicSubscriptionPlugin from "../../../extensions/anthropic-subscription/index.js";
import anthropicPlugin from "../../../extensions/anthropic/index.js";
import ollamaPlugin from "../../../extensions/ollama/index.js";
import openaiPlugin from "../../../extensions/openai/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import { withTempHome } from "../../../test/helpers/temp-home.js";
import { resolveAgentDir } from "../../agents/agent-scope.js";
import * as authProfilesModule from "../../agents/auth-profiles.js";
import { recheckAuthSingleStoreEnabled } from "../../agents/auth-profiles/paths.js";
import { deleteAuthProfile } from "../../agents/auth-profiles/profiles.js";
import * as autoModelRun from "../../agents/auto-model/run.js";
import { runBtwSideQuestion } from "../../agents/btw.js";
import { FailoverError } from "../../agents/failover-error.js";
import { loadModelCatalog } from "../../agents/model-catalog.js";
import { isModelFallbackFailureError, serializeOwnersModelFailure } from "../../agents/model-fallback-failure.js";
import { refusalCardOf } from "../../agents/no-answer/refusal-card.js";
import { getProvider, setProvidersDbPathForTests, upsertProvider } from "../../agents/providers/store.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
} from "../../agents/providers/virtual-account-adapter.js";
import { resolveActivePoolForContext, sessionRowPoolInput } from "../../agents/routing/active-pool.js";
import { observePoolFence, ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL } from "../../agents/routing/pool-fence-seen.js";
import { UNREADABLE_ACCOUNT_POOL_ID, writeAccountPool } from "../../agents/routing/pools-store.js";
import {
  reconcilePendingRouterDrops,
  recordRemovedAccounts,
  ROUTER_DROP_CONFIRM_MS,
} from "../../agents/routing/removed-accounts.js";
import { flushRouterCaches } from "../../agents/routing/router.js";
import { setInheritedOperatorPoolProver } from "../../agents/routing/session-pool-rule.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } from "../../agents/routing/store.js";
import { CONTACT_FAILURE_TEXT } from "../../canon/contact-failure.js";
import type { PlayerOneConfig } from "../../config/config.js";
import {
  clearSessionStoreCacheForTest,
  loadSessionStore,
  resolveMainSessionKey,
  type SessionEntry,
} from "../../config/sessions.js";
import { deliverOutboundPayloads } from "../../infra/outbound/deliver.js";
import { runSentryOnce } from "../../infra/sentry-runner.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { createProject, setSessionProjectId } from "../../projects/store.js";
import { createTestRegistry } from "../../test-utils/channel-plugins.js";
import { getReplyFromConfig } from "../reply.js";
import type { MsgContext, TemplateContext } from "../templating.js";
import { createFollowupRunner } from "./followup-runner.js";
import { resolveReplyDirectives } from "./get-reply-directives.js";
import { clearFollowupQueue, getFollowupQueueDepth, scheduleFollowupDrain } from "./queue.js";
import { createMockFollowupRun, createMockTypingController } from "./test-helpers.js";

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin, anthropicSubscriptionPlugin, openaiPlugin, ollamaPlugin]);

const piEmbeddedMock = vi.hoisted(() => ({
  abortEmbeddedPiRun: vi.fn().mockReturnValue(false),
  runEmbeddedPiAgent: vi.fn(),
  queueEmbeddedPiMessage: vi.fn().mockReturnValue(false),
  resolveEmbeddedSessionLane: (key: string) => `session:${key.trim() || "main"}`,
  isEmbeddedPiRunActive: vi.fn().mockReturnValue(false),
  isEmbeddedPiRunStreaming: vi.fn().mockReturnValue(false),
}));

vi.mock("../../agents/pi-embedded.js", () => piEmbeddedMock);
vi.mock("../../agents/model-catalog.js", () => ({
  loadModelCatalog: vi.fn(),
}));
vi.mock("../../infra/outbound/deliver.js", () => ({
  deliverOutboundPayloads: vi.fn().mockResolvedValue(undefined),
}));

const cards = vi.hoisted(
  () => [] as Array<{ sessionKey: string; rawError?: string; cardOnly?: boolean; failure?: unknown }>,
);
vi.mock("../../gateway/chat-request-failure.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/chat-request-failure.js")>()),
  persistChatRequestFailureInSessionLane: async (params: (typeof cards)[number]) => {
    cards.push(params);
    return { ok: true };
  },
}));

function replyTexts(result: Awaited<ReturnType<typeof getReplyFromConfig>>): string[] {
  if (!result) {
    return [];
  }
  const list = Array.isArray(result) ? result : [result];
  return list.map((item) => item.text ?? "").filter(Boolean);
}

function seedEnv(params: {
  home: string;
  sessionKey: string;
  entry: SessionEntry;
  authStore: authProfilesModule.AuthProfileStore;
  poolAccounts?: string[];
  routingModels?: string[];
  routingAuto?: boolean;
  removedProfiles?: string[];
}) {
  const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(params.home, ".1p");
  fs.mkdirSync(stateDir, { recursive: true });
  setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
  setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
  setProvidersDbPathForTests(path.join(params.home, "providers.db"));

  if (!getProvider("anthropic")) {
    upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
  }
  if (!getProvider("openai")) {
    upsertProvider({ id: "openai", type: "openai", enabled: true, discovery: false }, "operator");
  }

  const storePath = path.join(params.home, "sessions.json");
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  fs.writeFileSync(storePath, JSON.stringify({ [params.sessionKey]: params.entry }, null, 2));

  const cfg = {
    agents: {
      defaults: {
        workspace: path.join(params.home, "player-one"),
      },
    },
    channels: { telegram: { allowFrom: ["*"] } },
    // The person writing is the owner, who reads the full reason.
    commands: { ownerAllowFrom: ["+1004"] },
    session: { store: storePath, mainKey: "main" },
  } as PlayerOneConfig;

  authProfilesModule.saveAuthProfileStore(params.authStore);
  authProfilesModule.saveAuthProfileStore(params.authStore, resolveAgentDir(cfg, "main"));

  if (params.poolAccounts) {
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: params.poolAccounts,
      strategy: { kind: "inherit" },
    });
  }
  if (params.removedProfiles && params.removedProfiles.length > 0) {
    recordRemovedAccounts(params.removedProfiles, "operator", Date.UTC(2026, 11, 21));
  }
  writeRoutingTable({
    default: {
      ...(params.routingAuto ? { auto: true } : {}),
      models: params.routingModels ?? ["anthropic/claude-opus-5-6", "openai/gpt-5.5"],
    },
  });
  flushRouterCaches();

  return { cfg, storePath };
}

const BOTH_STOPS_KEY = "agent:main:main";
const BOTH_STOPS_REMOVED = "anthropic:removed-both-stops";

/**
 * A chat set to a removed account, on an inherited pool whose starting chat can't be read and whose project allows
 * only the Default Pool: both reasons to stop hold. Both pools hold a live account of the same provider and one of
 * another, so without a stop there is an account that could answer.
 */
function seedBothStops(home: string) {
  const liveSibling = "anthropic:live-sibling";
  const openaiProfile = "openai:live-key";
  const entry: SessionEntry = {
    sessionId: "s-both-stops",
    updatedAt: Date.now(),
    poolId: "inherited-pool",
    poolAssignedBy: "inherited",
    providerOverride: "anthropic",
    modelOverride: "claude-opus-5-6",
    authProfileOverride: BOTH_STOPS_REMOVED,
    authProfileOverrideSource: "user",
  };
  const seeded = seedEnv({
    home,
    sessionKey: BOTH_STOPS_KEY,
    entry,
    authStore: {
      version: 1,
      profiles: {
        [liveSibling]: { type: "api_key", provider: "anthropic", key: "sk-live" }, // secret-scan-ok
        [openaiProfile]: { type: "api_key", provider: "openai", key: "sk-openai" }, // secret-scan-ok
      },
      accountPlace: { [liveSibling]: "routable", [openaiProfile]: "routable" },
    },
    poolAccounts: [liveSibling, openaiProfile],
    removedProfiles: [BOTH_STOPS_REMOVED],
    routingModels: ["openai/gpt-5.5"],
  });
  writeAccountPool({
    id: "inherited-pool",
    name: "Inherited Pool",
    isDefault: false,
    accountOrder: [liveSibling, openaiProfile],
    strategy: { kind: "inherit" },
  });
  const project = createProject({ name: "Default Pool Project", allowedPools: ["default"] });
  setSessionProjectId(BOTH_STOPS_KEY, project.id);
  setInheritedOperatorPoolProver({ prove: () => ({ kind: "unreadable" }) });
  flushRouterCaches();
  // The pool really can't be confirmed for this chat, so its stop applies beside the removed account's.
  expect(
    resolveActivePoolForContext({
      ...sessionRowPoolInput(entry, { sessionKey: BOTH_STOPS_KEY }),
      agentId: "main",
      projectId: project.id,
    }).poolId,
  ).toBe(UNREADABLE_ACCOUNT_POOL_ID);
  return { ...seeded, entry };
}

function expectBothStopsChoiceKept(storePath: string) {
  expect(loadSessionStore(storePath, "test")[BOTH_STOPS_KEY]).toMatchObject({
    providerOverride: "anthropic",
    modelOverride: "claude-opus-5-6",
    authProfileOverride: BOTH_STOPS_REMOVED,
    authProfileOverrideSource: "user",
  });
}

describe("removed account pins through the real reply pipeline", () => {
  let prevSingleStore: string | undefined;

  beforeEach(() => {
    prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "1";
    recheckAuthSingleStoreEnabled();
    vi.clearAllMocks();
    clearSessionStoreCacheForTest();
    vi.mocked(loadModelCatalog).mockResolvedValue([]);
    piEmbeddedMock.runEmbeddedPiAgent.mockResolvedValue({
      payloads: [{ text: "fallback-answered" }],
      meta: {
        durationMs: 5,
        agentMeta: { sessionId: "s", provider: "openai", model: "gpt-5.5" },
      },
    });
  });

  afterEach(() => {
    setInheritedOperatorPoolProver(undefined);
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

  it("a picked account that was removed, another account of its provider in the pool: refuses once with neutral wording, runs no fallback and keeps authProfileOverride", async () => {
    await withTempHome(async (home) => {
      const sessionKey = "agent:main:main";
      const removedProfile = "anthropic:alice@example.com";
      const liveProfile = "anthropic:live-sibling";
      const fallbackProfile = "openai:fallback-key";

      const { cfg, storePath } = seedEnv({
        home,
        sessionKey,
        entry: {
          sessionId: "s-a1",
          updatedAt: Date.now(),
          providerOverride: "anthropic",
          modelOverride: "claude-opus-5-6",
          authProfileOverride: removedProfile,
          authProfileOverrideSource: "user",
        },
        authStore: {
          version: 1,
          profiles: {
            [liveProfile]: { type: "api_key", provider: "anthropic", key: "sk-live" }, // secret-scan-ok
            [fallbackProfile]: { type: "api_key", provider: "openai", key: "sk-fb" }, // secret-scan-ok
          },
          accountPlace: { [liveProfile]: "routable", [fallbackProfile]: "routable" },
        },
        poolAccounts: [liveProfile, fallbackProfile],
        removedProfiles: [removedProfile],
      });

      const res = await getReplyFromConfig(
        {
          Body: "hello",
          From: "+1004",
          SenderId: "+1004",
          To: "+2000",
          MessageSid: "msg-a1",
          Provider: "telegram",
          SessionKey: sessionKey,
        },
        {},
        cfg,
      );

      const texts = replyTexts(res);
      expect(texts).toHaveLength(1);
      expect(texts[0]).toContain("Claude");
      expect(texts[0]).toContain("2026-12-21");
      expect(texts[0]).toContain("Nothing else was tried");
      expect(texts[0]).not.toContain("alice@example.com");
      expect(texts[0]).not.toContain(removedProfile);
      expect(piEmbeddedMock.runEmbeddedPiAgent).not.toHaveBeenCalled();

      const persisted = loadSessionStore(storePath, "test");
      expect(persisted[sessionKey]?.authProfileOverride).toBe(removedProfile);
      expect(persisted[sessionKey]?.authProfileOverrideSource).toBe("user");
      expect(persisted[sessionKey]?.modelOverride).toBe("claude-opus-5-6");
    });
  });

  it("a picked account that was removed, no other account of its provider in the pool: refuses instead of dropping the model pin to default", async () => {
    await withTempHome(async (home) => {
      const sessionKey = "agent:main:main";
      const removedProfile = "anthropic:removed-last";
      const fallbackProfile = "openai:fallback-key";

      const { cfg, storePath } = seedEnv({
        home,
        sessionKey,
        entry: {
          sessionId: "s-a2",
          updatedAt: Date.now(),
          providerOverride: "anthropic",
          modelOverride: "claude-opus-5-6",
          authProfileOverride: removedProfile,
          authProfileOverrideSource: "user",
        },
        authStore: {
          version: 1,
          profiles: {
            [fallbackProfile]: { type: "api_key", provider: "openai", key: "sk-fb" }, // secret-scan-ok
          },
          accountPlace: { [fallbackProfile]: "routable" },
        },
        poolAccounts: [fallbackProfile],
        removedProfiles: [removedProfile],
      });

      const res = await getReplyFromConfig(
        {
          Body: "hello",
          From: "+1004",
          SenderId: "+1004",
          To: "+2000",
          MessageSid: "msg-a2",
          Provider: "telegram",
          SessionKey: sessionKey,
        },
        {},
        cfg,
      );

      const texts = replyTexts(res);
      expect(texts).toHaveLength(1);
      expect(texts[0]).toContain("2026-12-21");
      expect(texts[0]).toContain("Nothing else was tried");
      expect(piEmbeddedMock.runEmbeddedPiAgent).not.toHaveBeenCalled();

      const persisted = loadSessionStore(storePath, "test");
      expect(persisted[sessionKey]?.authProfileOverride).toBe(removedProfile);
      expect(persisted[sessionKey]?.modelOverride).toBe("claude-opus-5-6");
    });
  });

  it("a picked router account its router no longer lists: another answers and the pick is kept, and once that is confirmed the chat stops", async () => {
    await withTempHome(async (home) => {
      const sessionKey = "agent:main:main";
      const picked = "anthropic:via:cliproxy:a1";
      const other = "openai:other-key";
      const { cfg, storePath } = seedEnv({
        home,
        sessionKey,
        entry: {
          sessionId: "s-router-drop",
          updatedAt: Date.now(),
          thinkingLevel: "low",
          providerOverride: "anthropic",
          modelOverride: "claude-opus-5-6",
          authProfileOverride: picked,
          authProfileOverrideSource: "user",
        },
        authStore: {
          version: 1,
          profiles: { [other]: { type: "api_key", provider: "openai", key: "sk-other" } }, // secret-scan-ok
          accountPlace: { [other]: "routable" },
        },
        poolAccounts: [other],
        routingModels: ["openai/gpt-5.5[high]"],
      });
      const start = Date.UTC(2026, 0, 5, 8, 0, 0);
      const listedWithoutIt = (now: number) =>
        reconcilePendingRouterDrops({
          connectionProfileId: "cliproxy:default",
          liveProfileIds: new Set(),
          listedIdentities: new Set(),
          newlyMissing: [{ profileId: picked, identityHash: "identity of a1" }],
          now,
        });
      const say = async (sid: string) =>
        replyTexts(
          await getReplyFromConfig(
            {
              Body: "hello",
              From: "+1004",
              To: "+2000",
              MessageSid: sid,
              Provider: "telegram",
              SessionKey: sessionKey,
            },
            {},
            cfg,
          ),
        );
      const pickKept = () =>
        expect(loadSessionStore(storePath, "test")[sessionKey]).toMatchObject({
          providerOverride: "anthropic",
          modelOverride: "claude-opus-5-6",
          authProfileOverride: picked,
          authProfileOverrideSource: "user",
        });

      listedWithoutIt(start);
      const passedOver = await say("msg-drop-1");
      expect(passedOver.join("\n")).toContain("the router doesn't list the account picked for this chat right now");
      expect(piEmbeddedMock.runEmbeddedPiAgent).toHaveBeenCalledTimes(1);
      // The chat's effort level belongs to its picked model, which keeps it: the one that answers runs at its own.
      expect(piEmbeddedMock.runEmbeddedPiAgent.mock.calls[0]?.[0]).toMatchObject({
        provider: "openai",
        thinkLevel: "high",
      });
      expect(loadSessionStore(storePath, "test")[sessionKey]?.thinkingLevel).toBe("low");
      pickKept();

      expect(listedWithoutIt(start + ROUTER_DROP_CONFIRM_MS)).toBe(1);
      const stopped = await say("msg-drop-2");
      expect(stopped.join("\n")).toContain("which was removed on 2026-01-05");
      expect(piEmbeddedMock.runEmbeddedPiAgent).toHaveBeenCalledTimes(1);
      pickKept();
    });
  });

  it.each([
    { what: "a chat with only an account picked", parentKey: undefined, told: true },
    { what: "a thread on its parent's pick", parentKey: "agent:main:main", told: true },
    // Others read a group's thread too, so the line is for the owner's own chats.
    { what: "a group's thread on its parent's pick", parentKey: "agent:main:telegram:group:-1001", told: false },
  ])(
    "$what: another account answers while the router doesn't list it, said once: $told",
    async ({ parentKey, told }) => {
      await withTempHome(async (home) => {
        const picked = "anthropic:via:cliproxy:a1";
        const other = "anthropic:other-key";
        const sessionKey = parentKey ? `${parentKey}:thread:7` : "agent:main:main";
        const pick: SessionEntry = {
          sessionId: "s-pick",
          updatedAt: Date.now(),
          ...(parentKey ? { providerOverride: "anthropic", modelOverride: "claude-opus-5-6" } : {}),
          authProfileOverride: picked,
          authProfileOverrideSource: "user",
        };
        const pickKey = parentKey ?? sessionKey;
        const authStore = (ids: string[]): authProfilesModule.AuthProfileStore => ({
          version: 1,
          profiles: Object.fromEntries(
            ids.map((id) => [id, { type: "api_key" as const, provider: "anthropic", key: `sk-${id.length}` }]), // secret-scan-ok
          ),
          accountPlace: Object.fromEntries(ids.map((id) => [id, "routable" as const])),
        });
        const { cfg, storePath } = seedEnv({
          home,
          sessionKey: pickKey,
          entry: pick,
          authStore: authStore([other]),
          poolAccounts: [other],
          routingModels: ["anthropic/claude-opus-5-6"],
        });
        reconcilePendingRouterDrops({
          connectionProfileId: "cliproxy:default",
          liveProfileIds: new Set(),
          listedIdentities: new Set(),
          newlyMissing: [{ profileId: picked, identityHash: "identity of a1" }],
        });
        piEmbeddedMock.runEmbeddedPiAgent.mockResolvedValue({
          payloads: [{ text: "answered" }],
          meta: { durationMs: 5, agentMeta: { sessionId: "s-pick", provider: "anthropic", model: "claude-opus-5-6" } },
        });
        /** One message, with its whole reply delivered. */
        const say = async (sid: string) => {
          const result = await getReplyFromConfig(
            {
              Body: "hello",
              From: "+1004",
              To: "+2000",
              MessageSid: sid,
              Provider: "telegram",
              SessionKey: sessionKey,
              ...(parentKey ? { ParentSessionKey: parentKey } : {}),
            },
            {},
            cfg,
          );
          for (const payload of [result ?? []].flat()) {
            await payload.onDelivered?.();
          }
          return replyTexts(result).join("\n");
        };
        const notice = /router doesn't list the account picked for this chat right now/iu;

        expect(notice.test(await say("msg-told-1"))).toBe(told);
        expect(piEmbeddedMock.runEmbeddedPiAgent.mock.calls[0]?.[0]).toMatchObject({ authProfileId: other });
        expect(await say("msg-told-2")).not.toMatch(notice);
        expect(loadSessionStore(storePath, "test")[pickKey]).toMatchObject({
          authProfileOverride: picked,
          authProfileOverrideSource: "user",
        });
        expect(loadSessionStore(storePath, "test")[sessionKey]?.temporaryFallback?.active).toBe(true);
      });
    },
  );

  it("web slash directive (/think high ...) on a removed direct pin refuses and preserves the pin", async () => {
    await withTempHome(async (home) => {
      const sessionKey = "agent:main:main";
      const removedProfile = "anthropic:removed-slash";
      const liveProfile = "anthropic:live-sibling";

      const { cfg, storePath } = seedEnv({
        home,
        sessionKey,
        entry: {
          sessionId: "s-slash",
          updatedAt: Date.now(),
          providerOverride: "anthropic",
          modelOverride: "claude-opus-5-6",
          authProfileOverride: removedProfile,
          authProfileOverrideSource: "user",
        },
        authStore: {
          version: 1,
          profiles: {
            [liveProfile]: { type: "api_key", provider: "anthropic", key: "sk-live" }, // secret-scan-ok
          },
          accountPlace: { [liveProfile]: "routable" },
        },
        poolAccounts: [liveProfile],
        removedProfiles: [removedProfile],
      });

      const res = await getReplyFromConfig(
        {
          Body: "/think high ping",
          From: "webchat",
          To: "webchat",
          MessageSid: "msg-slash",
          Provider: "webchat",
          GatewayClientScopes: ["operator.admin"],
          CommandAuthorized: true,
          SessionKey: sessionKey,
        },
        {},
        cfg,
      );

      const texts = replyTexts(res);
      expect(texts).toHaveLength(1);
      expect(texts[0]).toContain("2026-12-21");
      expect(piEmbeddedMock.runEmbeddedPiAgent).not.toHaveBeenCalled();

      const persisted = loadSessionStore(storePath, "test");
      expect(persisted[sessionKey]?.authProfileOverride).toBe(removedProfile);
    });
  });

  it("a model@<direct> pin whose account was removed, another account of its provider in the pool: stops without walking fallback or promoting", async () => {
    await withTempHome(async (home) => {
      const sessionKey = "agent:main:main";
      const removedProfile = "anthropic:removed-direct";
      const liveProfile = "anthropic:live-sibling";
      const fallbackProfile = "openai:fallback-key";

      const { cfg, storePath } = seedEnv({
        home,
        sessionKey,
        entry: {
          sessionId: "s-b1",
          updatedAt: Date.now(),
          providerOverride: "anthropic",
          modelOverride: `claude-opus-5-6@${removedProfile}`,
        },
        authStore: {
          version: 1,
          profiles: {
            [liveProfile]: { type: "api_key", provider: "anthropic", key: "sk-live" }, // secret-scan-ok
            [fallbackProfile]: { type: "api_key", provider: "openai", key: "sk-fb" }, // secret-scan-ok
          },
          accountPlace: { [liveProfile]: "routable", [fallbackProfile]: "routable" },
        },
        poolAccounts: [liveProfile, fallbackProfile],
        removedProfiles: [removedProfile],
      });

      const res = await getReplyFromConfig(
        {
          Body: "hello",
          From: "+1004",
          SenderId: "+1004",
          To: "+2000",
          MessageSid: "msg-b1",
          Provider: "telegram",
          SessionKey: sessionKey,
        },
        {},
        cfg,
      );

      const texts = replyTexts(res);
      expect(texts).toHaveLength(1);
      expect(texts[0]).toContain("2026-12-21");
      expect(texts[0]).toContain("Nothing else was tried");
      expect(piEmbeddedMock.runEmbeddedPiAgent).not.toHaveBeenCalled();

      const persisted = loadSessionStore(storePath, "test");
      expect(persisted[sessionKey]?.modelOverride).toBe(`claude-opus-5-6@${removedProfile}`);
      expect(persisted[sessionKey]?.providerOverride).toBe("anthropic");
      expect(persisted[sessionKey]?.authProfileOverride).toBeUndefined();
    });
  });

  it("a model@<direct> pin whose account was removed, no other account of its provider in the pool: stops instead of moving to default", async () => {
    await withTempHome(async (home) => {
      const sessionKey = "agent:main:main";
      const removedProfile = "anthropic:removed-last-direct";
      const fallbackProfile = "openai:fallback-key";

      const { cfg, storePath } = seedEnv({
        home,
        sessionKey,
        entry: {
          sessionId: "s-b2",
          updatedAt: Date.now(),
          providerOverride: "anthropic",
          modelOverride: `claude-opus-5-6@${removedProfile}`,
        },
        authStore: {
          version: 1,
          profiles: {
            [fallbackProfile]: { type: "api_key", provider: "openai", key: "sk-fb" }, // secret-scan-ok
          },
          accountPlace: { [fallbackProfile]: "routable" },
        },
        poolAccounts: [fallbackProfile],
        removedProfiles: [removedProfile],
      });

      const res = await getReplyFromConfig(
        {
          Body: "hello",
          From: "+1004",
          SenderId: "+1004",
          To: "+2000",
          MessageSid: "msg-b2",
          Provider: "telegram",
          SessionKey: sessionKey,
        },
        {},
        cfg,
      );

      const texts = replyTexts(res);
      expect(texts).toHaveLength(1);
      expect(texts[0]).toContain("2026-12-21");
      expect(texts[0]).toContain("Nothing else was tried");
      expect(piEmbeddedMock.runEmbeddedPiAgent).not.toHaveBeenCalled();

      const persisted = loadSessionStore(storePath, "test");
      expect(persisted[sessionKey]?.modelOverride).toBe(`claude-opus-5-6@${removedProfile}`);
    });
  });

  it("control: cooled-down direct account still fails over as today", async () => {
    await withTempHome(async (home) => {
      const sessionKey = "agent:main:main";
      const cooledProfile = "anthropic:cooled-direct";
      const fallbackProfile = "openai:fallback-key";

      const { cfg } = seedEnv({
        home,
        sessionKey,
        entry: {
          sessionId: "s-cool",
          updatedAt: Date.now(),
          providerOverride: "anthropic",
          modelOverride: "claude-opus-5-6",
          authProfileOverride: cooledProfile,
          authProfileOverrideSource: "user",
        },
        authStore: {
          version: 1,
          profiles: {
            [cooledProfile]: { type: "api_key", provider: "anthropic", key: "sk-cool" }, // secret-scan-ok
            [fallbackProfile]: { type: "api_key", provider: "openai", key: "sk-fb" }, // secret-scan-ok
          },
          usageStats: {
            [cooledProfile]: { cooldownUntil: Date.now() + 600_000, errorCount: 2 },
          },
          accountPlace: { [cooledProfile]: "routable", [fallbackProfile]: "routable" },
        },
        poolAccounts: [cooledProfile, fallbackProfile],
      });

      const res = await getReplyFromConfig(
        {
          Body: "hello",
          From: "+1004",
          SenderId: "+1004",
          To: "+2000",
          MessageSid: "msg-cool",
          Provider: "telegram",
          SessionKey: sessionKey,
        },
        {},
        cfg,
      );

      expect(piEmbeddedMock.runEmbeddedPiAgent).toHaveBeenCalledTimes(1);
      expect(piEmbeddedMock.runEmbeddedPiAgent.mock.calls[0]?.[0]?.provider).toBe("openai");
      expect(replyTexts(res)).toEqual(["fallback-answered"]);
    });
  });

  it("removed router (:via:) model pin stops and asks using neutral wording", async () => {
    await withTempHome(async (home) => {
      const sessionKey = "agent:main:main";
      const viaProfile = "anthropic:via:cliproxy:a2";
      const outsideAnthropic = "anthropic:outside-pool";
      const fallbackProfile = "openai:fallback-key";

      const { cfg, storePath } = seedEnv({
        home,
        sessionKey,
        entry: {
          sessionId: "s-via",
          updatedAt: Date.now(),
          providerOverride: "anthropic",
          modelOverride: `claude-opus-5-6@${viaProfile}`,
        },
        authStore: {
          version: 1,
          profiles: {
            [outsideAnthropic]: { type: "api_key", provider: "anthropic", key: "sk-out" }, // secret-scan-ok
            [fallbackProfile]: { type: "api_key", provider: "openai", key: "sk-fb" }, // secret-scan-ok
          },
          accountPlace: { [outsideAnthropic]: "routable", [fallbackProfile]: "routable" },
        },
        poolAccounts: [fallbackProfile],
        removedProfiles: [viaProfile],
      });

      const res = await getReplyFromConfig(
        {
          Body: "hello",
          From: "+1004",
          SenderId: "+1004",
          To: "+2000",
          MessageSid: "msg-via",
          Provider: "telegram",
          SessionKey: sessionKey,
        },
        {},
        cfg,
      );

      expect(piEmbeddedMock.runEmbeddedPiAgent).not.toHaveBeenCalled();
      const texts = replyTexts(res);
      expect(texts).toHaveLength(1);
      expect(texts[0]).toContain("Claude · via CLIProxyAPI");
      expect(texts[0]).toContain("2026-12-21");
      expect(texts[0]).toContain("Nothing else was tried");
      expect(texts[0]).toContain(
        "Connecting the same router again at the same address, with its management key, brings this account back if the router still has it.",
      );
      expect(texts[0]).not.toContain("a2");
      expect(texts[0]).not.toContain(viaProfile);

      const persisted = loadSessionStore(storePath, "test", { skipCache: true });
      expect(persisted[sessionKey]?.modelOverride).toBe(`claude-opus-5-6@${viaProfile}`);
      expect(persisted[sessionKey]?.providerOverride).toBe("anthropic");
    });
  });

  it("control: missing router (:via:) account without a removal record falls through", async () => {
    await withTempHome(async (home) => {
      const sessionKey = "agent:main:main";
      const viaProfile = "anthropic:via:cliproxy:a2";
      const outsideAnthropic = "anthropic:outside-pool";
      const fallbackProfile = "openai:fallback-key";

      const { cfg } = seedEnv({
        home,
        sessionKey,
        entry: {
          sessionId: "s-via-unrecorded",
          updatedAt: Date.now(),
          providerOverride: "anthropic",
          modelOverride: `claude-opus-5-6@${viaProfile}`,
        },
        authStore: {
          version: 1,
          profiles: {
            [outsideAnthropic]: { type: "api_key", provider: "anthropic", key: "sk-out" }, // secret-scan-ok
            [fallbackProfile]: { type: "api_key", provider: "openai", key: "sk-fb" }, // secret-scan-ok
          },
          accountPlace: { [outsideAnthropic]: "routable", [fallbackProfile]: "routable" },
        },
        poolAccounts: [fallbackProfile],
      });

      const res = await getReplyFromConfig(
        {
          Body: "hello",
          From: "+1004",
          SenderId: "+1004",
          To: "+2000",
          MessageSid: "msg-via-unrecorded",
          Provider: "telegram",
          SessionKey: sessionKey,
        },
        {},
        cfg,
      );

      expect(piEmbeddedMock.runEmbeddedPiAgent).toHaveBeenCalledTimes(1);
      expect(piEmbeddedMock.runEmbeddedPiAgent.mock.calls[0]?.[0]?.provider).toBe("openai");
      expect(replyTexts(res)).toContain("fallback-answered");
    });
  });

  it("tells a chat once when its account-only pick is cleared, with no record of a removal", async () => {
    await withTempHome(async (home) => {
      const sessionKey = "agent:main:main";
      const other = "anthropic:other-key";
      const { cfg, storePath } = seedEnv({
        home,
        sessionKey,
        entry: {
          sessionId: "s-account-cleared",
          updatedAt: Date.now(),
          authProfileOverride: "anthropic:via:cliproxy:a1",
          authProfileOverrideSource: "user",
        },
        authStore: {
          version: 1,
          profiles: { [other]: { type: "api_key", provider: "anthropic", key: "sk-other" } }, // secret-scan-ok
          accountPlace: { [other]: "routable" },
        },
        poolAccounts: [other],
        routingModels: ["anthropic/claude-opus-5-6"],
      });
      piEmbeddedMock.runEmbeddedPiAgent.mockResolvedValue({
        payloads: [{ text: "answered" }],
        meta: {
          durationMs: 5,
          agentMeta: { sessionId: "s-account-cleared", provider: "anthropic", model: "claude-opus-5-6" },
        },
      });
      const say = async (sid: string) => {
        const result = await getReplyFromConfig(
          { Body: "hello", From: "+1004", To: "+2000", MessageSid: sid, Provider: "telegram", SessionKey: sessionKey },
          {},
          cfg,
        );
        for (const payload of [result ?? []].flat()) {
          await payload.onDelivered?.();
        }
        return replyTexts(result).join("\n");
      };

      const first = await say("msg-cleared-1");
      expect(first).toContain("The account picked for this chat can't be used for it any more");
      expect(first).toContain("answered");
      expect(piEmbeddedMock.runEmbeddedPiAgent.mock.calls[0]?.[0]).toMatchObject({ authProfileId: other });
      expect(loadSessionStore(storePath, "test")[sessionKey]?.authProfileOverrideSource).not.toBe("user");
      expect(await say("msg-cleared-2")).not.toContain("The account picked for this chat");
    });
  });

  it("removed router (:via:) account stops for account-only pin, Auto-chosen model@router, /btw, and heartbeat, and resumes when the account returns", async () => {
    const viaProfile = "anthropic:via:cliproxy:a2";
    const fallbackProfile = "openai:fallback-key";

    // 1. Only router account picked (no modelOverride) -> stops and keeps pin.
    await withTempHome(async (home) => {
      const sessionKey = "agent:main:main";
      const { cfg, storePath } = seedEnv({
        home,
        sessionKey,
        entry: {
          sessionId: "s-via-only-acct",
          updatedAt: Date.now(),
          authProfileOverride: viaProfile,
          authProfileOverrideSource: "user",
        },
        authStore: {
          version: 1,
          profiles: {
            [fallbackProfile]: { type: "api_key", provider: "openai", key: "sk-fb" }, // secret-scan-ok
          },
          accountPlace: { [fallbackProfile]: "routable" },
        },
        poolAccounts: [fallbackProfile],
        removedProfiles: [viaProfile],
        routingModels: ["openai/gpt-5.5"],
      });

      const onlyAcctRes = await getReplyFromConfig(
        {
          Body: "hello",
          From: "+1004",
          SenderId: "+1004",
          To: "+2000",
          MessageSid: "msg-via-only-acct",
          Provider: "telegram",
          SessionKey: sessionKey,
        },
        {},
        cfg,
      );
      expect(piEmbeddedMock.runEmbeddedPiAgent).not.toHaveBeenCalled();
      expect(replyTexts(onlyAcctRes)[0]).toContain("Claude · via CLIProxyAPI");
      expect(replyTexts(onlyAcctRes)[0]).toContain(
        "Connecting the same router again at the same address, with its management key, brings this account back if the router still has it.",
      );
      expect(loadSessionStore(storePath, "test", { skipCache: true })[sessionKey]?.authProfileOverride).toBe(
        viaProfile,
      );
    });

    // 2. Auto-chosen model@router account stops too, and /btw refuses with neutral wording.
    await withTempHome(async (home) => {
      const sessionKey = "agent:main:main";
      const transcriptPath = path.join(home, "btw-via.jsonl");
      fs.writeFileSync(
        transcriptPath,
        `${JSON.stringify({ type: "session", version: 3, id: "s-via-auto", timestamp: new Date().toISOString(), cwd: home })}\n` +
          `${JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: new Date().toISOString(), message: { role: "user", content: [{ type: "text", text: "hi" }], timestamp: Date.now() } })}\n` +
          `${JSON.stringify({ type: "message", id: "m2", parentId: "m1", timestamp: new Date().toISOString(), message: { role: "assistant", content: [{ type: "text", text: "hello" }], timestamp: Date.now() } })}\n`,
      );
      const autoEntry: SessionEntry = {
        sessionId: "s-via-auto",
        sessionFile: transcriptPath,
        updatedAt: Date.now(),
        providerOverride: "anthropic",
        modelOverride: `claude-opus-5-6@${viaProfile}`,
        modelInitiatedBy: "auto",
      };
      const { cfg, storePath } = seedEnv({
        home,
        sessionKey,
        entry: autoEntry,
        authStore: {
          version: 1,
          profiles: {
            [fallbackProfile]: { type: "api_key", provider: "openai", key: "sk-fb" }, // secret-scan-ok
          },
          accountPlace: { [fallbackProfile]: "routable" },
        },
        poolAccounts: [fallbackProfile],
        removedProfiles: [viaProfile],
        routingModels: ["openai/gpt-5.5"],
      });

      const autoRes = await getReplyFromConfig(
        {
          Body: "hello",
          From: "+1004",
          SenderId: "+1004",
          To: "+2000",
          MessageSid: "msg-via-auto",
          Provider: "telegram",
          SessionKey: sessionKey,
        },
        {},
        cfg,
      );
      expect(piEmbeddedMock.runEmbeddedPiAgent).not.toHaveBeenCalled();
      expect(replyTexts(autoRes)[0]).toContain("Claude · via CLIProxyAPI");
      expect(loadSessionStore(storePath, "test", { skipCache: true })[sessionKey]?.modelOverride).toBe(
        `claude-opus-5-6@${viaProfile}`,
      );

      let btwErr: unknown;
      try {
        await runBtwSideQuestion({
          cfg,
          agentDir: resolveAgentDir(cfg, "main"),
          provider: "anthropic",
          model: "claude-opus-5-6",
          question: "quick question",
          sessionEntry: autoEntry,
          sessionStore: { [sessionKey]: autoEntry },
          sessionKey,
          storePath,
          resolvedReasoningLevel: "off",
          isNewSession: false,
        });
      } catch (err) {
        btwErr = err;
      }
      expect(btwErr).toBeInstanceOf(Error);
      expect((btwErr as Error).message).toContain("Claude · via CLIProxyAPI");
      expect((btwErr as Error).message).toContain(
        "Connecting the same router again at the same address, with its management key, brings this account back if the router still has it.",
      );
      expect((btwErr as Error).message).not.toContain("a2");
    });

    // 3. Heartbeat on removed router account posts refusal and preserves pin.
    await withTempHome(async (home) => {
      const storePath = path.join(home, "sessions.json");
      const baseCfg: PlayerOneConfig = {
        agents: {
          defaults: {
            workspace: path.join(home, "player-one"),
            sentry: { every: "5m", target: "telegram" },
          },
        },
        channels: { telegram: { allowFrom: ["*"] } },
        // The person writing is the owner, who reads the full reason.
        commands: { ownerAllowFrom: ["+1004"] },
        session: { store: storePath, mainKey: "main" },
      };
      const hbKey = resolveMainSessionKey(baseCfg);
      const { cfg } = seedEnv({
        home,
        sessionKey: hbKey,
        entry: {
          sessionId: "s-via-hb",
          updatedAt: Date.now(),
          lastChannel: "telegram",
          lastTo: "+2000",
          providerOverride: "anthropic",
          modelOverride: `claude-opus-5-6@${viaProfile}`,
        },
        authStore: {
          version: 1,
          profiles: {
            [fallbackProfile]: { type: "api_key", provider: "openai", key: "sk-fb" }, // secret-scan-ok
          },
          accountPlace: { [fallbackProfile]: "routable" },
        },
        poolAccounts: [fallbackProfile],
        removedProfiles: [viaProfile],
        routingModels: ["openai/gpt-5.5"],
      });
      const hbCfg: PlayerOneConfig = {
        ...cfg,
        agents: {
          ...cfg.agents,
          defaults: {
            ...cfg.agents?.defaults,
            sentry: { every: "5m", target: "telegram" },
          },
        },
      };
      const workspace = path.join(home, "player-one");
      fs.mkdirSync(workspace, { recursive: true });
      fs.writeFileSync(path.join(workspace, "HEARTBEAT.md"), "- Check status\n", "utf-8");
      setActivePluginRegistry(
        createTestRegistry([
          {
            pluginId: "telegram",
            plugin: {
              id: "telegram",
              meta: { id: "telegram", label: "Telegram", selectionLabel: "Telegram", docsPath: "", blurb: "" },
              capabilities: { chatTypes: ["direct"] },
              config: { listAccountIds: () => ["default"], resolveAccount: () => ({}) },
              outbound: {
                deliveryMode: "direct",
                resolveTarget: ({ to }: { to?: string }) => ({ ok: true, to: to ?? "+2000" }),
              },
              heartbeat: { checkReady: async () => ({ ok: true }) },
            } as never,
            source: "test",
          },
        ]),
      );
      await runSentryOnce({
        cfg: hbCfg,
        deps: { getQueueSize: () => 0, nowMs: () => Date.UTC(2026, 11, 22, 1, 0, 0) },
      });
      expect(piEmbeddedMock.runEmbeddedPiAgent).not.toHaveBeenCalled();
      const hbText = vi.mocked(deliverOutboundPayloads).mock.calls.at(-1)?.[0]?.payloads?.[0]?.text ?? "";
      expect(hbText).toContain("Claude · via CLIProxyAPI");
      expect(hbText).toContain(
        "Connecting the same router again at the same address, with its management key, brings this account back if the router still has it.",
      );
      expect(hbText).not.toContain("a2");
    });

    // 4. Control: same router account coming back resumes the chat normally.
    await withTempHome(async (home) => {
      registerVirtualAccountAdapter({ id: "cliproxy", connectionHealth: () => ({ healthy: true }) } as never);
      try {
        const sessionKey = "agent:main:main";
        const { cfg } = seedEnv({
          home,
          sessionKey,
          entry: {
            sessionId: "s-via-return",
            updatedAt: Date.now(),
            providerOverride: "anthropic",
            modelOverride: `claude-opus-5-6@${viaProfile}`,
          },
          authStore: {
            version: 1,
            profiles: {
              "cliproxy:default": { type: "api_key", provider: "cliproxy", key: "sk-router" }, // secret-scan-ok
              [viaProfile]: {
                type: "api_key",
                provider: "anthropic",
                key: "sk-via-restored", // secret-scan-ok
                accountKind: "subscription",
                servedModels: ["claude-opus-5-6"],
                servedKinds: ["chat"],
                via: {
                  adapter: "cliproxy",
                  connectionProfileId: "cliproxy:default",
                  prefix: "a2",
                  ref: "claude-a2.json",
                  label: "CLIProxyAPI",
                },
              },
              [fallbackProfile]: { type: "api_key", provider: "openai", key: "sk-fb" }, // secret-scan-ok
            },
            accountPlace: {
              "cliproxy:default": "not_routable",
              [viaProfile]: "routable",
              [fallbackProfile]: "routable",
            },
          },
          poolAccounts: [viaProfile, fallbackProfile],
          removedProfiles: [viaProfile],
          routingModels: ["anthropic/claude-opus-5-6", "openai/gpt-5.5"],
        });
        if (!getProvider("cliproxy")) {
          upsertProvider({ id: "cliproxy", type: "cliproxy", enabled: true, discovery: false }, "operator");
        }
        flushRouterCaches();
        piEmbeddedMock.runEmbeddedPiAgent.mockResolvedValueOnce({
          payloads: [{ text: "via-resumed" }],
          meta: {
            durationMs: 5,
            agentMeta: { sessionId: "s-via-return", provider: "anthropic", model: "claude-opus-5-6" },
          },
        });

        const resumed = await getReplyFromConfig(
          {
            Body: "hello again",
            From: "+1004",
            SenderId: "+1004",
            To: "+2000",
            MessageSid: "msg-via-resumed",
            Provider: "telegram",
            SessionKey: sessionKey,
          },
          {},
          cfg,
        );
        expect(piEmbeddedMock.runEmbeddedPiAgent).toHaveBeenCalledTimes(1);
        expect(piEmbeddedMock.runEmbeddedPiAgent.mock.calls[0]?.[0]?.provider).toBe("anthropic");
        expect(replyTexts(resumed)).toEqual(["via-resumed"]);
      } finally {
        clearVirtualAccountAdaptersForTests();
      }
    });
  });

  it("heartbeat: first beat posts neutral refusal once, second beat within 24h is suppressed, pin stays intact", async () => {
    await withTempHome(async (home) => {
      const storePath = path.join(home, "sessions.json");
      const removedProfile = "anthropic:alice@example.com";
      const liveProfile = "anthropic:live-sibling";

      const baseCfg: PlayerOneConfig = {
        agents: {
          defaults: {
            workspace: path.join(home, "player-one"),
            sentry: {
              every: "5m",
              target: "telegram",
            },
          },
        },
        channels: { telegram: { allowFrom: ["*"] } },
        // The person writing is the owner, who reads the full reason.
        commands: { ownerAllowFrom: ["+1004"] },
        session: { store: storePath, mainKey: "main" },
      };
      const sessionKey = resolveMainSessionKey(baseCfg);

      const { cfg } = seedEnv({
        home,
        sessionKey,
        entry: {
          sessionId: "s-hb",
          updatedAt: Date.now(),
          lastChannel: "telegram",
          lastTo: "+2000",
          providerOverride: "anthropic",
          modelOverride: "claude-opus-5-6",
          authProfileOverride: removedProfile,
          authProfileOverrideSource: "user",
        },
        authStore: {
          version: 1,
          profiles: {
            [liveProfile]: { type: "api_key", provider: "anthropic", key: "sk-live" }, // secret-scan-ok
          },
          accountPlace: { [liveProfile]: "routable" },
        },
        poolAccounts: [liveProfile],
        removedProfiles: [removedProfile],
      });
      const hbCfg: PlayerOneConfig = {
        ...cfg,
        agents: {
          ...cfg.agents,
          defaults: {
            ...cfg.agents?.defaults,
            sentry: {
              every: "5m",
              target: "telegram",
            },
          },
        },
      };

      const workspace = path.join(home, "player-one");
      fs.mkdirSync(workspace, { recursive: true });
      fs.writeFileSync(path.join(workspace, "HEARTBEAT.md"), "- Check status\n", "utf-8");
      setActivePluginRegistry(
        createTestRegistry([
          {
            pluginId: "telegram",
            plugin: {
              id: "telegram",
              meta: { id: "telegram", label: "Telegram", selectionLabel: "Telegram", docsPath: "", blurb: "" },
              capabilities: { chatTypes: ["direct"] },
              config: { listAccountIds: () => ["default"], resolveAccount: () => ({}) },
              outbound: {
                deliveryMode: "direct",
                resolveTarget: ({ to }: { to?: string }) => ({ ok: true, to: to ?? "+2000" }),
              },
              heartbeat: {
                checkReady: async () => ({ ok: true }),
              },
            } as never,
            source: "test",
          },
        ]),
      );

      const t0 = Date.UTC(2026, 11, 22, 1, 0, 0);
      await runSentryOnce({
        cfg: hbCfg,
        deps: { getQueueSize: () => 0, nowMs: () => t0 },
      });

      expect(piEmbeddedMock.runEmbeddedPiAgent).not.toHaveBeenCalled();
      expect(vi.mocked(deliverOutboundPayloads)).toHaveBeenCalledTimes(1);
      const deliveredText = vi.mocked(deliverOutboundPayloads).mock.calls[0]?.[0]?.payloads?.[0]?.text ?? "";
      expect(deliveredText).toContain("Claude");
      expect(deliveredText).toContain("2026-12-21");
      expect(deliveredText).not.toContain("alice@example.com");
      expect(deliveredText).not.toContain(removedProfile);

      const afterFirst = loadSessionStore(storePath, "test");
      expect(afterFirst[sessionKey]?.authProfileOverride).toBe(removedProfile);
      expect(afterFirst[sessionKey]?.modelOverride).toBe("claude-opus-5-6");

      // Second beat 5 minutes later (within 24h) is suppressed by duplicate check, pin still intact.
      await runSentryOnce({
        cfg: hbCfg,
        deps: { getQueueSize: () => 0, nowMs: () => t0 + 5 * 60_000 },
      });

      expect(vi.mocked(deliverOutboundPayloads)).toHaveBeenCalledTimes(1);
      expect(piEmbeddedMock.runEmbeddedPiAgent).not.toHaveBeenCalled();
      const afterSecond = loadSessionStore(storePath, "test");
      expect(afterSecond[sessionKey]?.authProfileOverride).toBe(removedProfile);
      expect(afterSecond[sessionKey]?.modelOverride).toBe("claude-opus-5-6");
    });
  });

  it("heartbeat with its own sentry.model on another provider runs without erasing the chat's removed pin", async () => {
    await withTempHome(async (home) => {
      const storePath = path.join(home, "sessions.json");
      const removedProfile = "anthropic:removed-hb-keep";
      const openaiProfile = "openai:live-key";

      const baseCfg: PlayerOneConfig = {
        agents: {
          defaults: {
            workspace: path.join(home, "player-one"),
            sentry: { every: "5m", target: "telegram", model: "openai/gpt-5.5" },
          },
        },
        channels: { telegram: { allowFrom: ["*"] } },
        // The person writing is the owner, who reads the full reason.
        commands: { ownerAllowFrom: ["+1004"] },
        session: { store: storePath, mainKey: "main" },
      };
      const sessionKey = resolveMainSessionKey(baseCfg);

      const { cfg } = seedEnv({
        home,
        sessionKey,
        entry: {
          sessionId: "s-hb-other",
          updatedAt: Date.now(),
          lastChannel: "telegram",
          lastTo: "+2000",
          providerOverride: "anthropic",
          modelOverride: "claude-opus-5-6",
          authProfileOverride: removedProfile,
          authProfileOverrideSource: "user",
        },
        authStore: {
          version: 1,
          profiles: {
            [openaiProfile]: { type: "api_key", provider: "openai", key: "sk-openai" }, // secret-scan-ok
          },
          accountPlace: { [openaiProfile]: "routable" },
        },
        poolAccounts: [openaiProfile],
        removedProfiles: [removedProfile],
        routingModels: ["openai/gpt-5.5"],
      });
      const hbCfg: PlayerOneConfig = {
        ...cfg,
        agents: {
          ...cfg.agents,
          defaults: {
            ...cfg.agents?.defaults,
            sentry: { every: "5m", target: "telegram", model: "openai/gpt-5.5" },
          },
        },
      };

      const workspace = path.join(home, "player-one");
      fs.mkdirSync(workspace, { recursive: true });
      fs.writeFileSync(path.join(workspace, "HEARTBEAT.md"), "- Check status\n", "utf-8");
      setActivePluginRegistry(
        createTestRegistry([
          {
            pluginId: "telegram",
            plugin: {
              id: "telegram",
              meta: { id: "telegram", label: "Telegram", selectionLabel: "Telegram", docsPath: "", blurb: "" },
              capabilities: { chatTypes: ["direct"] },
              config: { listAccountIds: () => ["default"], resolveAccount: () => ({}) },
              outbound: {
                deliveryMode: "direct",
                resolveTarget: ({ to }: { to?: string }) => ({ ok: true, to: to ?? "+2000" }),
              },
              heartbeat: { checkReady: async () => ({ ok: true }) },
            } as never,
            source: "test",
          },
        ]),
      );

      await runSentryOnce({
        cfg: hbCfg,
        deps: { getQueueSize: () => 0, nowMs: () => Date.UTC(2026, 11, 22, 1, 0, 0) },
      });

      expect(piEmbeddedMock.runEmbeddedPiAgent).toHaveBeenCalledTimes(1);
      expect(piEmbeddedMock.runEmbeddedPiAgent.mock.calls[0]?.[0]?.provider).toBe("openai");
      const persisted = loadSessionStore(storePath, "test");
      expect(persisted[sessionKey]?.authProfileOverride).toBe(removedProfile);
      expect(persisted[sessionKey]?.authProfileOverrideSource).toBe("user");
      expect(persisted[sessionKey]?.modelOverride).toBe("claude-opus-5-6");
    });
  });

  it("only an account is pinned and default route starts on another provider -> stops and keeps pin", async () => {
    await withTempHome(async (home) => {
      const sessionKey = "agent:main:main";
      const removedProfile = "anthropic:only-account-pin";
      const openaiProfile = "openai:live-key";

      const { cfg, storePath } = seedEnv({
        home,
        sessionKey,
        entry: {
          sessionId: "s-only-acct",
          updatedAt: Date.now(),
          authProfileOverride: removedProfile,
          authProfileOverrideSource: "user",
        },
        authStore: {
          version: 1,
          profiles: {
            [openaiProfile]: { type: "api_key", provider: "openai", key: "sk-openai" }, // secret-scan-ok
          },
          accountPlace: { [openaiProfile]: "routable" },
        },
        poolAccounts: [openaiProfile],
        removedProfiles: [removedProfile],
        routingModels: ["openai/gpt-5.5"],
      });

      const res = await getReplyFromConfig(
        {
          Body: "hello",
          From: "+1004",
          SenderId: "+1004",
          To: "+2000",
          MessageSid: "msg-only-acct",
          Provider: "telegram",
          SessionKey: sessionKey,
        },
        {},
        cfg,
      );

      const texts = replyTexts(res);
      expect(texts).toHaveLength(1);
      expect(texts[0]).toContain("Claude");
      expect(texts[0]).toContain("2026-12-21");
      expect(piEmbeddedMock.runEmbeddedPiAgent).not.toHaveBeenCalled();

      const persisted = loadSessionStore(storePath, "test");
      expect(persisted[sessionKey]?.authProfileOverride).toBe(removedProfile);
      expect(persisted[sessionKey]?.authProfileOverrideSource).toBe("user");
    });
  });

  it("pinned model left allowlist and its pinned account was removed -> stops and keeps pin", async () => {
    for (const mode of ["authProfileOverride", "modelAt"] as const) {
      await withTempHome(async (home) => {
        const sessionKey = "agent:main:main";
        const removedProfile = "anthropic:removed-left-allowlist";
        const openaiProfile = "openai:live-key";

        const { cfg, storePath } = seedEnv({
          home,
          sessionKey,
          entry:
            mode === "authProfileOverride"
              ? {
                  sessionId: `s-allow-${mode}`,
                  updatedAt: Date.now(),
                  providerOverride: "anthropic",
                  modelOverride: "claude-opus-5-6",
                  authProfileOverride: removedProfile,
                  authProfileOverrideSource: "user",
                }
              : {
                  sessionId: `s-allow-${mode}`,
                  updatedAt: Date.now(),
                  providerOverride: "anthropic",
                  modelOverride: `claude-opus-5-6@${removedProfile}`,
                },
          authStore: {
            version: 1,
            profiles: {
              [openaiProfile]: { type: "api_key", provider: "openai", key: "sk-openai" }, // secret-scan-ok
            },
            accountPlace: { [openaiProfile]: "routable" },
          },
          poolAccounts: [openaiProfile],
          removedProfiles: [removedProfile],
          routingModels: ["openai/gpt-5.5"],
        });
        const allowlistedCfg: PlayerOneConfig = {
          ...cfg,
          agents: {
            ...cfg.agents,
            defaults: {
              ...cfg.agents?.defaults,
              models: { "openai/gpt-5.5": {} },
            },
          },
        };

        const res = await getReplyFromConfig(
          {
            Body: "hello",
            From: "+1004",
            SenderId: "+1004",
            To: "+2000",
            MessageSid: `msg-allow-${mode}`,
            Provider: "telegram",
            SessionKey: sessionKey,
          },
          {},
          allowlistedCfg,
        );

        const texts = replyTexts(res);
        expect(texts).toHaveLength(1);
        expect(texts[0]).toContain("2026-12-21");
        expect(texts[0]).toContain("Nothing else was tried");
        expect(piEmbeddedMock.runEmbeddedPiAgent).not.toHaveBeenCalled();

        const persisted = loadSessionStore(storePath, "test");
        if (mode === "authProfileOverride") {
          expect(persisted[sessionKey]?.authProfileOverride).toBe(removedProfile);
          expect(persisted[sessionKey]?.modelOverride).toBe("claude-opus-5-6");
        } else {
          expect(persisted[sessionKey]?.modelOverride).toBe(`claude-opus-5-6@${removedProfile}`);
        }
      });
    }
  });

  it("/btw refuses with neutral wording and without using another account when the chat has a removed direct pin", async () => {
    for (const mode of ["authProfileOverride", "modelAt"] as const) {
      await withTempHome(async (home) => {
        const sessionKey = "agent:main:main";
        const removedProfile = "anthropic:alice@example.com";
        const liveProfile = "anthropic:live-sibling";
        const transcriptPath = path.join(home, `btw-${mode}.jsonl`);
        fs.writeFileSync(
          transcriptPath,
          `${JSON.stringify({ type: "session", version: 3, id: `s-btw-${mode}`, timestamp: new Date().toISOString(), cwd: home })}\n` +
            `${JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: new Date().toISOString(), message: { role: "user", content: [{ type: "text", text: "hi" }], timestamp: Date.now() } })}\n` +
            `${JSON.stringify({ type: "message", id: "m2", parentId: "m1", timestamp: new Date().toISOString(), message: { role: "assistant", content: [{ type: "text", text: "hello" }], timestamp: Date.now() } })}\n`,
        );

        const entry: SessionEntry =
          mode === "authProfileOverride"
            ? {
                sessionId: `s-btw-${mode}`,
                sessionFile: transcriptPath,
                updatedAt: Date.now(),
                providerOverride: "anthropic",
                modelOverride: "claude-opus-5-6",
                authProfileOverride: removedProfile,
                authProfileOverrideSource: "user",
              }
            : {
                sessionId: `s-btw-${mode}`,
                sessionFile: transcriptPath,
                updatedAt: Date.now(),
                providerOverride: "anthropic",
                modelOverride: `claude-opus-5-6@${removedProfile}`,
              };

        const { cfg, storePath } = seedEnv({
          home,
          sessionKey,
          entry,
          authStore: {
            version: 1,
            profiles: {
              [liveProfile]: { type: "api_key", provider: "anthropic", key: "sk-live" }, // secret-scan-ok
            },
            accountPlace: { [liveProfile]: "routable" },
          },
          removedProfiles: [removedProfile],
        });

        let caught: unknown;
        try {
          await runBtwSideQuestion({
            cfg,
            agentDir: resolveAgentDir(cfg, "main"),
            provider: "anthropic",
            model: "claude-opus-5-6",
            question: "quick question",
            sessionEntry: entry,
            sessionStore: { [sessionKey]: entry },
            sessionKey,
            storePath,
            resolvedReasoningLevel: "off",
            isNewSession: false,
          });
        } catch (err) {
          caught = err;
        }

        expect(caught).toBeInstanceOf(Error);
        const msg = (caught as Error).message;
        expect(msg).toContain("Claude");
        expect(msg).toContain("2026-12-21");
        expect(msg).toContain("Nothing else was tried");
        expect(msg).not.toContain("alice@example.com");
        expect(msg).not.toContain(removedProfile);

        const persisted = loadSessionStore(storePath, "test");
        if (mode === "authProfileOverride") {
          expect(persisted[sessionKey]?.authProfileOverride).toBe(removedProfile);
        } else {
          expect(persisted[sessionKey]?.modelOverride).toBe(`claude-opus-5-6@${removedProfile}`);
        }
      });
    }
  });

  it("heartbeat with sentry.model + allowlist leaving out pinned model preserves the removed pin", async () => {
    await withTempHome(async (home) => {
      const storePath = path.join(home, "sessions.json");
      const removedProfile = "anthropic:removed-hb-allowlist";
      const openaiProfile = "openai:live-key";

      const baseCfg: PlayerOneConfig = {
        agents: {
          defaults: {
            workspace: path.join(home, "player-one"),
            sentry: { every: "5m", target: "telegram", model: "openai/gpt-5.5" },
          },
        },
        channels: { telegram: { allowFrom: ["*"] } },
        // The person writing is the owner, who reads the full reason.
        commands: { ownerAllowFrom: ["+1004"] },
        session: { store: storePath, mainKey: "main" },
      };
      const sessionKey = resolveMainSessionKey(baseCfg);

      const { cfg } = seedEnv({
        home,
        sessionKey,
        entry: {
          sessionId: "s-hb-allowlist",
          updatedAt: Date.now(),
          lastChannel: "telegram",
          lastTo: "+2000",
          providerOverride: "anthropic",
          modelOverride: "claude-opus-5-6",
          authProfileOverride: removedProfile,
          authProfileOverrideSource: "user",
        },
        authStore: {
          version: 1,
          profiles: {
            [openaiProfile]: { type: "api_key", provider: "openai", key: "sk-openai" }, // secret-scan-ok
          },
          accountPlace: { [openaiProfile]: "routable" },
        },
        poolAccounts: [openaiProfile],
        removedProfiles: [removedProfile],
        routingModels: ["openai/gpt-5.5"],
      });
      const hbCfg: PlayerOneConfig = {
        ...cfg,
        agents: {
          ...cfg.agents,
          defaults: {
            ...cfg.agents?.defaults,
            models: { "openai/gpt-5.5": {} },
            sentry: { every: "5m", target: "telegram", model: "openai/gpt-5.5" },
          },
        },
      };

      const workspace = path.join(home, "player-one");
      fs.mkdirSync(workspace, { recursive: true });
      fs.writeFileSync(path.join(workspace, "HEARTBEAT.md"), "- Check status\n", "utf-8");
      setActivePluginRegistry(
        createTestRegistry([
          {
            pluginId: "telegram",
            plugin: {
              id: "telegram",
              meta: { id: "telegram", label: "Telegram", selectionLabel: "Telegram", docsPath: "", blurb: "" },
              capabilities: { chatTypes: ["direct"] },
              config: { listAccountIds: () => ["default"], resolveAccount: () => ({}) },
              outbound: {
                deliveryMode: "direct",
                resolveTarget: ({ to }: { to?: string }) => ({ ok: true, to: to ?? "+2000" }),
              },
              heartbeat: { checkReady: async () => ({ ok: true }) },
            } as never,
            source: "test",
          },
        ]),
      );

      await runSentryOnce({
        cfg: hbCfg,
        deps: { getQueueSize: () => 0, nowMs: () => Date.UTC(2026, 11, 22, 1, 0, 0) },
      });

      expect(piEmbeddedMock.runEmbeddedPiAgent).toHaveBeenCalledTimes(1);
      expect(piEmbeddedMock.runEmbeddedPiAgent.mock.calls[0]?.[0]?.provider).toBe("openai");
      const persisted = loadSessionStore(storePath, "test");
      expect(persisted[sessionKey]?.providerOverride).toBe("anthropic");
      expect(persisted[sessionKey]?.modelOverride).toBe("claude-opus-5-6");
      expect(persisted[sessionKey]?.authProfileOverride).toBe(removedProfile);
      expect(persisted[sessionKey]?.authProfileOverrideSource).toBe("user");
    });
  });

  it("bare /model with allowlist leaving out pinned model keeps the removed pin intact", async () => {
    await withTempHome(async (home) => {
      const sessionKey = "agent:main:main";
      const removedProfile = "anthropic:removed-bare-model";
      const openaiProfile = "openai:live-key";

      const { cfg, storePath } = seedEnv({
        home,
        sessionKey,
        entry: {
          sessionId: "s-bare-model",
          updatedAt: Date.now(),
          providerOverride: "anthropic",
          modelOverride: "claude-opus-5-6",
          authProfileOverride: removedProfile,
          authProfileOverrideSource: "user",
        },
        authStore: {
          version: 1,
          profiles: {
            [openaiProfile]: { type: "api_key", provider: "openai", key: "sk-openai" }, // secret-scan-ok
          },
          accountPlace: { [openaiProfile]: "routable" },
        },
        poolAccounts: [openaiProfile],
        removedProfiles: [removedProfile],
        routingModels: ["openai/gpt-5.5"],
      });
      const allowlistedCfg: PlayerOneConfig = {
        ...cfg,
        agents: {
          ...cfg.agents,
          defaults: {
            ...cfg.agents?.defaults,
            models: { "openai/gpt-5.5": {} },
          },
        },
      };

      await getReplyFromConfig(
        {
          Body: "/model",
          From: "+1004",
          SenderId: "+1004",
          To: "+2000",
          MessageSid: "msg-bare-model",
          Provider: "telegram",
          SessionKey: sessionKey,
          CommandAuthorized: true,
        },
        {},
        allowlistedCfg,
      );

      expect(piEmbeddedMock.runEmbeddedPiAgent).not.toHaveBeenCalled();
      const persisted = loadSessionStore(storePath, "test");
      expect(persisted[sessionKey]?.providerOverride).toBe("anthropic");
      expect(persisted[sessionKey]?.modelOverride).toBe("claude-opus-5-6");
      expect(persisted[sessionKey]?.authProfileOverride).toBe(removedProfile);
      expect(persisted[sessionKey]?.authProfileOverrideSource).toBe("user");
    });
  });

  it("heartbeat whose own sentry.model fails with auth while a fallback answers does not promote over the removed pin", async () => {
    await withTempHome(async (home) => {
      const storePath = path.join(home, "sessions.json");
      const removedProfile = "anthropic:removed-hb-promo";
      const openaiProfile = "openai:live-key";

      const baseCfg: PlayerOneConfig = {
        agents: {
          defaults: {
            workspace: path.join(home, "player-one"),
            sentry: { every: "5m", target: "telegram", model: "openai/gpt-5.5" },
          },
        },
        channels: { telegram: { allowFrom: ["*"] } },
        // The person writing is the owner, who reads the full reason.
        commands: { ownerAllowFrom: ["+1004"] },
        session: { store: storePath, mainKey: "main" },
      };
      const sessionKey = resolveMainSessionKey(baseCfg);

      const { cfg } = seedEnv({
        home,
        sessionKey,
        entry: {
          sessionId: "s-hb-promo",
          updatedAt: Date.now(),
          lastChannel: "telegram",
          lastTo: "+2000",
          providerOverride: "anthropic",
          modelOverride: "claude-opus-5-6",
          authProfileOverride: removedProfile,
          authProfileOverrideSource: "user",
        },
        authStore: {
          version: 1,
          profiles: {
            [openaiProfile]: { type: "api_key", provider: "openai", key: "sk-openai" }, // secret-scan-ok
          },
          accountPlace: { [openaiProfile]: "routable" },
        },
        poolAccounts: [openaiProfile],
        removedProfiles: [removedProfile],
        routingModels: ["openai/gpt-5.5", "openai/gpt-5.4"],
      });
      const hbCfg: PlayerOneConfig = {
        ...cfg,
        agents: {
          ...cfg.agents,
          defaults: {
            ...cfg.agents?.defaults,
            sentry: { every: "5m", target: "telegram", model: "openai/gpt-5.5" },
          },
        },
      };

      const workspace = path.join(home, "player-one");
      fs.mkdirSync(workspace, { recursive: true });
      fs.writeFileSync(path.join(workspace, "HEARTBEAT.md"), "- Check status\n", "utf-8");
      setActivePluginRegistry(
        createTestRegistry([
          {
            pluginId: "telegram",
            plugin: {
              id: "telegram",
              meta: { id: "telegram", label: "Telegram", selectionLabel: "Telegram", docsPath: "", blurb: "" },
              capabilities: { chatTypes: ["direct"] },
              config: { listAccountIds: () => ["default"], resolveAccount: () => ({}) },
              outbound: {
                deliveryMode: "direct",
                resolveTarget: ({ to }: { to?: string }) => ({ ok: true, to: to ?? "+2000" }),
              },
              heartbeat: { checkReady: async () => ({ ok: true }) },
            } as never,
            source: "test",
          },
        ]),
      );

      piEmbeddedMock.runEmbeddedPiAgent
        .mockRejectedValueOnce(
          new FailoverError("auth failed on sentry model", {
            reason: "auth",
            provider: "openai",
            model: "gpt-5.5",
          }),
        )
        .mockResolvedValueOnce({
          payloads: [{ text: "hb-fallback-answered" }],
          meta: {
            durationMs: 5,
            agentMeta: { sessionId: "s-hb-promo", provider: "openai", model: "gpt-5.4" },
          },
        });

      await runSentryOnce({
        cfg: hbCfg,
        deps: { getQueueSize: () => 0, nowMs: () => Date.UTC(2026, 11, 22, 1, 0, 0) },
      });

      expect(piEmbeddedMock.runEmbeddedPiAgent).toHaveBeenCalledTimes(2);
      const persisted = loadSessionStore(storePath, "test");
      expect(persisted[sessionKey]?.providerOverride).toBe("anthropic");
      expect(persisted[sessionKey]?.modelOverride).toBe("claude-opus-5-6");
      expect(persisted[sessionKey]?.authProfileOverride).toBe(removedProfile);
      expect(persisted[sessionKey]?.authProfileOverrideSource).toBe("user");
    });
  });

  it.each([
    {
      what: "the chat's own pick",
      inherits: false,
      body: "hello",
      reads: "Your Claude account: its router doesn't offer this account right now",
      card: false,
    },
    // Others read a group's thread too, so it is told nothing of the account: the reason is on the owner's card.
    {
      what: "the pick a thread takes from its parent",
      inherits: true,
      body: "hello",
      reads: CONTACT_FAILURE_TEXT,
      card: true,
    },
    {
      what: "the pick a thread takes from its parent, asked with /btw",
      inherits: true,
      body: "/btw what is this?",
      reads: CONTACT_FAILURE_TEXT,
      card: true,
    },
  ])(
    "an account that is only when picked never answers for $what while the router doesn't list it",
    async ({ inherits, body, reads, card }) => {
      await withTempHome(async (home) => {
        cards.length = 0;
        const picked = "anthropic:via:cliproxy:a1";
        const other = "anthropic:other-key";
        const parentKey = "agent:main:telegram:group:-1001";
        const sessionKey = inherits ? `${parentKey}:thread:7` : "agent:main:main";
        const pickKey = inherits ? parentKey : sessionKey;
        const { cfg, storePath } = seedEnv({
          home,
          sessionKey: pickKey,
          entry: {
            sessionId: "s-pick-alone",
            updatedAt: Date.now(),
            providerOverride: "anthropic",
            modelOverride: "claude-opus-5-6",
            authProfileOverride: picked,
            authProfileOverrideSource: "user",
          },
          authStore: {
            version: 1,
            profiles: { [other]: { type: "api_key", provider: "anthropic", key: "sk-other" } }, // secret-scan-ok
            accountPlace: { [other]: "not_routable" },
          },
          poolAccounts: [other],
          routingModels: ["anthropic/claude-opus-5-6"],
        });
        reconcilePendingRouterDrops({
          connectionProfileId: "cliproxy:default",
          liveProfileIds: new Set(),
          listedIdentities: new Set(),
          newlyMissing: [{ profileId: picked, identityHash: "identity of a1" }],
        });
        const said = replyTexts(
          await getReplyFromConfig(
            {
              Body: body,
              CommandAuthorized: true,
              From: "+1004",
              SenderId: "+1004",
              To: "+2000",
              MessageSid: "m-alone",
              Provider: "telegram",
              SessionKey: sessionKey,
              ...(inherits ? { ParentSessionKey: parentKey } : {}),
            },
            {},
            cfg,
          ),
        ).join("\n");
        expect(piEmbeddedMock.runEmbeddedPiAgent).not.toHaveBeenCalled();
        expect(said).toContain(reads);
        expect(said.includes(CONTACT_FAILURE_TEXT)).toBe(card);
        expect(cards).toEqual(
          card
            ? [
                expect.objectContaining({
                  sessionKey,
                  cardOnly: true,
                  ...(body.startsWith("/btw")
                    ? { rawError: expect.stringContaining("This account can't be used right now.") }
                    : {
                        failure: expect.objectContaining({
                          attempts: [expect.objectContaining({ code: "not_listed_by_router" })],
                        }),
                      }),
                }),
              ]
            : [],
        );
        expect(loadSessionStore(storePath, "test")[pickKey]).toMatchObject({
          authProfileOverride: picked,
          authProfileOverrideSource: "user",
        });
      });
    },
  );

  it.each([
    { who: "the owner", from: "+1004", reads: "isn't listed by its router right now", card: false },
    { who: "an outside contact", from: "+3000", reads: CONTACT_FAILURE_TEXT, card: true },
  ])(
    "a pick of an account alone that its router doesn't list, with no model left to run on, is refused for that account ($who writes)",
    async ({ from, reads, card }) => {
      await withTempHome(async (home) => {
        cards.length = 0;
        const sessionKey = "agent:main:main";
        const picked = "anthropic:via:cliproxy:a1";
        const other = "anthropic:other-key";
        const { cfg, storePath } = seedEnv({
          home,
          sessionKey,
          entry: {
            sessionId: "s-account-alone",
            updatedAt: Date.now(),
            authProfileOverride: picked,
            authProfileOverrideSource: "user",
          },
          authStore: {
            version: 1,
            profiles: { [other]: { type: "api_key", provider: "anthropic", key: "sk-other" } }, // secret-scan-ok
            accountPlace: { [other]: "not_routable" },
          },
          poolAccounts: [other],
          routingModels: ["anthropic/claude-opus-5-6"],
        });
        reconcilePendingRouterDrops({
          connectionProfileId: "cliproxy:default",
          liveProfileIds: new Set(),
          listedIdentities: new Set(),
          newlyMissing: [{ profileId: picked, identityHash: "identity of a1" }],
        });
        const said = replyTexts(
          await getReplyFromConfig(
            {
              Body: "hello",
              From: from,
              SenderId: from,
              To: "+2000",
              MessageSid: "m-account-alone",
              Provider: "telegram",
              SessionKey: sessionKey,
            },
            {},
            cfg,
          ),
        ).join("\n");
        expect(piEmbeddedMock.runEmbeddedPiAgent).not.toHaveBeenCalled();
        expect(said).toContain(reads);
        expect(cards).toEqual(
          card
            ? [
                expect.objectContaining({
                  sessionKey,
                  cardOnly: true,
                  rawError: expect.stringContaining("The picked account isn't available right now"),
                  failure: expect.objectContaining({
                    attempts: [expect.objectContaining({ code: "not_listed_by_router" })],
                  }),
                }),
              ]
            : [],
        );
        expect(loadSessionStore(storePath, "test")[sessionKey]).toMatchObject({
          authProfileOverride: picked,
          authProfileOverrideSource: "user",
        });
      });
    },
  );

  it("doesn't ask Auto, whose answer would replace the pick, while the router may have deleted the picked account", async () => {
    await withTempHome(async (home) => {
      const sessionKey = "agent:main:main";
      const picked = "anthropic:via:cliproxy:a1";
      const other = "openai:live-key";
      const { cfg, storePath } = seedEnv({
        home,
        sessionKey,
        entry: {
          sessionId: "s-auto-waiting",
          updatedAt: Date.now(),
          authProfileOverride: picked,
          authProfileOverrideSource: "user",
        },
        authStore: {
          version: 1,
          profiles: { [other]: { type: "api_key", provider: "openai", key: "sk-openai" } }, // secret-scan-ok
          accountPlace: { [other]: "routable" },
        },
        poolAccounts: [other],
        routingModels: ["openai/gpt-5.5"],
        routingAuto: true,
      });
      reconcilePendingRouterDrops({
        connectionProfileId: "cliproxy:default",
        liveProfileIds: new Set(),
        listedIdentities: new Set(),
        newlyMissing: [{ profileId: picked, identityHash: "identity of a1" }],
      });
      const autoSpy = vi.spyOn(autoModelRun, "runAutoModel");
      await getReplyFromConfig(
        { Body: "hello", From: "+1004", To: "+2000", MessageSid: "m1", Provider: "telegram", SessionKey: sessionKey },
        {},
        cfg,
      );
      expect(autoSpy).not.toHaveBeenCalled();
      expect(piEmbeddedMock.runEmbeddedPiAgent).toHaveBeenCalledTimes(1);
      expect(loadSessionStore(storePath, "test")[sessionKey]).toMatchObject({
        authProfileOverride: picked,
        authProfileOverrideSource: "user",
      });
      autoSpy.mockRestore();
    });
  });

  it("account-only removed pin on a route set to Auto pick does not ask Auto or erase the pin", async () => {
    await withTempHome(async (home) => {
      const sessionKey = "agent:main:main";
      const removedProfile = "anthropic:removed-auto-reply";
      const openaiProfile = "openai:live-key";

      const { cfg, storePath } = seedEnv({
        home,
        sessionKey,
        entry: {
          sessionId: "s-auto-reply",
          updatedAt: Date.now(),
          authProfileOverride: removedProfile,
          authProfileOverrideSource: "user",
        },
        authStore: {
          version: 1,
          profiles: {
            [openaiProfile]: { type: "api_key", provider: "openai", key: "sk-openai" }, // secret-scan-ok
          },
          accountPlace: { [openaiProfile]: "routable" },
        },
        poolAccounts: [openaiProfile],
        removedProfiles: [removedProfile],
        routingModels: ["openai/gpt-5.5"],
        routingAuto: true,
      });

      const autoSpy = vi.spyOn(autoModelRun, "runAutoModel").mockResolvedValue({
        kind: "chosen",
        key: "openai/gpt-5.5",
        provider: "openai",
        model: "gpt-5.5",
        probability: 0.9,
        ranked: [{ key: "openai/gpt-5.5", probability: 0.9 }],
        decidedBy: "openai/gpt-5.5",
        latencyMs: 5,
      });

      const res = await getReplyFromConfig(
        {
          Body: "hello",
          From: "+1004",
          SenderId: "+1004",
          To: "+2000",
          MessageSid: "msg-auto-reply",
          Provider: "telegram",
          SessionKey: sessionKey,
        },
        {},
        cfg,
      );

      expect(autoSpy).not.toHaveBeenCalled();
      expect(piEmbeddedMock.runEmbeddedPiAgent).not.toHaveBeenCalled();
      const texts = replyTexts(res);
      expect(texts).toHaveLength(1);
      expect(texts[0]).toContain("Claude");
      expect(texts[0]).toContain("2026-12-21");

      const persisted = loadSessionStore(storePath, "test");
      expect(persisted[sessionKey]?.authProfileOverride).toBe(removedProfile);
      expect(persisted[sessionKey]?.authProfileOverrideSource).toBe("user");
      expect(persisted[sessionKey]?.modelOverride).toBeUndefined();
      expect(persisted[sessionKey]?.autoModelAsked).toBeUndefined();
      autoSpy.mockRestore();
    });
  });

  it("legacy automatic placement (no source, compaction count set) is not treated as a removed user pin", async () => {
    await withTempHome(async (home) => {
      const sessionKey = "agent:main:main";
      const removedProfile = "anthropic:legacy-auto-placed";
      const liveSibling = "anthropic:live-sibling";

      const { cfg } = seedEnv({
        home,
        sessionKey,
        entry: {
          sessionId: "s-legacy-auto",
          updatedAt: Date.now(),
          providerOverride: "anthropic",
          modelOverride: "claude-opus-5-6",
          authProfileOverride: removedProfile,
          authProfileOverrideCompactionCount: 1,
        },
        authStore: {
          version: 1,
          profiles: {
            [liveSibling]: { type: "api_key", provider: "anthropic", key: "sk-live" }, // secret-scan-ok
          },
          accountPlace: { [liveSibling]: "routable" },
        },
        poolAccounts: [liveSibling],
        removedProfiles: [removedProfile],
        routingModels: ["anthropic/claude-opus-5-6"],
      });

      piEmbeddedMock.runEmbeddedPiAgent.mockResolvedValueOnce({
        payloads: [{ text: "legacy-auto-ok" }],
        meta: {
          durationMs: 5,
          agentMeta: { sessionId: "s-legacy-auto", provider: "anthropic", model: "claude-opus-5-6" },
        },
      });

      const res = await getReplyFromConfig(
        {
          Body: "hello",
          From: "+1004",
          SenderId: "+1004",
          To: "+2000",
          MessageSid: "msg-legacy-auto",
          Provider: "telegram",
          SessionKey: sessionKey,
        },
        {},
        cfg,
      );

      expect(piEmbeddedMock.runEmbeddedPiAgent).toHaveBeenCalledTimes(1);
      expect(replyTexts(res)).toEqual(["legacy-auto-ok"]);
    });
  });

  it("a channel turn whose pool can't be confirmed either stops with the pool's reason alone and keeps the chosen model and account", async () => {
    await withTempHome(async (home) => {
      const { cfg, storePath } = seedBothStops(home);
      // The chosen model has also left the allowed list, which clears a choice whose account is still there.
      const allowlistedCfg: PlayerOneConfig = {
        ...cfg,
        agents: { ...cfg.agents, defaults: { ...cfg.agents?.defaults, models: { "openai/gpt-5.5": {} } } },
      };

      const res = await getReplyFromConfig(
        {
          Body: "hello",
          From: "+1004",
          SenderId: "+1004",
          To: "+2000",
          MessageSid: "msg-both-stops",
          Provider: "telegram",
          SessionKey: BOTH_STOPS_KEY,
        },
        {},
        allowlistedCfg,
      );

      expect(replyTexts(res)).toEqual([ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL]);
      expect(piEmbeddedMock.runEmbeddedPiAgent).not.toHaveBeenCalled();
      expectBothStopsChoiceKept(storePath);
    });
  });

  it("an outside contact in a chat whose picked account was removed reads one sentence, and the owner's card has the reason", async () => {
    await withTempHome(async (home) => {
      const sessionKey = "agent:main:main";
      const removedProfile = "anthropic:removed-key";
      const liveProfile = "anthropic:live-sibling";
      const { cfg, storePath } = seedEnv({
        home,
        sessionKey,
        entry: {
          sessionId: "s-contact",
          updatedAt: Date.now(),
          providerOverride: "anthropic",
          modelOverride: "claude-opus-5-6",
          authProfileOverride: removedProfile,
          authProfileOverrideSource: "user",
        },
        authStore: {
          version: 1,
          profiles: { [liveProfile]: { type: "api_key", provider: "anthropic", key: "sk-live" } }, // secret-scan-ok
          accountPlace: { [liveProfile]: "routable" },
        },
        poolAccounts: [liveProfile],
        removedProfiles: [removedProfile],
      });
      cards.length = 0;

      const res = await getReplyFromConfig(
        {
          Body: "hello",
          From: "+3000",
          SenderId: "+3000",
          To: "+2000",
          MessageSid: "msg-contact",
          Provider: "telegram",
          SessionKey: sessionKey,
        },
        {},
        cfg,
      );

      expect(replyTexts(res)).toEqual([CONTACT_FAILURE_TEXT]);
      expect(cards).toEqual([
        expect.objectContaining({
          sessionKey,
          cardOnly: true,
          rawError: expect.stringContaining("Nothing else was tried"),
        }),
      ]);
      const failure = cards[0]?.failure;
      expect(isModelFallbackFailureError(failure) && serializeOwnersModelFailure(failure).noAnswer).toMatchObject({
        accounts: [],
        cause: { reason: "picked_account_removed", removedAt: Date.UTC(2026, 11, 21) },
        ownMessage: false,
      });
      expect(piEmbeddedMock.runEmbeddedPiAgent).not.toHaveBeenCalled();
      expect(loadSessionStore(storePath, "test")[sessionKey]?.authProfileOverride).toBe(removedProfile);
    });
  });

  it("records a route_account_removed card when a contact turn hits a removed routing account", async () => {
    await withTempHome(async (home) => {
      const sessionKey = "agent:main:main";
      const removedProfile = "anthropic:removed-route";
      const liveProfile = "openai:live-key";
      const { cfg } = seedEnv({
        home,
        sessionKey,
        entry: { sessionId: "s-route-removed-contact", updatedAt: Date.now() },
        authStore: {
          version: 1,
          profiles: { [liveProfile]: { type: "api_key", provider: "openai", key: "sk-live" } }, // secret-scan-ok
          accountPlace: { [liveProfile]: "routable" },
        },
        poolAccounts: [liveProfile],
        removedProfiles: [removedProfile],
        routingModels: [`anthropic/claude-opus-5-5@${removedProfile}`],
      });
      cards.length = 0;

      const res = await getReplyFromConfig(
        {
          Body: "hello",
          From: "+3000",
          SenderId: "+3000",
          To: "+2000",
          MessageSid: "msg-route-removed-contact",
          Provider: "telegram",
          SessionKey: sessionKey,
        },
        {},
        cfg,
      );

      expect(replyTexts(res)).toEqual([CONTACT_FAILURE_TEXT]);
      expect(cards).toEqual([
        expect.objectContaining({
          sessionKey,
          cardOnly: true,
          rawError: expect.stringContaining("Edit the default chain in Routing."),
        }),
      ]);
      expect(refusalCardOf(cards[0]?.failure)?.noAnswer).toMatchObject({
        accounts: [],
        cause: { reason: "route_account_removed" },
        ownMessage: false,
      });
      expect(piEmbeddedMock.runEmbeddedPiAgent).not.toHaveBeenCalled();
    });
  });

  it("records a pools_unreadable card for the owner when pools are unreadable and route is absent", async () => {
    await withTempHome(async (home) => {
      const sessionKey = "agent:main:main";
      const pinned = "openai:acct-o";
      const entry: SessionEntry = {
        sessionId: "s-unreadable-no-route",
        updatedAt: Date.now(),
        providerOverride: "openai",
        modelOverride: "gpt-5.5",
        authProfileOverride: pinned,
        authProfileOverrideSource: "user",
      };
      const { cfg, storePath } = seedEnv({
        home,
        sessionKey,
        entry,
        authStore: {
          version: 1,
          profiles: { [pinned]: { type: "api_key", provider: "openai", key: "sk-live" } }, // secret-scan-ok
          accountPlace: { [pinned]: "routable" },
        },
        poolAccounts: [pinned],
      });
      writeAccountPool({
        id: "pool-other",
        name: "Other Pool",
        isDefault: false,
        accountOrder: [pinned],
        strategy: { kind: "inherit" },
      });
      observePoolFence();
      closeRoutingStore();
      const badDbDir = path.join(home, "unreadable-routing-db");
      fs.mkdirSync(badDbDir, { recursive: true });
      setRoutingDbPathForTests(badDbDir);
      flushRouterCaches();
      cards.length = 0;

      const res = await resolveReplyDirectives({
        ctx: {
          Body: "hello",
          From: "+3000",
          SenderId: "+3000",
          To: "+2000",
          Provider: "telegram",
          Surface: "telegram",
          OriginatingChannel: "telegram",
          ChatType: "direct",
          SessionKey: sessionKey,
        } as MsgContext,
        cfg,
        agentId: "main",
        agentDir: resolveAgentDir(cfg, "main"),
        workspaceDir: path.join(home, "player-one"),
        agentCfg: undefined,
        sessionCtx: {
          Body: "hello",
          From: "+3000",
          SenderId: "+3000",
          To: "+2000",
          Provider: "telegram",
          Surface: "telegram",
        } as TemplateContext,
        sessionEntry: entry,
        sessionStore: { [sessionKey]: entry },
        sessionKey,
        storePath,
        sessionScope: "per-sender",
        groupResolution: undefined,
        isGroup: false,
        triggerBodyNormalized: "hello",
        commandAuthorized: false,
        defaultProvider: "openai",
        defaultModel: "gpt-5.5",
        aliasIndex: { byAlias: new Map(), byKey: new Map() },
        provider: "openai",
        model: "gpt-5.5",
        hasResolvedSentryModelOverride: false,
        typing: createMockTypingController(),
      });

      expect(res).toEqual({ kind: "reply", reply: { text: CONTACT_FAILURE_TEXT, isError: true } });
      expect(cards).toEqual([
        expect.objectContaining({
          sessionKey,
          cardOnly: true,
          rawError: ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL,
        }),
      ]);
      expect(refusalCardOf(cards[0]?.failure)?.noAnswer).toMatchObject({
        accounts: [],
        cause: { reason: "pools_unreadable" },
        ownMessage: false,
      });
    });
  });

  it("a message, sent at once or queued, tells its run which account the route names", async () => {
    await withTempHome(async (home) => {
      const sessionKey = "agent:main:main";
      const namedProfile = "anthropic:named";
      const { cfg } = seedEnv({
        home,
        sessionKey,
        entry: { sessionId: "s-route-account", updatedAt: Date.now() },
        authStore: {
          version: 1,
          profiles: { [namedProfile]: { type: "api_key", provider: "anthropic", key: "sk-named" } }, // secret-scan-ok
          accountPlace: { [namedProfile]: "routable" },
        },
        poolAccounts: [namedProfile],
        routingModels: [`anthropic/claude-opus-5-6@${namedProfile}`],
      });
      const send = (sid: string) =>
        getReplyFromConfig(
          {
            Body: "hello",
            From: "+1004",
            SenderId: "+1004",
            To: "+2000",
            MessageSid: sid,
            Provider: "telegram",
            SessionKey: sessionKey,
          },
          { onBlockReply: async () => {} },
          { ...cfg, messages: { queue: { mode: "followup", debounceMs: 0 } } },
        );
      const asked = () => piEmbeddedMock.runEmbeddedPiAgent.mock.calls.map(([call]) => call);
      const handedOver = expect.objectContaining({
        authProfileId: namedProfile,
        routeAccount: expect.objectContaining({ profileId: namedProfile }),
      });

      await send("msg-route-account-now");
      expect(asked()).toEqual([handedOver]);

      try {
        piEmbeddedMock.isEmbeddedPiRunActive.mockReturnValue(true);
        await send("msg-route-account-queued");
        expect(getFollowupQueueDepth(sessionKey)).toBe(1);
        piEmbeddedMock.isEmbeddedPiRunActive.mockReturnValue(false);
        scheduleFollowupDrain(sessionKey, async () => {
          throw new Error("the queued runner was not kept");
        });
        await vi.waitFor(() => expect(asked()).toEqual([handedOver, handedOver]));
        await vi.waitFor(() => expect(getFollowupQueueDepth(sessionKey)).toBe(0));
      } finally {
        piEmbeddedMock.isEmbeddedPiRunActive.mockReturnValue(false);
        clearFollowupQueue(sessionKey);
      }
    });
  });

  it("a queued message whose pool can't be confirmed either stops with the pool's reason alone, as a channel turn does, and keeps the chosen model and account", async () => {
    await withTempHome(async (home) => {
      const { cfg, storePath, entry } = seedBothStops(home);
      const onBlockReply = vi.fn(async (_payload: { text?: string }) => {});
      const runQueued = createFollowupRunner({
        opts: { onBlockReply },
        typing: createMockTypingController(),
        typingMode: "never",
        sessionEntry: entry,
        sessionStore: { [BOTH_STOPS_KEY]: entry },
        sessionKey: BOTH_STOPS_KEY,
        storePath,
        defaultModel: "openai/gpt-5.5",
      });

      // Queued while the pool could still be confirmed.
      await runQueued(
        createMockFollowupRun({
          run: {
            agentId: "main",
            agentDir: resolveAgentDir(cfg, "main"),
            sessionId: entry.sessionId,
            sessionKey: BOTH_STOPS_KEY,
            messageProvider: "telegram",
            senderIsOwner: true,
            ownerAuthoritySource: "connection",
            config: cfg,
            provider: "anthropic",
            model: "claude-opus-5-6",
            pickedModel: true,
            authProfileId: BOTH_STOPS_REMOVED,
            authProfileIdSource: "user",
            poolId: "inherited-pool",
            resolvedPool: { poolId: "inherited-pool", source: "session_inherited" },
          },
        }),
      );

      expect(onBlockReply).toHaveBeenCalledTimes(1);
      const text = onBlockReply.mock.calls[0]?.[0]?.text ?? "";
      expect(text).toBe(ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL);
      expect(piEmbeddedMock.runEmbeddedPiAgent).not.toHaveBeenCalled();
      expectBothStopsChoiceKept(storePath);
    });
  });

  it.each([
    { named: "the default", fate: "removed", told: "Edit the default chain in Routing." },
    { named: "a rule", fate: "removed", told: "Edit rule work in Routing." },
    { named: "the default", fate: "taken out of it and removed", told: "Send it again to use your routing" },
    { named: "a rule", fate: "taken out of it and removed", told: "Send it again to use your routing" },
    { named: "the default", fate: "no longer named and removed", told: "Send it again to use your routing" },
    { named: "the default", fate: "replaced by another and removed", told: "fallback-answered" },
    { named: "the default", fate: "kept", told: "fallback-answered" },
  ])(
    "a queued message whose account, named by $named, is $fate before it runs: $told",
    async ({ named, fate, told }) => {
      const removed = fate !== "kept";
      await withTempHome(async (home) => {
        const sessionKey = "agent:main:main";
        const namedProfile = "anthropic:named";
        const liveProfile = "anthropic:live-sibling";
        const otherProfile = "openai:live-key";
        const models = [`anthropic/claude-opus-5-6@${namedProfile}`, "openai/gpt-5.5"];
        const { cfg } = seedEnv({
          home,
          sessionKey,
          entry: { sessionId: "s-queued", updatedAt: Date.now() },
          authStore: {
            version: 1,
            profiles: {
              [namedProfile]: { type: "api_key", provider: "anthropic", key: "sk-named" }, // secret-scan-ok
              [liveProfile]: { type: "api_key", provider: "anthropic", key: "sk-live" }, // secret-scan-ok
              [otherProfile]: { type: "api_key", provider: "openai", key: "sk-openai" }, // secret-scan-ok
            },
            accountPlace: { [namedProfile]: "routable", [liveProfile]: "routable", [otherProfile]: "routable" },
          },
          poolAccounts: [namedProfile, liveProfile, otherProfile],
          routingModels: models,
        });
        if (named === "a rule") {
          writeRoutingTable({
            rules: [{ id: "work", when: [{ provider: "agent", value: "main" }], use: { models } }],
            default: { models: ["openai/gpt-5.5"] },
          });
          flushRouterCaches();
        }
        const onBlockReply = vi.fn(async (_payload: { text?: string }) => {});

        try {
          // Another turn is running, so the message waits.
          piEmbeddedMock.isEmbeddedPiRunActive.mockReturnValue(true);
          const direct = await getReplyFromConfig(
            {
              Body: "hello",
              From: "+1004",
              SenderId: "+1004",
              To: "+2000",
              MessageSid: `msg-queued-${named}-${fate}`,
              Provider: "telegram",
              SessionKey: sessionKey,
            },
            { onBlockReply },
            { ...cfg, messages: { queue: { mode: "followup", debounceMs: 0 } } },
          );
          expect(replyTexts(direct)).toEqual([]);
          expect(getFollowupQueueDepth(sessionKey)).toBe(1);
          expect(piEmbeddedMock.runEmbeddedPiAgent).not.toHaveBeenCalled();

          const changedTo = {
            "taken out of it and removed": "openai/gpt-5.5",
            "no longer named and removed": "anthropic/claude-opus-5-6",
            "replaced by another and removed": `anthropic/claude-opus-5-6@${liveProfile}`,
          }[fate];
          if (changedTo) {
            writeRoutingTable({ default: { models: [changedTo] } });
            flushRouterCaches();
          }
          if (removed) {
            expect(await deleteAuthProfile({ profileId: namedProfile })).toMatchObject({ status: "deleted" });
          }
          piEmbeddedMock.isEmbeddedPiRunActive.mockReturnValue(false);
          // The queue runs the message with the runner it was queued with, not this one.
          scheduleFollowupDrain(sessionKey, async () => {
            throw new Error("the queued runner was not kept");
          });
          await vi.waitFor(() => expect(onBlockReply).toHaveBeenCalled());
          await vi.waitFor(() => expect(getFollowupQueueDepth(sessionKey)).toBe(0));
        } finally {
          piEmbeddedMock.isEmbeddedPiRunActive.mockReturnValue(false);
          clearFollowupQueue(sessionKey);
        }

        expect(onBlockReply).toHaveBeenCalledTimes(1);
        const text = onBlockReply.mock.calls[0]?.[0]?.text ?? "";
        expect(text).toContain(told);
        expect(text).not.toContain(namedProfile);
        if (told !== "fallback-answered") {
          expect(text).toContain("Nothing else was tried.");
          expect(text).not.toContain("Agent failed before reply");
          expect(piEmbeddedMock.runEmbeddedPiAgent).not.toHaveBeenCalled();
        } else {
          expect(piEmbeddedMock.runEmbeddedPiAgent).toHaveBeenCalledTimes(1);
          expect(piEmbeddedMock.runEmbeddedPiAgent.mock.calls[0]?.[0]).toMatchObject({
            provider: "anthropic",
            authProfileId: removed ? liveProfile : namedProfile,
          });
        }
      });
    },
  );
});
