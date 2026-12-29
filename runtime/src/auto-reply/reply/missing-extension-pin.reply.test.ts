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
import { EXTENSION_NOT_INSTALLED_ERROR_CODE } from "../../agents/auth-profiles/extension-ready.js";
import { recheckAuthSingleStoreEnabled } from "../../agents/auth-profiles/paths.js";
import { pickedAccountUnableToServe } from "../../agents/auth-profiles/picked-account-extension-failure.js";
import { runBtwSideQuestion } from "../../agents/btw.js";
import { FailoverError } from "../../agents/failover-error.js";
import { loadModelCatalog } from "../../agents/model-catalog.js";
import { getProvider, setProvidersDbPathForTests, upsertProvider } from "../../agents/providers/store.js";
import {
  clearVirtualAccountAdaptersForTests,
  setVirtualAccountAdapterLoader,
} from "../../agents/providers/virtual-account-adapter.js";
import { writeAccountPool } from "../../agents/routing/pools-store.js";
import { flushRouterCaches, primeRouterCatalog, resolveRoute } from "../../agents/routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } from "../../agents/routing/store.js";
import {
  setProviderExtensionInstalledResolver,
  setProviderExtensionInstalledStateResolver,
} from "../../canon/provider-extension-installed.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { clearSessionStoreCacheForTest, loadSessionStore, type SessionEntry } from "../../config/sessions.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { getReplyFromConfig } from "../reply.js";
import { createFollowupRunner } from "./followup-runner.js";
import { clearFollowupQueue, getExistingFollowupQueue } from "./queue/state.js";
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
  compactEmbeddedPiSession: vi.fn().mockResolvedValue({ ok: true, compacted: true }),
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

const NOW = Date.UTC(2026, 11, 22, 5, 0, 0);
const EMAIL_SUB = "anthropic:alice@example.com";
const FALLBACK_OPENAI = "openai:fallback-key";

function unmountAnthropicSubscription(): void {
  setProviderExtensionInstalledResolver((providerId, credType) => {
    if (providerId === "anthropic") {
      return credType === "api_key" || credType === undefined;
    }
    return true;
  });
}

function replyTexts(result: Awaited<ReturnType<typeof getReplyFromConfig>>): string[] {
  if (!result) {
    return [];
  }
  const list = Array.isArray(result) ? result : [result];
  return list.map((item) => item.text ?? "").filter(Boolean);
}

function seedChannelEnv(home: string, sessionKey: string, entry: SessionEntry) {
  const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(home, ".1p");
  fs.mkdirSync(stateDir, { recursive: true });
  setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
  setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
  setProvidersDbPathForTests(path.join(home, "providers.db"));

  if (!getProvider("anthropic")) {
    upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
  }
  if (!getProvider("openai")) {
    upsertProvider({ id: "openai", type: "openai", enabled: true, discovery: false }, "operator");
  }

  const storePath = path.join(home, "sessions.json");
  fs.writeFileSync(storePath, JSON.stringify({ [sessionKey]: entry }, null, 2));

  const cfg = {
    agents: { defaults: { workspace: path.join(home, "player-one") } },
    channels: { telegram: { allowFrom: ["*"] } },
    // The person writing is the owner, who reads the full reason.
    commands: { ownerAllowFrom: ["12345"] },
    session: { store: storePath, mainKey: "main" },
  } as PlayerOneConfig;

  const authStore: authProfilesModule.AuthProfileStore = {
    version: 1,
    profiles: {
      [EMAIL_SUB]: {
        type: "oauth",
        provider: "anthropic",
        access: "ant-access", // secret-scan-ok: test fixture
        refresh: "ant-refresh", // secret-scan-ok: test fixture
        expires: Date.now() + 3_600_000,
      },
      [FALLBACK_OPENAI]: { type: "api_key", provider: "openai", key: "sk-fb" }, // secret-scan-ok: test fixture
    },
    accountPlace: { [EMAIL_SUB]: "routable", [FALLBACK_OPENAI]: "routable" },
    order: { anthropic: [EMAIL_SUB], openai: [FALLBACK_OPENAI] },
  };
  authProfilesModule.saveAuthProfileStore(authStore);
  authProfilesModule.saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));

  writeAccountPool({
    id: "default",
    name: "Default Pool",
    isDefault: true,
    accountOrder: [EMAIL_SUB, FALLBACK_OPENAI],
    strategy: { kind: "inherit" },
  });
  writeRoutingTable({
    default: { models: ["anthropic/claude-opus-5-6", "openai/gpt-5.5"] },
  });
  flushRouterCaches();
  return { cfg, storePath };
}

type PickKind = "user-account" | "older-user-account-no-source" | "model-at-account" | "account-only";
const PICK_KINDS: readonly PickKind[] = [
  "user-account",
  "older-user-account-no-source",
  "model-at-account",
  "account-only",
];

/** A chat's row with the sign-in picked in each way a pick can be stored. */
function pickedRow(kind: PickKind, sessionId: string): SessionEntry {
  const base = { sessionId, updatedAt: NOW };
  const model = { providerOverride: "anthropic", modelOverride: "claude-opus-5-6" };
  switch (kind) {
    case "user-account":
      return { ...base, ...model, authProfileOverride: EMAIL_SUB, authProfileOverrideSource: "user" };
    case "older-user-account-no-source":
      return { ...base, ...model, authProfileOverride: EMAIL_SUB };
    case "model-at-account":
      return { ...base, ...model, modelOverride: `claude-opus-5-6@${EMAIL_SUB}` };
    case "account-only":
      return { ...base, authProfileOverride: EMAIL_SUB, authProfileOverrideSource: "user" };
  }
}

