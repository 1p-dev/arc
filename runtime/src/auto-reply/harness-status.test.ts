/**
 * Tests for the coding-harness `/status` and `oc_session_status` card:
 * - shows only known harness fields (version, harness, model, effort, sign-in, matching-account usage, session);
 * - leaves out Arc-only fields (context size, fast, reasoning, compactions);
 * - omits sign-in before the first request, for Antigravity, and for sandboxed `oc_session_status` callers;
 * - matches usage strictly to the recorded harness account rather than taking the first provider entry;
 * - leaves ordinary Arc chats on the existing status card.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HarnessChatModels } from "../agents/harness-chat-model/chat-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import type { UsageSummary } from "../infra/provider-usage.js";

const mocks = vi.hoisted(() => ({
  harnessChatModels: vi.fn(),
  loadProviderUsageSummary: vi.fn(),
  ensureAuthProfileStore: vi.fn(),
  resolveAuthProfileDisplayLabel: vi.fn(),
}));

vi.mock("../agents/harness-chat-model/chat-models.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/harness-chat-model/chat-models.js")>()),
  harnessChatModels: (...args: unknown[]) => mocks.harnessChatModels(...args),
}));

vi.mock("../infra/provider-usage.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../infra/provider-usage.js")>();
  return {
    ...actual,
    loadProviderUsageSummary: (...args: unknown[]) => mocks.loadProviderUsageSummary(...args),
    // A tree without the plan add-on registers no usage reader for anthropic. These cases are about the card
    // and who sees it, with the reading itself mocked above, so the provider stays readable on every tree.
    resolveUsageProviderId: (provider?: string | null) =>
      provider === "anthropic" ? "anthropic" : actual.resolveUsageProviderId(provider),
  };
});

vi.mock("../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/auth-profiles.js")>()),
  ensureAuthProfileStore: (...args: unknown[]) => mocks.ensureAuthProfileStore(...args),
  resolveAuthProfileDisplayLabel: (...args: unknown[]) => mocks.resolveAuthProfileDisplayLabel(...args),
}));

import { createSessionStatusTool } from "../agents/tools/session-status-tool.js";
import { holdRunTurnOrigin } from "../agents/turn-origin.js";
import { buildHarnessStatusCard } from "./harness-status.js";
import { buildStatusReply } from "./reply/commands-status.js";

const HARNESS_SESSION = "agent:claude:acp:11111111-1111-4111-8111-111111111111";
const ARC_SESSION = "agent:main:main";

const BASE_CFG = {
  agents: {
    defaults: {
      model: { primary: "anthropic/claude-sonnet-4-6" },
    },
    list: [{ id: "main", default: true }, { id: "claude" }],
  },
} as unknown as PlayerOneConfig;

const AUTH_STORE = {
  version: 1,
  profiles: {
    "anthropic:personal": { type: "oauth", provider: "anthropic" },
    "anthropic:work": { type: "oauth", provider: "anthropic" },
    "anthropic:via:cliproxyapi:sub-1": {
      type: "api_key",
      provider: "anthropic",
      key: "router-key", // secret-scan-ok: test fixture
      accountKind: "subscription",
      servedModels: ["claude-opus-4-6"],
      servedKinds: ["chat"],
      via: {
        adapter: "cliproxyapi",
        connectionProfileId: "cliproxyapi:default",
        prefix: "cpa",
        ref: "sub-1",
        label: "Router",
      },
    },
  },
};

function makeUsageSummary(entries: Array<{ profileId: string; usedPercent: number }>): UsageSummary {
  return {
    updatedAt: 1_700_000_000_000,
    providers: entries.map((entry) => ({
      provider: "anthropic",
      displayName: "Anthropic",
      profileId: entry.profileId,
      windows: [{ label: "5h", usedPercent: entry.usedPercent }],
    })),
  };
}

describe("harness chat /status and oc_session_status card", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-harness-status-"));
    mocks.harnessChatModels.mockReset();
    mocks.loadProviderUsageSummary.mockReset();
    mocks.ensureAuthProfileStore.mockReset();
    mocks.resolveAuthProfileDisplayLabel.mockReset();
    mocks.ensureAuthProfileStore.mockReturnValue(AUTH_STORE);
    mocks.resolveAuthProfileDisplayLabel.mockImplementation(({ profileId }: { profileId: string }) =>
      profileId === "anthropic:work"
        ? "work@example.com"
        : profileId === "anthropic:via:cliproxyapi:sub-1"
          ? "routed-sub@example.com"
          : "personal@example.com",
    );
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("renders the short harness card in buildStatusReply with matching-account usage and omits Arc-only lines", async () => {
    const chat: HarnessChatModels = {
      agentId: "claude",
      harness: "claude",
      models: ["anthropic/claude-opus-4-6"],
      source: "arc",
      running: "anthropic/claude-opus-4-6",
      efforts: { "anthropic/claude-opus-4-6": ["low", "medium", "high"] },
      effort: "high",
    };
    mocks.harnessChatModels.mockResolvedValue(chat);
    // Usage returns a DIFFERENT account first, then the recorded account second: card must pick the exact match.
    mocks.loadProviderUsageSummary.mockResolvedValue(
      makeUsageSummary([
        { profileId: "anthropic:personal", usedPercent: 90 },
        { profileId: "anthropic:work", usedPercent: 20 },
      ]),
    );

    const entry: SessionEntry = {
      sessionId: "sid-claude-1",
      updatedAt: Date.now() - 60_000,
      compactionCount: 4,
      fastMode: true,
      reasoningLevel: "on",
      harnessAccounts: {
        anthropic: { profileId: "anthropic:work", at: Date.now() - 10_000 },
      },
    };

    const reply = await buildStatusReply({
      cfg: BASE_CFG,
      command: { isAuthorizedSender: true, senderIsOwner: true, channel: "webchat" } as never,
      sessionEntry: entry,
      sessionKey: HARNESS_SESSION,
      provider: "openai",
      model: "gpt-5.4",
      contextTokens: 200_000,
      resolvedVerboseLevel: "off",
      resolvedReasoningLevel: "on",
      resolvedFastMode: true,
      resolveDefaultThinkingLevel: async () => "medium",
      isGroup: false,
      defaultGroupActivation: () => "mention",
    });

    const text = reply?.text ?? "";
    expect(text).toContain("🤖 Harness: Claude Code");
    expect(text).toContain("🧠 Model: anthropic/claude-opus-4-6");
    expect(text).toContain("⚙️ Effort: high");
    expect(text).toContain("🔑 Sign-in: oauth (work@example.com)");
    expect(text).toContain("📊 Usage: 5h 80% left");
    expect(text).toContain(`🧵 Session: ${HARNESS_SESSION}`);
    // Never falls back to Arc's model, wrong account, or Arc-only fields.
    expect(text).not.toContain("gpt-5.4");
    expect(text).not.toContain("personal@example.com");
    expect(text).not.toContain("10% left");
    expect(text).not.toContain("Context:");
    expect(text).not.toContain("Compactions");
    expect(text).not.toContain("Fast:");
    expect(text).not.toContain("Reasoning:");
  });

  it("omits sign-in before the first request, for Antigravity, when usage is for another account, and omits model when unreadable", async () => {
    // 1. Before first request (no harnessAccounts): shows agentDefault model, omits sign-in and usage.
    const beforeFirst = await buildHarnessStatusCard(
      {
        cfg: BASE_CFG,
        sessionKey: HARNESS_SESSION,
        sessionEntry: { sessionId: "sid-new", updatedAt: 1_700_000_000_000 },
        now: 1_700_000_060_000,
      },
      {
        chatModels: async () => ({
          agentId: "claude",
          harness: "claude",
          models: ["anthropic/claude-sonnet-4-6"],
          source: "agent",
          agentDefault: "anthropic/claude-sonnet-4-6",
          efforts: { "anthropic/claude-sonnet-4-6": ["low", "medium", "high"] },
          agentDefaultEffort: "medium",
        }),
      },
    );
    expect(beforeFirst).toContain("🤖 Harness: Claude Code");
    expect(beforeFirst).toContain("🧠 Model: anthropic/claude-sonnet-4-6");
    expect(beforeFirst).toContain("⚙️ Effort: medium");
    expect(beforeFirst).not.toContain("Sign-in:");
    expect(beforeFirst).not.toContain("Usage:");

    // 2. Antigravity: no recorded harnessAccounts -> no sign-in or usage line.
    const antigravity = await buildHarnessStatusCard(
      {
        cfg: BASE_CFG,
        sessionKey: "agent:agy:acp:22222222-2222-4222-8222-222222222222",
        sessionEntry: { sessionId: "sid-agy", updatedAt: 1_700_000_000_000 },
        now: 1_700_000_060_000,
      },
      {
        chatModels: async () => ({
          agentId: "agy",
          harness: "antigravity",
          models: ["antigravity/gemini-3-pro"],
          source: "harness",
          running: "antigravity/gemini-3-pro",
        }),
      },
    );
    expect(antigravity).toContain("🧠 Model: antigravity/gemini-3-pro");
    expect(antigravity).not.toContain("Sign-in:");
    expect(antigravity).not.toContain("Usage:");

    // 3. Usage reading only exists for a DIFFERENT account -> sign-in shown, usage omitted (never first entry!).
    const wrongUsage = await buildHarnessStatusCard(
      {
        cfg: BASE_CFG,
        sessionKey: HARNESS_SESSION,
        sessionEntry: {
          sessionId: "sid-work",
          updatedAt: 1_700_000_000_000,
          harnessAccounts: { anthropic: { profileId: "anthropic:work", at: 1_700_000_000_000 } },
        },
        now: 1_700_000_060_000,
      },
      {
        chatModels: async () => ({
          agentId: "claude",
          harness: "claude",
          models: ["anthropic/claude-opus-4-6"],
          source: "arc",
          running: "anthropic/claude-opus-4-6",
        }),
        loadUsage: async () => makeUsageSummary([{ profileId: "anthropic:personal", usedPercent: 50 }]),
      },
    );
    expect(wrongUsage).toContain("🔑 Sign-in: oauth (work@example.com)");
    expect(wrongUsage).not.toContain("Usage:");

    // 4. Unreadable model -> Model line omitted cleanly.
    const unreadable = await buildHarnessStatusCard(
      {
        cfg: BASE_CFG,
        sessionKey: HARNESS_SESSION,
        sessionEntry: { sessionId: "sid-unreadable", updatedAt: 1_700_000_000_000 },
        now: 1_700_000_060_000,
      },
      {
        chatModels: async () => ({
          agentId: "claude",
          harness: "claude",
          models: [],
          source: "unreadable",
        }),
      },
    );
    expect(unreadable).toContain("🤖 Harness: Claude Code");
    expect(unreadable).not.toContain("Model:");
  });

  it("uses the same harness card in oc_session_status and hides sign-in and account usage for sandboxed agents", async () => {
    const storePath = path.join(tmpDir, "sessions.json");
    const entry: SessionEntry = {
      sessionId: "sid-tool-1",
      updatedAt: Date.now() - 30_000,
      compactionCount: 2,
      harnessAccounts: {
        anthropic: { profileId: "anthropic:work", at: Date.now() - 5_000 },
      },
    };
    fs.writeFileSync(storePath, JSON.stringify({ [HARNESS_SESSION]: entry }));

    const toolCfg = {
      ...BASE_CFG,
      session: { store: storePath },
    } as unknown as PlayerOneConfig;

    mocks.harnessChatModels.mockResolvedValue({
      agentId: "claude",
      harness: "claude",
      models: ["anthropic/claude-opus-4-6"],
      source: "arc",
      running: "anthropic/claude-opus-4-6",
      efforts: { "anthropic/claude-opus-4-6": ["low", "medium", "high"] },
      effort: "high",
    });
    mocks.loadProviderUsageSummary.mockResolvedValue(
      makeUsageSummary([{ profileId: "anthropic:work", usedPercent: 30 }]),
    );

    const trustedTool = createSessionStatusTool({
      agentSessionKey: HARNESS_SESSION,
      config: toolCfg,
      sandboxed: false,
    });
    const trustedRes = await trustedTool.execute("call-trusted", {});
    const trustedText = (trustedRes.content[0] as { text: string }).text;
    expect(trustedText).toContain("🤖 Harness: Claude Code");
    expect(trustedText).toContain("🧠 Model: anthropic/claude-opus-4-6");
    expect(trustedText).toContain("🔑 Sign-in: oauth (work@example.com)");
    expect(trustedText).toContain("📊 Usage: 5h 70% left");
    expect(trustedText).not.toContain("Context:");

    const sandboxedTool = createSessionStatusTool({
      agentSessionKey: HARNESS_SESSION,
      config: toolCfg,
      sandboxed: true,
    });
    const sandboxedRes = await sandboxedTool.execute("call-sandboxed", {});
    const sandboxedText = (sandboxedRes.content[0] as { text: string }).text;
    expect(sandboxedText).toContain("🤖 Harness: Claude Code");
    expect(sandboxedText).toContain("🧠 Model: anthropic/claude-opus-4-6");
    expect(sandboxedText).not.toContain("work@example.com");
    expect(sandboxedText).not.toContain("Sign-in:");
    expect(sandboxedText).not.toContain("Usage:");
    expect(sandboxedText).not.toContain("Context:");

    // Outside turn: hides sign-in and usage even when not sandboxed.
    const releaseOutside = holdRunTurnOrigin(
      "run-outside-status-1",
      { origin: "remote", passedOn: true },
      HARNESS_SESSION,
    );
    try {
      const outsideTool = createSessionStatusTool({
        agentSessionKey: HARNESS_SESSION,
        runId: "run-outside-status-1",
        config: toolCfg,
        sandboxed: false,
      });
      const outsideRes = await outsideTool.execute("call-outside", {});
      const outsideText = (outsideRes.content[0] as { text: string }).text;
      expect(outsideText).toContain("🤖 Harness: Claude Code");
      expect(outsideText).toContain("🧠 Model: anthropic/claude-opus-4-6");
      expect(outsideText).not.toContain("work@example.com");
      expect(outsideText).not.toContain("Sign-in:");
      expect(outsideText).not.toContain("Usage:");
    } finally {
      releaseOutside();
    }
  });

  it("hides account and usage for /status in groups, channels, and from non-owner senders, and shows both for the owner in webchat", async () => {
    mocks.harnessChatModels.mockResolvedValue({
      agentId: "claude",
      harness: "claude",
      models: ["anthropic/claude-opus-4-6"],
      source: "arc",
      running: "anthropic/claude-opus-4-6",
      efforts: { "anthropic/claude-opus-4-6": ["low", "medium", "high"] },
      effort: "high",
    });
    mocks.loadProviderUsageSummary.mockResolvedValue(
      makeUsageSummary([{ profileId: "anthropic:work", usedPercent: 25 }]),
    );
    const entry: SessionEntry = {
      sessionId: "sid-auth-1",
      updatedAt: Date.now() - 10_000,
      harnessAccounts: { anthropic: { profileId: "anthropic:work", at: Date.now() - 5_000 } },
    };
    const baseReplyParams = {
      cfg: BASE_CFG,
      sessionEntry: entry,
      sessionKey: HARNESS_SESSION,
      provider: "openai",
      model: "gpt-5.4",
      contextTokens: 200_000,
      resolvedVerboseLevel: "off" as const,
      resolvedReasoningLevel: "off" as const,
      resolveDefaultThinkingLevel: async () => undefined,
      defaultGroupActivation: () => "mention" as const,
    };

    const groupReply = await buildStatusReply({
      ...baseReplyParams,
      command: { isAuthorizedSender: true, senderIsOwner: true, channel: "telegram" } as never,
      isGroup: true,
    });
    expect(groupReply?.text).toContain("🤖 Harness: Claude Code");
    expect(groupReply?.text).not.toContain("Sign-in:");
    expect(groupReply?.text).not.toContain("Usage:");
    expect(groupReply?.text).not.toContain("work@example.com");

    const nonOwnerReply = await buildStatusReply({
      ...baseReplyParams,
      command: { isAuthorizedSender: true, senderIsOwner: false, channel: "telegram" } as never,
      isGroup: false,
    });
    expect(nonOwnerReply?.text).toContain("🤖 Harness: Claude Code");
    expect(nonOwnerReply?.text).not.toContain("Sign-in:");
    expect(nonOwnerReply?.text).not.toContain("Usage:");
    expect(nonOwnerReply?.text).not.toContain("work@example.com");

    const ownerWebchat = await buildStatusReply({
      ...baseReplyParams,
      command: { isAuthorizedSender: true, senderIsOwner: true, channel: "webchat" } as never,
      isGroup: false,
    });
    expect(ownerWebchat?.text).toContain("🔑 Sign-in: oauth (work@example.com)");
    expect(ownerWebchat?.text).toContain("📊 Usage: 5h 75% left");
  });

  it("shows only supported effort levels, falls back to the model default effort, and prints true account kind for router-backed subscriptions", async () => {
    const unsupportedEffort = await buildHarnessStatusCard(
      {
        cfg: BASE_CFG,
        sessionKey: HARNESS_SESSION,
        sessionEntry: {
          sessionId: "sid-eff-1",
          updatedAt: 1_700_000_000_000,
          harnessAccounts: {
            anthropic: { profileId: "anthropic:via:cliproxyapi:sub-1", at: 1_700_000_000_000 },
          },
        },
        now: 1_700_000_060_000,
      },
      {
        chatModels: async () => ({
          agentId: "claude",
          harness: "claude",
          models: ["anthropic/claude-opus-4-6"],
          source: "arc",
          running: "anthropic/claude-opus-4-6",
          efforts: { "anthropic/claude-opus-4-6": ["low", "medium", "high"] },
          effort: "max",
          agentDefaultEffort: "xhigh",
          defaultEfforts: { "anthropic/claude-opus-4-6": "medium" },
        }),
      },
    );
    expect(unsupportedEffort).toContain("⚙️ Effort: medium");
    expect(unsupportedEffort).not.toContain("max");
    expect(unsupportedEffort).not.toContain("xhigh");
    expect(unsupportedEffort).toContain("🔑 Sign-in: subscription (routed-sub@example.com)");
    expect(unsupportedEffort).not.toContain("api-key");

    const noSupportedEffort = await buildHarnessStatusCard(
      {
        cfg: BASE_CFG,
        sessionKey: HARNESS_SESSION,
        sessionEntry: { sessionId: "sid-eff-2", updatedAt: 1_700_000_000_000 },
        now: 1_700_000_060_000,
      },
      {
        chatModels: async () => ({
          agentId: "claude",
          harness: "claude",
          models: ["anthropic/claude-haiku-4-5"],
          source: "arc",
          running: "anthropic/claude-haiku-4-5",
          efforts: { "anthropic/claude-haiku-4-5": [] },
          effort: "high",
        }),
      },
    );
    expect(noSupportedEffort).not.toContain("Effort:");
  });

  it("shows only the bare model name on the Model line when the chat model carries an account suffix", async () => {
    const pinned = "anthropic/claude-opus-4-6@anthropic:kept";
    const card = await buildHarnessStatusCard(
      {
        cfg: BASE_CFG,
        sessionKey: HARNESS_SESSION,
        sessionEntry: { sessionId: "sid-bare-1", updatedAt: 1_700_000_000_000 },
        hideAccount: true,
        now: 1_700_000_060_000,
      },
      {
        chatModels: async () => ({
          agentId: "claude",
          harness: "claude",
          models: [pinned],
          source: "agent",
          running: pinned,
          efforts: { [pinned]: ["low", "high"] },
          effort: "high",
        }),
      },
    );
    expect(card).toContain("🧠 Model: anthropic/claude-opus-4-6");
    expect(card).toContain("⚙️ Effort: high");
    expect(card).not.toContain("@anthropic:kept");
  });

  it("leaves ordinary non-harness Arc chats on the existing status card", async () => {
    mocks.harnessChatModels.mockResolvedValue(undefined);
    const reply = await buildStatusReply({
      cfg: BASE_CFG,
      command: { isAuthorizedSender: true, channel: "webchat" } as never,
      sessionEntry: { sessionId: "sid-arc-1", updatedAt: Date.now() },
      sessionKey: ARC_SESSION,
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      contextTokens: 200_000,
      resolvedVerboseLevel: "off",
      resolvedReasoningLevel: "off",
      resolveDefaultThinkingLevel: async () => "off",
      isGroup: false,
      defaultGroupActivation: () => "mention",
    });

    const text = reply?.text ?? "";
    expect(text).toContain("Context:");
    expect(text).toContain("Compactions:");
    expect(text).not.toContain("🤖 Harness:");
  });
});