/** The extension list can't be read for the sign-in: whether its extension is installed is not known. */
function makeSignInExtensionUnreadable(): void {
  setProviderExtensionInstalledStateResolver((providerId, credType) =>
    providerId === "anthropic" && credType !== undefined && credType !== "api_key" ? "unknown" : "installed",
  );
}

/** Any account that is asked answers, so a turn that leaves the pick shows who paid. */
function answerOnAnyAccount(sessionId: string): void {
  piEmbeddedMock.runEmbeddedPiAgent.mockReset();
  piEmbeddedMock.runEmbeddedPiAgent.mockImplementation(async (params: { provider: string; model: string }) => ({
    payloads: [{ text: "answered" }],
    meta: { durationMs: 10, agentMeta: { sessionId, provider: params.provider, model: params.model } },
  }));
}

/**
 * The extension list turns unreadable while the run waits. As the real run does after its wait, this one asks whether
 * the picked account it was handed can still serve; handed none, whatever account it was given answers.
 */
function turnUnreadableWhileTheRunWaits(sessionId: string): void {
  answerOnAnyAccount(sessionId);
  const answer = piEmbeddedMock.runEmbeddedPiAgent.getMockImplementation()!;
  piEmbeddedMock.runEmbeddedPiAgent.mockImplementation(async (params) => {
    makeSignInExtensionUnreadable();
    const unable = pickedAccountUnableToServe({
      store: authProfilesModule.ensureAuthProfileStore(params.agentDir, { allowKeychainPrompt: false }),
      pickedAccountId: params.pickedAccountId,
      provider: params.provider,
      model: params.model,
      poolId: params.poolId,
    });
    if (unable) {
      throw unable;
    }
    return await answer(params);
  });
}

function accountsAsked(): { provider: string; account: string | undefined }[] {
  return piEmbeddedMock.runEmbeddedPiAgent.mock.calls.map(([run]) => ({
    provider: run.provider,
    account: run.authProfileId ?? run.allowedProfileIds?.[0],
  }));
}

describe("channel reply missing-extension stop for picked accounts", () => {
  let prevSingleStore: string | undefined;

  beforeEach(() => {
    prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "1";
    recheckAuthSingleStoreEnabled();
    vi.clearAllMocks();
    clearSessionStoreCacheForTest();
    vi.mocked(loadModelCatalog).mockResolvedValue([
      { provider: "anthropic", id: "claude-opus-5-6", name: "Claude Opus", contextWindow: 200_000 },
      { provider: "openai", id: "gpt-5.5", name: "GPT 5.5", contextWindow: 200_000 },
    ]);
  });

  afterEach(() => {
    setProviderExtensionInstalledResolver(undefined);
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

  it("stops picked account and model@account on a channel with neutral wording and no fallback, and resumes when extension returns", async () => {
    for (const kind of ["user-account", "model-at-account"] as const) {
      await withTempHome(async (home) => {
        const sessionKey = "agent:main:main";
        const entry: SessionEntry =
          kind === "user-account"
            ? {
                sessionId: `s-chan-${kind}`,
                updatedAt: NOW,
                providerOverride: "anthropic",
                modelOverride: "claude-opus-5-6",
                authProfileOverride: EMAIL_SUB,
                authProfileOverrideSource: "user",
              }
            : {
                sessionId: `s-chan-${kind}`,
                updatedAt: NOW,
                providerOverride: "anthropic",
                modelOverride: `claude-opus-5-6@${EMAIL_SUB}`,
              };
        const { cfg, storePath } = seedChannelEnv(home, sessionKey, entry);
        unmountAnthropicSubscription();
        piEmbeddedMock.runEmbeddedPiAgent.mockReset();

        const res = await getReplyFromConfig(
          {
            Body: "hello from telegram",
            From: "telegram:12345",
            SenderId: "12345",
            To: "telegram:bot",
            Provider: "telegram",
            Surface: "telegram",
            ChatType: "direct",
            SessionKey: sessionKey,
          },
          {},
          cfg,
        );

        expect(piEmbeddedMock.runEmbeddedPiAgent).not.toHaveBeenCalled();
        const texts = replyTexts(res);
        expect(texts).toHaveLength(1);
        expect(texts[0]).toContain("sign-in extension is not installed");
        expect(texts[0]).toContain("Nothing else was tried");
        expect(texts[0]).not.toContain("alice@example.com");
        expect(texts[0]).not.toContain(EMAIL_SUB);

        const persisted = loadSessionStore(storePath, "test")[sessionKey];
        if (kind === "user-account") {
          expect(persisted?.authProfileOverride).toBe(EMAIL_SUB);
          expect(persisted?.modelOverride).toBe("claude-opus-5-6");
        } else {
          expect(persisted?.modelOverride).toBe(`claude-opus-5-6@${EMAIL_SUB}`);
        }

        // Reinstall extension: the same chat answers normally on anthropic.
        setProviderExtensionInstalledResolver(undefined);
        flushRouterCaches();
        piEmbeddedMock.runEmbeddedPiAgent.mockResolvedValue({
          payloads: [{ text: "channel-resumed" }],
          meta: {
            durationMs: 10,
            agentMeta: { sessionId: entry.sessionId, provider: "anthropic", model: "claude-opus-5-6" },
          },
        });

        const resumed = await getReplyFromConfig(
          {
            Body: "second message",
            From: "telegram:12345",
            SenderId: "12345",
            To: "telegram:bot",
            Provider: "telegram",
            Surface: "telegram",
            ChatType: "direct",
            SessionKey: sessionKey,
          },
          {},
          cfg,
        );
        expect(replyTexts(resumed).join("\n")).toContain("channel-resumed");
        expect(piEmbeddedMock.runEmbeddedPiAgent).toHaveBeenCalledTimes(1);
        expect(piEmbeddedMock.runEmbeddedPiAgent.mock.calls[0]?.[0]?.provider).toBe("anthropic");
      });
    }
  });

  it("control: auto-placed and unpinned channel chats still answer via fallback", async () => {
    for (const kind of ["auto", "unpinned"] as const) {
      await withTempHome(async (home) => {
        const sessionKey = "agent:main:main";
        const entry: SessionEntry =
          kind === "auto"
            ? {
                sessionId: "s-auto-chan",
                updatedAt: NOW,
                authProfileOverride: EMAIL_SUB,
                authProfileOverrideSource: "auto",
              }
            : { sessionId: "s-unpinned-chan", updatedAt: NOW };
        const { cfg } = seedChannelEnv(home, sessionKey, entry);
        unmountAnthropicSubscription();
        piEmbeddedMock.runEmbeddedPiAgent.mockReset();
        piEmbeddedMock.runEmbeddedPiAgent.mockImplementation(async (params: { provider: string; model: string }) => {
          if (params.provider === "anthropic") {
            throw new FailoverError("extension missing", {
              reason: "auth_permanent",
              code: EXTENSION_NOT_INSTALLED_ERROR_CODE,
              provider: "anthropic",
              model: params.model,
              profileId: EMAIL_SUB,
            });
          }
          return {
            payloads: [{ text: "fallback-answered" }],
            meta: {
              durationMs: 10,
              agentMeta: { sessionId: entry.sessionId, provider: params.provider, model: params.model },
            },
          };
        });

        const res = await getReplyFromConfig(
          {
            Body: "hello",
            From: "telegram:12345",
            SenderId: "12345",
            To: "telegram:bot",
            Provider: "telegram",
            Surface: "telegram",
            ChatType: "direct",
            SessionKey: sessionKey,
          },
          {},
          cfg,
        );
        expect(replyTexts(res).join("\n")).toContain("fallback-answered");
      });
    }
  });

  it("stops an older pick with no recorded authProfileOverrideSource on channel and chat.send webchat, and refuses /btw and queued follow-ups with safe text", async () => {
    await withTempHome(async (home) => {
      const sessionKey = "agent:main:main";
      const transcriptPath = path.join(home, "s-older-pick.jsonl");
      fs.writeFileSync(
        transcriptPath,
        `${JSON.stringify({ type: "session", version: 3, id: "s-older-pick", timestamp: new Date(NOW).toISOString(), cwd: home })}\n${JSON.stringify(
          {
            type: "message",
            id: "m1",
            parentId: null,
            timestamp: new Date(NOW).toISOString(),
            message: { role: "user", content: [{ type: "text", text: "earlier turn" }] },
          },
        )}\n${JSON.stringify({
          type: "message",
          id: "m2",
          parentId: "m1",
          timestamp: new Date(NOW).toISOString(),
          message: { role: "assistant", content: [{ type: "text", text: "earlier reply" }] },
        })}\n`,
        "utf-8",
      );
      // Older pick: authProfileOverride set with NO authProfileOverrideSource and NO compactionCount.
      const entry: SessionEntry = {
        sessionId: "s-older-pick",
        sessionFile: transcriptPath,
        updatedAt: NOW,
        providerOverride: "anthropic",
        modelOverride: "claude-opus-5-6",
        authProfileOverride: EMAIL_SUB,
      };
      const { cfg, storePath } = seedChannelEnv(home, sessionKey, entry);
      unmountAnthropicSubscription();
      piEmbeddedMock.runEmbeddedPiAgent.mockReset();

      // 1. Channel turn stops with safe text (not "credentials rejected") and preserves the older pick.
      const chanRes = await getReplyFromConfig(
        {
          Body: "hello from telegram",
          From: "telegram:12345",
          SenderId: "12345",
          To: "telegram:bot",
          Provider: "telegram",
          Surface: "telegram",
          ChatType: "direct",
          SessionKey: sessionKey,
        },
        {},
        cfg,
      );
      expect(piEmbeddedMock.runEmbeddedPiAgent).not.toHaveBeenCalled();
      const chanTexts = replyTexts(chanRes);
      expect(chanTexts).toHaveLength(1);
      expect(chanTexts[0]).toContain("sign-in extension is not installed");
      expect(chanTexts[0]).toContain("Nothing else was tried");
      expect(chanTexts[0]).not.toContain("credentials rejected");
      expect(chanTexts[0]).not.toContain("alice@example.com");
      expect(chanTexts[0]).not.toContain(EMAIL_SUB);

      // 2. chat.send reply path (webchat surface) stops with the same safe text.
      const webRes = await getReplyFromConfig(
        {
          Body: "hello from chat.send",
          From: "webchat:user",
          To: "webchat:bot",
          Provider: "webchat",
          Surface: "webchat",
          ChatType: "direct",
          SessionKey: sessionKey,
        },
        {},
        cfg,
      );
      expect(piEmbeddedMock.runEmbeddedPiAgent).not.toHaveBeenCalled();
      const webTexts = replyTexts(webRes);
      expect(webTexts).toHaveLength(1);
      expect(webTexts[0]).toContain("sign-in extension is not installed");
      expect(webTexts[0]).not.toContain("alice@example.com");

      // 3. /btw refuses with safe text (no raw profile id or email).
      let btwErr: unknown;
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
        btwErr = err;
      }
      expect(btwErr).toBeInstanceOf(Error);
      expect((btwErr as Error).message).toContain("sign-in extension is not installed");
      expect((btwErr as Error).message).not.toContain("alice@example.com");
      expect((btwErr as Error).message).not.toContain(EMAIL_SUB);

      // 4. Queued follow-up delivers the refusal payload instead of stopping silently.
      const onBlockReply = vi.fn(async (_payload: { text?: string }) => {});
      const runQueued = createFollowupRunner({
        opts: { onBlockReply },
        typing: createMockTypingController(),
        typingMode: "never",
        sessionEntry: entry,
        sessionStore: { [sessionKey]: entry },
        sessionKey,
        storePath,
        defaultModel: "openai/gpt-5.5",
      });
      await runQueued(
        createMockFollowupRun({
          run: {
            agentId: "main",
            agentDir: resolveAgentDir(cfg, "main"),
            sessionId: entry.sessionId,
            sessionKey,
            messageProvider: "telegram",
            senderIsOwner: true,
            ownerAuthoritySource: "connection",
            config: cfg,
            provider: "anthropic",
            model: "claude-opus-5-6",
            pickedModel: true,
            authProfileId: EMAIL_SUB,
            authProfileIdSource: "user",
          },
        }),
      );
      expect(onBlockReply).toHaveBeenCalledTimes(1);
      const queuedText = onBlockReply.mock.calls[0]?.[0]?.text ?? "";
      expect(queuedText).toContain("sign-in extension is not installed");
      expect(queuedText).toContain("Nothing else was tried");
      expect(queuedText).not.toContain("alice@example.com");
      expect(loadSessionStore(storePath, "test")[sessionKey]?.authProfileOverride).toBe(EMAIL_SUB);
    });
  });

  it("stops a chat with only a picked account and no stored modelOverride even when the route moves to another provider or has no model left", async () => {
    await withTempHome(async (home) => {
      const sessionKey = "agent:main:main";
      // Account-only pin (no modelOverride/providerOverride, as saved by /model <default>@account).
      const entry: SessionEntry = {
        sessionId: "s-acct-only-chan",
        updatedAt: NOW,
        authProfileOverride: EMAIL_SUB,
        authProfileOverrideSource: "user",
      };
      const { cfg, storePath } = seedChannelEnv(home, sessionKey, entry);
      unmountAnthropicSubscription();
      piEmbeddedMock.runEmbeddedPiAgent.mockReset();

      // 1. Route drops anthropic (its only account's extension is missing) and moves to openai/gpt-5.5 -> must still stop.
      const resWithFallback = await getReplyFromConfig(
        {
          Body: "hello",
          From: "telegram:12345",
          SenderId: "12345",
          To: "telegram:bot",
          Provider: "telegram",
          Surface: "telegram",
          ChatType: "direct",
          SessionKey: sessionKey,
        },
        {},
        cfg,
      );
      expect(piEmbeddedMock.runEmbeddedPiAgent).not.toHaveBeenCalled();
      const textsWithFallback = replyTexts(resWithFallback);
      expect(textsWithFallback).toHaveLength(1);
      expect(textsWithFallback[0]).toContain("sign-in extension is not installed");
      expect(textsWithFallback[0]).not.toContain("alice@example.com");
      expect(loadSessionStore(storePath, "test")[sessionKey]?.authProfileOverride).toBe(EMAIL_SUB);

      // 2. With no other account/provider in the route at all -> stops with missing-extension refusal, not generic "no model".
      writeAccountPool({
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: [EMAIL_SUB],
        strategy: { kind: "inherit" },
      });
      writeRoutingTable({ default: { models: ["anthropic/claude-opus-5-6"] } });
      flushRouterCaches();

      const resNoRoute = await getReplyFromConfig(
        {
          Body: "hello again",
          From: "telegram:12345",
          SenderId: "12345",
          To: "telegram:bot",
          Provider: "telegram",
          Surface: "telegram",
          ChatType: "direct",
          SessionKey: sessionKey,
        },
        {},
        cfg,
      );
      expect(piEmbeddedMock.runEmbeddedPiAgent).not.toHaveBeenCalled();
      const textsNoRoute = replyTexts(resNoRoute);
      expect(textsNoRoute).toHaveLength(1);
      expect(textsNoRoute[0]).toContain("sign-in extension is not installed");
      expect(textsNoRoute[0]).not.toContain("alice@example.com");
      expect(loadSessionStore(storePath, "test")[sessionKey]?.authProfileOverride).toBe(EMAIL_SUB);
    });
  });

  it("keeps an account-only router pin when its adapter is not registered yet at start and runs only that account", async () => {
    await withTempHome(async (home) => {
      const sessionKey = "agent:main:main";
      const viaProfile = "anthropic:via:cliproxy:a1";
      const entry: SessionEntry = {
        sessionId: "s-acct-only-router-startup",
        updatedAt: NOW,
        authProfileOverride: viaProfile,
        authProfileOverrideSource: "user",
      };
      const { cfg, storePath } = seedChannelEnv(home, sessionKey, entry);
      const routerStore: authProfilesModule.AuthProfileStore = {
        version: 1,
        profiles: {
          [viaProfile]: {
            type: "api_key",
            provider: "anthropic",
            key: "cliproxy-client-key", // secret-scan-ok: test fixture
            accountKind: "subscription",
            servedModels: ["claude-opus-5-6"],
            servedKinds: ["chat"],
            via: {
              adapter: "cliproxy",
              connectionProfileId: "cliproxy:default",
              prefix: "a1",
              ref: "auth_claude_1",
              label: "CLIProxyAPI",
            },
          },
          [FALLBACK_OPENAI]: { type: "api_key", provider: "openai", key: "sk-fb" }, // secret-scan-ok: test fixture
        },
        accountPlace: { [viaProfile]: "routable", [FALLBACK_OPENAI]: "routable" },
        order: { anthropic: [viaProfile], openai: [FALLBACK_OPENAI] },
      };
      authProfilesModule.saveAuthProfileStore(routerStore);
      authProfilesModule.saveAuthProfileStore(routerStore, resolveAgentDir(cfg, "main"));
      writeAccountPool({
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: [viaProfile, FALLBACK_OPENAI],
        strategy: { kind: "inherit" },
      });
      writeRoutingTable({ default: { models: ["anthropic/claude-opus-5-6", "openai/gpt-5.5"] } });
      flushRouterCaches();

      // Adapter not registered in memory yet, while manifest says installed -> unknown state.
      clearVirtualAccountAdaptersForTests();
      setProviderExtensionInstalledResolver(() => true);

      piEmbeddedMock.runEmbeddedPiAgent.mockReset();
      piEmbeddedMock.runEmbeddedPiAgent.mockResolvedValueOnce({
        payloads: [{ text: "router answered" }],
        meta: { agentMeta: { provider: "anthropic", model: "claude-opus-5-6" } },
      });

      const res = await getReplyFromConfig(
        {
          Body: "hello",
          From: "telegram:12345",
          SenderId: "12345",
          To: "telegram:bot",
          Provider: "telegram",
          Surface: "telegram",
          ChatType: "direct",
          SessionKey: sessionKey,
        },
        {},
        cfg,
      );
      expect(replyTexts(res)).toEqual(["router answered"]);
      expect(piEmbeddedMock.runEmbeddedPiAgent).toHaveBeenCalledTimes(1);
      expect(piEmbeddedMock.runEmbeddedPiAgent.mock.calls[0]?.[0]).toEqual(
        expect.objectContaining({
          provider: "anthropic",
          model: "claude-opus-5-6",
          authProfileId: viaProfile,
        }),
      );
      expect(loadSessionStore(storePath, "test")[sessionKey]?.authProfileOverride).toBe(viaProfile);
      expect(loadSessionStore(storePath, "test")[sessionKey]?.authProfileOverrideSource).toBe("user");
      clearVirtualAccountAdaptersForTests();
    });
  });

  it("keeps an account-only router pin when no default models are written and for Auto while the adapter is not registered yet", async () => {
    await withTempHome(async (home) => {
      const sessionKey = "agent:main:main";
      const viaProfile = "anthropic:via:cliproxy:a1";
      const entry: SessionEntry = {
        sessionId: "s-acct-only-router-no-defaults",
        updatedAt: NOW,
        authProfileOverride: viaProfile,
        authProfileOverrideSource: "user",
      };
      const { cfg, storePath } = seedChannelEnv(home, sessionKey, entry);
      const routerStore: authProfilesModule.AuthProfileStore = {
        version: 1,
        profiles: {
          [viaProfile]: {
            type: "api_key",
            provider: "anthropic",
            key: "cliproxy-client-key", // secret-scan-ok: test fixture
            accountKind: "subscription",
            servedModels: ["claude-opus-5-6"],
            servedKinds: ["chat"],
            via: {
              adapter: "cliproxy",
              connectionProfileId: "cliproxy:default",
              prefix: "a1",
              ref: "auth_claude_1",
              label: "CLIProxyAPI",
            },
          },
          [FALLBACK_OPENAI]: { type: "api_key", provider: "openai", key: "sk-fb" }, // secret-scan-ok: test fixture
        },
        accountPlace: { [viaProfile]: "routable", [FALLBACK_OPENAI]: "routable" },
        order: { anthropic: [viaProfile], openai: [FALLBACK_OPENAI] },
      };
      authProfilesModule.saveAuthProfileStore(routerStore);
      authProfilesModule.saveAuthProfileStore(routerStore, resolveAgentDir(cfg, "main"));
      writeAccountPool({
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: [viaProfile, FALLBACK_OPENAI],
        strategy: { kind: "inherit" },
      });
      // No default models written: route derives from the pool's connected providers.
      writeRoutingTable({ default: { models: [] } });
      flushRouterCaches();

      clearVirtualAccountAdaptersForTests();
      // Nothing loads the adapter on demand either.
      setVirtualAccountAdapterLoader(undefined);
      setProviderExtensionInstalledResolver(() => true);
      await primeRouterCatalog(cfg);

      piEmbeddedMock.runEmbeddedPiAgent.mockReset();
      piEmbeddedMock.runEmbeddedPiAgent.mockResolvedValueOnce({
        payloads: [{ text: "router implicit default answered" }],
        meta: { agentMeta: { provider: "anthropic", model: "claude-opus-5-6" } },
      });

      const res = await getReplyFromConfig(
        {
          Body: "hello",
          From: "telegram:12345",
          SenderId: "12345",
          To: "telegram:bot",
          Provider: "telegram",
          Surface: "telegram",
          ChatType: "direct",
          SessionKey: sessionKey,
        },
        {},
        cfg,
      );
      expect(replyTexts(res)).toEqual(["router implicit default answered"]);
      expect(piEmbeddedMock.runEmbeddedPiAgent).toHaveBeenCalledTimes(1);
      expect(piEmbeddedMock.runEmbeddedPiAgent.mock.calls[0]?.[0]).toEqual(
        expect.objectContaining({
          provider: "anthropic",
          authProfileId: viaProfile,
        }),
      );
      expect(loadSessionStore(storePath, "test")[sessionKey]?.authProfileOverride).toBe(viaProfile);
      expect(loadSessionStore(storePath, "test")[sessionKey]?.authProfileOverrideSource).toBe("user");

      // Auto with no default models written also still sees the router's provider as connected.
      writeRoutingTable({ default: { auto: true, models: [] } });
      flushRouterCaches();
      await primeRouterCatalog(cfg);
      const autoRoute = resolveRoute({
        cfg,
        context: { agentId: "main", sessionId: sessionKey, taskKind: "chat" },
      });
      expect(autoRoute.source).not.toBe("none");
      if (autoRoute.source !== "none") {
        expect(autoRoute.primary.provider).toBe("anthropic");
      }
      clearVirtualAccountAdaptersForTests();
    });
  });

  it("holds an older account pick with no recorded source to that account while its adapter is not loaded and the account is at its limit", async () => {
    await withTempHome(async (home) => {
      const sessionKey = "agent:main:main";
      const viaProfile = "anthropic:via:cliproxy:a1";
      // Older pick with no authProfileOverrideSource recorded (counts as operator's).
      const entry: SessionEntry = {
        sessionId: "s-legacy-unknown-cooldown",
        updatedAt: NOW,
        providerOverride: "anthropic",
        modelOverride: "claude-opus-5-6",
        authProfileOverride: viaProfile,
      };
      const { cfg, storePath } = seedChannelEnv(home, sessionKey, entry);
      const routerStore: authProfilesModule.AuthProfileStore = {
        version: 1,
        profiles: {
          [viaProfile]: {
            type: "api_key",
            provider: "anthropic",
            key: "cliproxy-client-key", // secret-scan-ok: test fixture
            accountKind: "subscription",
            servedModels: ["claude-opus-5-6"],
            servedKinds: ["chat"],
            via: {
              adapter: "cliproxy",
              connectionProfileId: "cliproxy:default",
              prefix: "a1",
              ref: "auth_claude_1",
              label: "CLIProxyAPI",
            },
          },
          [FALLBACK_OPENAI]: { type: "api_key", provider: "openai", key: "sk-fb" }, // secret-scan-ok: test fixture
        },
        usageStats: {
          [viaProfile]: {
            cooldownUntil: Date.now() + 10 * 60_000,
            errorCount: 1,
          },
        },
        accountPlace: { [viaProfile]: "routable", [FALLBACK_OPENAI]: "routable" },
        order: { anthropic: [viaProfile], openai: [FALLBACK_OPENAI] },
      };
      authProfilesModule.saveAuthProfileStore(routerStore);
      authProfilesModule.saveAuthProfileStore(routerStore, resolveAgentDir(cfg, "main"));
      writeAccountPool({
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: [viaProfile, FALLBACK_OPENAI],
        strategy: { kind: "inherit" },
      });
      writeRoutingTable({ default: { models: ["anthropic/claude-opus-5-6", "openai/gpt-5.5"] } });
      flushRouterCaches();

      clearVirtualAccountAdaptersForTests();
      // Nothing loads the adapter on demand either.
      setVirtualAccountAdapterLoader(undefined);
      setProviderExtensionInstalledResolver(() => true);

      piEmbeddedMock.runEmbeddedPiAgent.mockReset();
      await getReplyFromConfig(
        {
          Body: "hello",
          From: "telegram:12345",
          SenderId: "12345",
          To: "telegram:bot",
          Provider: "telegram",
          Surface: "telegram",
          ChatType: "direct",
          SessionKey: sessionKey,
        },
        {},
        cfg,
      );

      // The resting legacy pick in unknown state must never fall over to openai/gpt-5.5.
      expect(piEmbeddedMock.runEmbeddedPiAgent).not.toHaveBeenCalled();
      expect(loadSessionStore(storePath, "test")[sessionKey]?.authProfileOverride).toBe(viaProfile);
      clearVirtualAccountAdaptersForTests();
    });
  });

  it.each(
    (["telegram", "webchat", "heartbeat"] as const).flatMap((surface) => PICK_KINDS.map((kind) => ({ surface, kind }))),
  )("holds a $kind pick on $surface while the extension list can't be read", async ({ surface, kind }) => {
    await withTempHome(async (home) => {
      const sessionKey = "agent:main:main";
      const entry = pickedRow(kind, `s-unread-${surface}-${kind}`);
      const { cfg, storePath } = seedChannelEnv(home, sessionKey, entry);
      makeSignInExtensionUnreadable();
      answerOnAnyAccount(entry.sessionId);

      const channel = surface === "webchat" ? "webchat" : "telegram";
      const res = await getReplyFromConfig(
        {
          Body: "hello",
          From: `${channel}:12345`,
          SenderId: "12345",
          To: `${channel}:bot`,
          Provider: channel,
          Surface: channel,
          ChatType: "direct",
          SessionKey: sessionKey,
        },
        surface === "heartbeat" ? { isSentry: true } : {},
        cfg,
      );

      expect(accountsAsked()).toEqual([]);
      const text = replyTexts(res).join("\n");
      expect(text).toContain('can\'t read whether the "anthropic" sign-in extension is installed');
      expect(text).toContain("Nothing else was tried");
      expect(text).not.toContain("alice@example.com");

      const kept = loadSessionStore(storePath, "test")[sessionKey];
      expect(kept?.modelOverride).toBe(entry.modelOverride);
      expect(kept?.authProfileOverride).toBe(entry.authProfileOverride);
      expect(kept?.temporaryFallback).toBeUndefined();

      // Once the list can be read again, the same chat answers on its pick.
      setProviderExtensionInstalledStateResolver(undefined);
      flushRouterCaches();
      await getReplyFromConfig(
        {
          Body: "hello again",
          From: `${channel}:12345`,
          SenderId: "12345",
          To: `${channel}:bot`,
          Provider: channel,
          Surface: channel,
          ChatType: "direct",
          SessionKey: sessionKey,
        },
        {},
        cfg,
      );
      expect(accountsAsked()).toEqual([{ provider: "anthropic", account: EMAIL_SUB }]);
    });
  });

  it.each(PICK_KINDS)("holds a thread's parent's %s pick while the extension list can't be read", async (kind) => {
    await withTempHome(async (home) => {
      const parentKey = "agent:main:main";
      const sessionKey = "agent:main:main:thread:7";
      const { cfg } = seedChannelEnv(home, parentKey, pickedRow(kind, "s-unread-parent"));
      makeSignInExtensionUnreadable();
      answerOnAnyAccount("s-unread-thread");
      await getReplyFromConfig(
        {
          Body: "hello",
          From: "telegram:12345",
          SenderId: "12345",
          To: "telegram:bot",
          Provider: "telegram",
          Surface: "telegram",
          ChatType: "direct",
          SessionKey: sessionKey,
          ParentSessionKey: parentKey,
        },
        {},
        cfg,
      );
      // Only a pick with a model passes from a parent to its thread.
      expect(accountsAsked()).toEqual(
        kind === "account-only" ? [{ provider: "openai", account: FALLBACK_OPENAI }] : [],
      );
    });
  });

  it.each([{ another: true }, { another: false }])(
    "leaves an account a move to the default brought, used only when picked, only for another that is on for Chat (another: $another)",
    async ({ another }) => {
      await withTempHome(async (home) => {
        const sessionKey = "agent:main:main";
        const entry: SessionEntry = {
          sessionId: `s-moved-${another}`,
          updatedAt: NOW,
          providerOverride: "anthropic",
          modelOverride: `claude-opus-5-6@${EMAIL_SUB}`,
          modelAccountByArc: true,
        };
        const { cfg } = seedChannelEnv(home, sessionKey, entry);
        const key = "anthropic:api-key";
        const store = authProfilesModule.ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
        const accounts: authProfilesModule.AuthProfileStore = {
          ...store,
          profiles: {
            ...store.profiles,
            ...(another ? { [key]: { type: "api_key", provider: "anthropic", key: "sk-ant" } } : {}), // secret-scan-ok: test fixture
          },
          accountPlace: {
            ...store.accountPlace,
            [EMAIL_SUB]: "not_routable",
            ...(another ? { [key]: "routable" } : {}),
          },
          order: { ...store.order, anthropic: [EMAIL_SUB, ...(another ? [key] : [])] },
        };
        authProfilesModule.saveAuthProfileStore(accounts);
        authProfilesModule.saveAuthProfileStore(accounts, resolveAgentDir(cfg, "main"));
        writeAccountPool({
          id: "default",
          name: "Default Pool",
          isDefault: true,
          accountOrder: [EMAIL_SUB, ...(another ? [key] : []), FALLBACK_OPENAI],
          strategy: { kind: "inherit" },
        });
        flushRouterCaches();
        makeSignInExtensionUnreadable();
        answerOnAnyAccount(entry.sessionId);
        const res = await getReplyFromConfig(
          {
            Body: "hello",
            From: "telegram:12345",
            SenderId: "12345",
            To: "telegram:bot",
            Provider: "telegram",
            Surface: "telegram",
            ChatType: "direct",
            SessionKey: sessionKey,
          },
          {},
          cfg,
        );
        const said = replyTexts(res).join("\n");
        if (another) {
          expect(said).toContain("answered");
          expect(accountsAsked()).toEqual([{ provider: "anthropic", account: key }]);
        } else {
          expect(accountsAsked()).toEqual([]);
          expect(said).toContain("can't read whether");
        }
      });
    },
  );

  it("control: a chat with no pick, or with an account Arc placed, answers on another account while the list can't be read", async () => {
    for (const source of [undefined, "auto"] as const) {
      await withTempHome(async (home) => {
        const sessionKey = "agent:main:main";
        const entry: SessionEntry = {
          sessionId: `s-unread-${source ?? "none"}`,
          updatedAt: NOW,
          ...(source ? { authProfileOverride: EMAIL_SUB, authProfileOverrideSource: source } : {}),
        };
        const { cfg } = seedChannelEnv(home, sessionKey, entry);
        makeSignInExtensionUnreadable();
        answerOnAnyAccount(entry.sessionId);
        const res = await getReplyFromConfig(
          {
            Body: "hello",
            From: "telegram:12345",
            SenderId: "12345",
            To: "telegram:bot",
            Provider: "telegram",
            Surface: "telegram",
            ChatType: "direct",
            SessionKey: sessionKey,
          },
          {},
          cfg,
        );
        expect(replyTexts(res).join("\n")).toContain("answered");
        expect(accountsAsked().map((asked) => asked.provider)).toEqual(["openai"]);
      });
    }
  });

  it.each([
    ...PICK_KINDS.map((kind) => ({ kind, whose: "its own" as const })),
    // Only a pick with a model passes from a parent to its thread.
    ...PICK_KINDS.filter((kind) => kind !== "account-only").map((kind) => ({ kind, whose: "its parent's" as const })),
  ])(
    "holds a queued message to $whose $kind pick when the extension list can't be read by the time it runs",
    async ({ kind, whose }) => {
      await withTempHome(async (home) => {
        const pickedKey = "agent:main:main";
        const sessionKey = whose === "its own" ? pickedKey : `${pickedKey}:thread:7`;
        const seeded = seedChannelEnv(home, pickedKey, pickedRow(kind, `s-unread-queued-${kind}`));
        const cfg = { ...seeded.cfg, messages: { queue: { mode: "followup" } } } as PlayerOneConfig;
        answerOnAnyAccount(`s-unread-queued-${kind}`);
        try {
          // The message arrives while the list can be read and another turn runs, so it is queued.
          piEmbeddedMock.isEmbeddedPiRunActive.mockReturnValue(true);
          await getReplyFromConfig(
            {
              Body: "hello",
              From: "telegram:12345",
              SenderId: "12345",
              To: "telegram:bot",
              Provider: "telegram",
              Surface: "telegram",
              ChatType: "direct",
              SessionKey: sessionKey,
              ...(sessionKey === pickedKey ? {} : { ParentSessionKey: pickedKey }),
            },
            {},
            cfg,
          );
          expect(accountsAsked()).toEqual([]);
          const queued = getExistingFollowupQueue(sessionKey)?.items[0];
          expect(queued?.run.provider).toBe("anthropic");

          makeSignInExtensionUnreadable();
          flushRouterCaches();
          piEmbeddedMock.isEmbeddedPiRunActive.mockReturnValue(false);
          const sessionStore = loadSessionStore(seeded.storePath, "test");
          const onBlockReply = vi.fn(async (_payload: { text?: string }) => {});
          await createFollowupRunner({
            opts: { onBlockReply },
            typing: createMockTypingController(),
            typingMode: "never",
            sessionEntry: sessionStore[sessionKey],
            sessionStore,
            sessionKey,
            storePath: seeded.storePath,
            defaultModel: "openai/gpt-5.5",
          })(queued!);
          expect(accountsAsked()).toEqual([]);
          expect(onBlockReply.mock.calls.map(([payload]) => payload.text).join("\n")).toContain(
            'can\'t read whether the "anthropic" sign-in extension is installed',
          );
        } finally {
          piEmbeddedMock.isEmbeddedPiRunActive.mockReturnValue(false);
          clearFollowupQueue(sessionKey);
        }
      });
    },
  );

  it("refuses with the pick's reason when the extension list can't be read and no other model is left", async () => {
    await withTempHome(async (home) => {
      const sessionKey = "agent:main:main";
      const entry = pickedRow("account-only", "s-unread-no-model");
      const { cfg, storePath } = seedChannelEnv(home, sessionKey, entry);
      writeRoutingTable({ default: { models: ["anthropic/claude-opus-5-6"] } });
      makeSignInExtensionUnreadable();
      flushRouterCaches();
      answerOnAnyAccount(entry.sessionId);
      const res = await getReplyFromConfig(
        {
          Body: "hello",
          From: "telegram:12345",
          SenderId: "12345",
          To: "telegram:bot",
          Provider: "telegram",
          Surface: "telegram",
          ChatType: "direct",
          SessionKey: sessionKey,
        },
        {},
        cfg,
      );
      expect(accountsAsked()).toEqual([]);
      expect(replyTexts(res).join("\n")).toContain("Extensions can't be read");
      expect(loadSessionStore(storePath, "test")[sessionKey]?.authProfileOverride).toBe(EMAIL_SUB);
    });
  });

  it.each([
    { command: "/btw quick question", what: "a side question" },
    { command: "/compact", what: "a compaction" },
  ])(
    "refuses $what in the chat and in its thread while the picked account's extension can't be read",
    async ({ command }) => {
      await withTempHome(async (home) => {
        const parentKey = "agent:main:main";
        const threadKey = "agent:main:main:thread:7";
        const { cfg } = seedChannelEnv(home, parentKey, pickedRow("model-at-account", "s-unread-btw"));
        makeSignInExtensionUnreadable();
        answerOnAnyAccount("s-unread-btw");
        for (const sessionKey of [parentKey, threadKey]) {
          const res = await getReplyFromConfig(
            {
              Body: command,
              CommandAuthorized: true,
              From: "telegram:12345",
              SenderId: "12345",
              To: "telegram:bot",
              Provider: "telegram",
              Surface: "telegram",
              ChatType: "direct",
              SessionKey: sessionKey,
              ...(sessionKey === threadKey ? { ParentSessionKey: parentKey } : {}),
            },
            {},
            cfg,
          );
          expect(replyTexts(res).join("\n")).toContain(
            'can\'t read whether the "anthropic" sign-in extension is installed',
          );
        }
        expect(accountsAsked()).toEqual([]);
        expect(piEmbeddedMock.compactEmbeddedPiSession).not.toHaveBeenCalled();
      });
    },
  );

  it.each([
    ...PICK_KINDS.map((kind) => ({ kind, whose: "its own" as const })),
    ...PICK_KINDS.filter((kind) => kind !== "account-only").map((kind) => ({ kind, whose: "its parent's" as const })),
  ])(
    "ends the turn on $whose $kind pick when the list turns unreadable while the run waits",
    async ({ kind, whose }) => {
      await withTempHome(async (home) => {
        const pickedKey = "agent:main:main";
        const sessionKey = whose === "its own" ? pickedKey : `${pickedKey}:thread:7`;
        const { cfg } = seedChannelEnv(home, pickedKey, pickedRow(kind, `s-waits-${kind}`));
        turnUnreadableWhileTheRunWaits(`s-waits-${kind}`);
        const res = await getReplyFromConfig(
          {
            Body: "hello",
            From: "telegram:12345",
            SenderId: "12345",
            To: "telegram:bot",
            Provider: "telegram",
            Surface: "telegram",
            ChatType: "direct",
            SessionKey: sessionKey,
            ...(sessionKey === pickedKey ? {} : { ParentSessionKey: pickedKey }),
          },
          {},
          cfg,
        );
        // The one run is the pick's own, and no other model follows it.
        expect(accountsAsked().map((asked) => asked.provider)).toEqual(["anthropic"]);
        const text = replyTexts(res).join("\n");
        expect(text).toContain('can\'t read whether the "anthropic" sign-in extension is installed');
        expect(text).not.toContain("answered");
      });
    },
  );

  it("control: a model set for the channel on another provider isn't held to the chat's pick", async () => {
    await withTempHome(async (home) => {
      const sessionKey = "agent:main:main";
      const seeded = seedChannelEnv(home, sessionKey, pickedRow("account-only", "s-channel-model"));
      const cfg = {
        ...seeded.cfg,
        channels: { ...seeded.cfg.channels, modelByChannel: { telegram: { "*": "openai/gpt-5.5" } } },
      } as PlayerOneConfig;
      makeSignInExtensionUnreadable();
      answerOnAnyAccount("s-channel-model");
      await getReplyFromConfig(
        {
          Body: "hello",
          From: "telegram:12345",
          SenderId: "12345",
          To: "telegram:bot",
          Provider: "telegram",
          Surface: "telegram",
          ChatType: "direct",
          SessionKey: sessionKey,
        },
        {},
        cfg,
      );
      expect(piEmbeddedMock.runEmbeddedPiAgent.mock.calls[0]?.[0]?.pickedAccountId).toBeUndefined();
    });
  });
});
