/**
 * Who sees the account in the ordinary `/status` card and in the agents' `oc_session_status` card: the owner, in a
 * chat of their own. Everywhere else the account's name and usage give way to one fixed line, and the rest stays.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";

const mocks = vi.hoisted(() => ({
  loadProviderUsageSummary: vi.fn(),
  ensureAuthProfileStore: vi.fn(),
  helperRun: vi.fn((_childSessionKey: string): unknown => null),
}));

vi.mock("../agents/harness-chat-model/chat-models.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/harness-chat-model/chat-models.js")>()),
  harnessChatModels: async () => undefined,
}));

vi.mock("../infra/provider-usage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/provider-usage.js")>()),
  resolveUsageProviderId: (provider?: string) => provider,
  loadProviderUsageSummary: (...args: unknown[]) => mocks.loadProviderUsageSummary(...args),
}));

vi.mock("../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/auth-profiles.js")>()),
  ensureAuthProfileStore: (...args: unknown[]) => mocks.ensureAuthProfileStore(...args),
  resolveAuthProfileOrder: ({ provider }: { provider: string }) =>
    provider === "anthropic" ? ["anthropic:work"] : provider === "openai" ? ["openai:backup"] : [],
}));

vi.mock("../agents/subagent-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/subagent-registry.js")>()),
  getSubagentRunByChildSessionKey: (childSessionKey: string) => mocks.helperRun(childSessionKey),
}));

import { runAnswerFactsOf } from "../agents/answer-target-of-run.js";
import { createSessionStatusTool } from "../agents/tools/session-status-tool.js";
import { holdRunTurnOrigin } from "../agents/turn-origin.js";
import { clearAgentRunContext, registerAgentRunContext, resetAgentRunContextForTest } from "../infra/agent-events.js";
import { createTelegramTestPlugin } from "../infra/outbound/targets.test-helpers.js";
import { getActivePluginRegistry, setActivePluginRegistry } from "../plugins/runtime.js";
import { createTestRegistry } from "../test-utils/channel-plugins.js";
import { ACCOUNT_HIDDEN_LINE, accountNoteFor, shouldHideAccount } from "./account-visibility.js";
import { stripTrailingProfileFromModelRef } from "./model-runtime.js";
import { formatModelsAvailableHeader } from "./reply/commands-models.js";
import { buildStatusReply } from "./reply/commands-status.js";

const HIDDEN_LINE = "🔑 Account: shown in the web chat";
const DIRECT_CHAT = "agent:main:main";
const GROUP_CHAT = "agent:main:telegram:group:-1001";
const BOUND_GROUP_CHAT = "agent:main:acp:33333333-3333-4333-8333-333333333333";
const JOB_CHAT = "agent:main:cron:job-1";
const HELPER_CHAT = "agent:main:subagent:22222222-2222-4222-8222-222222222222";

const CFG = {
  agents: { defaults: {}, list: [{ id: "main", default: true }] },
  models: {
    providers: {
      anthropic: {
        models: [{ id: "claude-sonnet-4-6", cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }],
      },
    },
  },
} as unknown as PlayerOneConfig;

function useAccounts(anthropicType: "oauth" | "api_key") {
  mocks.ensureAuthProfileStore.mockReturnValue({
    version: 1,
    profiles: {
      "anthropic:work": { type: anthropicType, provider: "anthropic", email: "work@example.com" },
      "openai:backup": { type: "token", provider: "openai", email: "backup@example.com" },
    },
  });
}

function chatEntry(overrides: Partial<SessionEntry> = {}): SessionEntry {
  return {
    sessionId: "sid-1",
    updatedAt: Date.now() - 60_000,
    providerOverride: "anthropic",
    modelOverride: "claude-sonnet-4-6",
    inputTokens: 1_200,
    outputTokens: 800,
    totalTokens: 16_000,
    contextTokens: 200_000,
    ...overrides,
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.UTC(2026, 0, 2, 3, 4));
  useAccounts("oauth");
  mocks.loadProviderUsageSummary.mockReset();
  mocks.loadProviderUsageSummary.mockResolvedValue({
    updatedAt: Date.now(),
    providers: [
      {
        provider: "anthropic",
        displayName: "Anthropic",
        profileId: "anthropic:work",
        windows: [{ label: "5h", usedPercent: 20 }],
      },
    ],
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("/status: who sees the account", () => {
  async function status(params: {
    owner: boolean;
    cfg?: PlayerOneConfig;
    channel?: string;
    isGroup?: boolean;
    sessionKey?: string;
    entry?: SessionEntry;
    model?: string;
  }): Promise<string> {
    const reply = await buildStatusReply({
      cfg: params.cfg ?? CFG,
      command: {
        isAuthorizedSender: true,
        senderIsOwner: params.owner,
        channel: params.channel ?? "telegram",
      } as never,
      sessionEntry: params.entry ?? chatEntry(),
      sessionKey: params.sessionKey ?? DIRECT_CHAT,
      provider: "anthropic",
      model: params.model ?? "claude-sonnet-4-6",
      contextTokens: 200_000,
      resolvedVerboseLevel: "off",
      resolvedReasoningLevel: "off",
      resolvedFastMode: false,
      resolveDefaultThinkingLevel: async () => "off",
      isGroup: params.isGroup ?? false,
      defaultGroupActivation: () => "mention",
    });
    return reply?.text ?? "";
  }

  it("shows the owner the account and its usage in a direct chat on a channel and in web chat", async () => {
    for (const channel of ["telegram", "webchat"]) {
      const text = await status({ owner: true, channel });
      expect(text, channel).toContain("🔑 oauth (anthropic:work (work@example.com))");
      expect(text, channel).toContain("📊 Usage: 5h 80% left");
      expect(text, channel).not.toContain(HIDDEN_LINE);
    }
  });

  it("changes only the account's name and usage for someone who is not the owner", async () => {
    const shown = await status({ owner: true });
    const hidden = await status({ owner: false });
    expect(hidden).toContain(HIDDEN_LINE);
    expect(hidden).toBe(
      shown.replace(" (anthropic:work (work@example.com))", "").replace(/^📊 Usage: .*$/m, HIDDEN_LINE),
    );
  });

  it("hides the account in a group or channel from the owner too, and does not look its usage up", async () => {
    const places: Array<Parameters<typeof status>[0]> = [
      { owner: true, isGroup: true },
      { owner: true, sessionKey: GROUP_CHAT },
      { owner: true, sessionKey: "agent:main:slack:channel:c1" },
      { owner: true, entry: chatEntry({ chatType: "group" }) },
      { owner: true, entry: chatEntry({ chatType: "channel" }) },
    ];
    for (const place of places) {
      const text = await status(place);
      expect(text).toContain("🧠 Model: anthropic/claude-sonnet-4-6 · 🔑 oauth\n");
      expect(text).toContain("🧮 Tokens: 1.2k in / 800 out");
      expect(text.split(HIDDEN_LINE)).toHaveLength(2);
      expect(text).not.toContain("work");
      expect(text).not.toContain("Usage:");
    }
    expect(mocks.loadProviderUsageSummary).not.toHaveBeenCalled();
  });

  it("keeps the cost line of an API key when the account is hidden", async () => {
    useAccounts("api_key");
    const shown = await status({ owner: true });
    const hidden = await status({ owner: true, isGroup: true });
    const costOf = (text: string) => /💵 Cost: \S+/.exec(text)?.[0];
    expect(costOf(shown)).toBe("💵 Cost: $0.0020");
    expect(costOf(hidden)).toBe(costOf(shown));
    expect(hidden).toContain("🔑 api-key\n");
    expect(hidden).not.toContain("work");
  });

  it("hides the fallback model's account and keeps its sign-in type and reason", async () => {
    const entry = chatEntry({
      modelProvider: "openai",
      model: "gpt-5.4",
      fallbackNoticeSelectedModel: "anthropic/claude-sonnet-4-6",
      fallbackNoticeActiveModel: "openai/gpt-5.4",
      fallbackNoticeReason: "rate limit",
    });
    expect(await status({ owner: true, entry })).toContain("backup@example.com");
    const hidden = await status({ owner: true, isGroup: true, entry });
    expect(hidden).toContain("↪️ Fallback: openai/gpt-5.4 · 🔑 token (rate limit)");
    expect(hidden).not.toContain("backup");
    expect(hidden).not.toContain("work");
  });

  it("adds no line when the chat's model has no account", async () => {
    mocks.ensureAuthProfileStore.mockReturnValue({ version: 1, profiles: {} });
    expect(await status({ owner: false })).not.toContain(HIDDEN_LINE);
  });

  it("hides the account and its usage in a sandboxed chat even for the owner", async () => {
    const sandboxCfg = {
      ...CFG,
      agents: {
        defaults: { sandbox: { mode: "all" } },
        list: [{ id: "main", default: true }],
      },
    } as unknown as PlayerOneConfig;
    const text = await status({ owner: true, cfg: sandboxCfg, channel: "webchat" });
    expect(text).toContain("🧠 Model: anthropic/claude-sonnet-4-6 · 🔑 oauth\n");
    expect(text).toContain(HIDDEN_LINE);
    expect(text).not.toContain("work@example.com");
    expect(text).not.toContain("anthropic:work");
    expect(text).not.toContain("Usage:");
    expect(mocks.loadProviderUsageSummary).not.toHaveBeenCalled();

    expect(shouldHideAccount({ forOwner: true, sandboxed: true, sessionKey: DIRECT_CHAT })).toBe(true);
    expect(accountNoteFor({ forOwner: true, sandboxed: true, sessionKey: DIRECT_CHAT })).toBe(ACCOUNT_HIDDEN_LINE);

    const modelsHeader = formatModelsAvailableHeader({
      provider: "anthropic",
      total: 3,
      cfg: sandboxCfg,
      sessionEntry: chatEntry(),
      accountChat: { forOwner: true, sessionKey: DIRECT_CHAT },
    });
    expect(modelsHeader).toContain(ACCOUNT_HIDDEN_LINE);
    expect(modelsHeader).not.toContain("work@example.com");
    expect(modelsHeader).not.toContain("anthropic:work");
  });

  it("omits trailing account selectors on model overrides, runtime models, and fallback notices", async () => {
    const sandboxCfg = {
      ...CFG,
      agents: {
        defaults: { sandbox: { mode: "all" } },
        list: [{ id: "main", default: true }],
      },
    } as unknown as PlayerOneConfig;
    const pinnedEntry = chatEntry({
      modelOverride: "claude-sonnet-4-6@anthropic:work",
      modelProvider: "openai",
      model: "gpt-5.4@openai:backup",
      fallbackNoticeSelectedModel: "anthropic/claude-sonnet-4-6@anthropic:work",
      fallbackNoticeActiveModel: "openai/gpt-5.4@openai:backup",
      fallbackNoticeReason: "rate limit",
    });

    for (const text of [
      await status({ owner: false, entry: pinnedEntry, model: "claude-sonnet-4-6@anthropic:work" }),
      await status({ owner: true, isGroup: true, entry: pinnedEntry, model: "claude-sonnet-4-6@anthropic:work" }),
      await status({ owner: true, cfg: sandboxCfg, channel: "webchat", entry: pinnedEntry }),
    ]) {
      expect(text).toContain("🧠 Model: anthropic/claude-sonnet-4-6 · 🔑 oauth\n");
      expect(text).toContain("↪️ Fallback: openai/gpt-5.4 · 🔑 token (rate limit)");
      expect(text).not.toContain("@anthropic:work");
      expect(text).not.toContain("@openai:backup");
      expect(text).not.toContain("work@example.com");
      expect(text).not.toContain("backup@example.com");
    }

    // Owner in a direct non-sandboxed chat keeps their account label and usage.
    const ownerDirect = await status({ owner: true, channel: "webchat", entry: pinnedEntry });
    expect(ownerDirect).toContain(
      "🧠 Model: anthropic/claude-sonnet-4-6 · 🔑 oauth (anthropic:work (work@example.com))",
    );
    expect(ownerDirect).toContain("📊 Usage: 5h 80% left");

    // Version suffixes and scoped model ids stay intact while profile suffixes (including emails and slashes) are stripped.
    expect(stripTrailingProfileFromModelRef("custom/vertex-ai_claude-haiku-4-5@20251001")).toBe(
      "custom/vertex-ai_claude-haiku-4-5@20251001",
    );
    expect(stripTrailingProfileFromModelRef("custom/vertex-ai_claude-haiku-4-5@20251001@work")).toBe(
      "custom/vertex-ai_claude-haiku-4-5@20251001",
    );
    expect(stripTrailingProfileFromModelRef("openai/@cf/openai/gpt-oss-20b")).toBe("openai/@cf/openai/gpt-oss-20b");
    expect(stripTrailingProfileFromModelRef("@cf/openai/gpt-oss-20b@openai:acct/team")).toBe("@cf/openai/gpt-oss-20b");
    expect(stripTrailingProfileFromModelRef("anthropic/claude-sonnet-4-6@anthropic:work@example.com")).toBe(
      "anthropic/claude-sonnet-4-6",
    );
    expect(stripTrailingProfileFromModelRef("anthropic/claude-sonnet-4-6@anthropic:team/alice@example.com")).toBe(
      "anthropic/claude-sonnet-4-6",
    );
    expect(stripTrailingProfileFromModelRef("openai/@cf/openai/gpt-oss-20b@openai:team/alice@example.com")).toBe(
      "openai/@cf/openai/gpt-oss-20b",
    );
    expect(
      stripTrailingProfileFromModelRef("custom/vertex-ai_claude-haiku-4-5@20251001@anthropic:team/alice@example.com"),
    ).toBe("custom/vertex-ai_claude-haiku-4-5@20251001");
    expect(stripTrailingProfileFromModelRef("anthropic/claude-sonnet-4-6@anthropic:work[high]")).toBe(
      "anthropic/claude-sonnet-4-6[high]",
    );
    expect(stripTrailingProfileFromModelRef("anthropic/claude-sonnet-4-6@anthropic:team/alice@example.com[high]")).toBe(
      "anthropic/claude-sonnet-4-6[high]",
    );
    expect(stripTrailingProfileFromModelRef("anthropic/claude-sonnet-4-6@anthropic:acme[prod]")).toBe(
      "anthropic/claude-sonnet-4-6",
    );
    expect(stripTrailingProfileFromModelRef("anthropic/claude-sonnet-4-6@anthropic:acme[]")).toBe(
      "anthropic/claude-sonnet-4-6",
    );
    expect(stripTrailingProfileFromModelRef("anthropic/claude-opus-4[1m]@anthropic:acme[prod]")).toBe(
      "anthropic/claude-opus-4[1m]",
    );
    expect(stripTrailingProfileFromModelRef("anthropic/claude-opus-4[1m]@anthropic:work[low,harness=claude]")).toBe(
      "anthropic/claude-opus-4[1m][low,harness=claude]",
    );

    const slashAtEntry = chatEntry({
      modelOverride: "claude-sonnet-4-6@anthropic:team/alice@example.com",
      modelProvider: "openai",
      model: "gpt-5.4@openai:team/bob@example.com",
      fallbackNoticeSelectedModel: "anthropic/claude-sonnet-4-6@anthropic:team/alice@example.com",
      fallbackNoticeActiveModel: "openai/gpt-5.4@openai:team/bob@example.com",
      fallbackNoticeReason: "rate limit",
    });
    const slashAtHidden = await status({
      owner: false,
      entry: slashAtEntry,
      model: "claude-sonnet-4-6@anthropic:team/alice@example.com",
    });
    expect(slashAtHidden).toContain("🧠 Model: anthropic/claude-sonnet-4-6 · 🔑 oauth\n");
    expect(slashAtHidden).toContain("↪️ Fallback: openai/gpt-5.4 · 🔑 token (rate limit)");
    expect(slashAtHidden).not.toContain("team/alice");
    expect(slashAtHidden).not.toContain("team/bob");
    expect(slashAtHidden).not.toContain("@anthropic:");
    expect(slashAtHidden).not.toContain("@openai:");
  });
});

describe("oc_session_status: who sees the account", () => {
  let tmpDir: string;
  let config: PlayerOneConfig;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-account-visibility-"));
    const store = path.join(tmpDir, "sessions.json");
    fs.writeFileSync(
      store,
      JSON.stringify({
        [DIRECT_CHAT]: chatEntry({ sessionId: "sid-direct" }),
        [GROUP_CHAT]: chatEntry({ sessionId: "sid-group", chatType: "group" }),
        [HELPER_CHAT]: chatEntry({ sessionId: "sid-helper" }),
        [JOB_CHAT]: chatEntry({ sessionId: "sid-job" }),
        [BOUND_GROUP_CHAT]: chatEntry({ sessionId: "sid-bound", chatType: "group" }),
      }),
    );
    config = { ...CFG, session: { store } } as unknown as PlayerOneConfig;
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function card(
    from: Omit<NonNullable<Parameters<typeof createSessionStatusTool>[0]>, "config">,
    about?: string,
  ): Promise<string> {
    const result = await createSessionStatusTool({ ...from, config }).execute(
      "call-1",
      about ? { sessionKey: about } : {},
    );
    return (result.content[0] as { text: string }).text;
  }

  function expectHidden(text: string) {
    expect(text).toContain("🧠 Model: anthropic/claude-sonnet-4-6 · 🔑 oauth\n");
    expect(text).toContain(HIDDEN_LINE);
    expect(text).not.toContain("work");
    expect(text).not.toContain("Usage:");
    expect(mocks.loadProviderUsageSummary).not.toHaveBeenCalled();
  }

  it("shows everything in the owner's direct chat, asked about a group chat too", async () => {
    for (const about of [undefined, GROUP_CHAT]) {
      const text = await card({ agentSessionKey: DIRECT_CHAT }, about);
      expect(text).toContain("🔑 oauth (anthropic:work (work@example.com))");
      expect(text).toContain("📊 Usage: 5h 80% left");
      expect(text).not.toContain(HIDDEN_LINE);
    }
  });

  it("hides the account in a call from a group, asked about a direct chat too", async () => {
    expectHidden(await card({ agentSessionKey: GROUP_CHAT }));
    expectHidden(await card({ agentSessionKey: GROUP_CHAT }, DIRECT_CHAT));
  });

  it("hides the account in a group chat whose key does not name the group", async () => {
    expectHidden(await card({ agentSessionKey: BOUND_GROUP_CHAT }, DIRECT_CHAT));
  });

  it("hides the account for a helper whose run answers in a group", async () => {
    expectHidden(await card({ agentSessionKey: HELPER_CHAT, agentGroupId: "-1001" }));
  });

  it("hides the account for a sandboxed agent", async () => {
    expectHidden(await card({ agentSessionKey: DIRECT_CHAT, sandboxed: true }));
  });

  it("hides the account in a turn that carries an outside person's words", async () => {
    const release = holdRunTurnOrigin("run-outside-account-1", { origin: "remote", passedOn: true }, DIRECT_CHAT);
    try {
      expectHidden(await card({ agentSessionKey: DIRECT_CHAT, runId: "run-outside-account-1" }));
    } finally {
      release();
    }
  });

  describe("a run nobody typed", () => {
    const OWNER = { channel: "telegram", to: "9" };
    const SOMEONE_ELSE = { channel: "telegram", to: "10" };
    const GROUP = { channel: "telegram", to: "-1001" };
    const registryBefore = getActivePluginRegistry();

    beforeEach(() => {
      setActivePluginRegistry(
        createTestRegistry([{ pluginId: "telegram", plugin: createTelegramTestPlugin(), source: "test" }]),
      );
      config = {
        ...config,
        commands: { ownerAllowFrom: ["telegram:9"] },
        channels: { telegram: { botToken: "test" } }, // secret-scan-ok: test fixture
      } as unknown as PlayerOneConfig;
    });

    afterEach(() => {
      resetAgentRunContextForTest();
      mocks.helperRun.mockReset();
      mocks.helperRun.mockReturnValue(null);
      if (registryBefore) {
        setActivePluginRegistry(registryBefore);
      }
    });

    /** The card a run of the owner's own work reads, by the parameters the run was started with. */
    async function cardInRun(sessionKey: string, run: Parameters<typeof runAnswerFactsOf>[0]): Promise<string> {
      const runId = "run-of-the-owner";
      const release = holdRunTurnOrigin(runId, { origin: "operator", passedOn: false }, sessionKey);
      try {
        return await card({ agentSessionKey: sessionKey, runId, runAnswer: runAnswerFactsOf(run) });
      } finally {
        release();
      }
    }

    function expectShown(text: string) {
      expect(text).toContain("🔑 oauth (anthropic:work (work@example.com))");
      expect(text).not.toContain(HIDDEN_LINE);
    }

    it("hides the account in a scheduled job that delivers to a group, to someone else, or to nobody known", async () => {
      for (const answerTarget of [GROUP, SOMEONE_ELSE, { channel: "telegram", to: "@somewhere" }, {}]) {
        expectHidden(await cardInRun(JOB_CHAT, { trigger: "cron", answerTarget }));
      }
    });

    it("hides it in a job bound to the owner's direct chat that delivers to a group", async () => {
      expectHidden(await cardInRun(DIRECT_CHAT, { trigger: "cron", answerTarget: GROUP }));
    });

    it("still hides it when the run goes on after its context was cleared", async () => {
      registerAgentRunContext("run-of-the-owner", { sessionKey: JOB_CHAT });
      expectHidden(await cardInRun(JOB_CHAT, { trigger: "cron", answerTarget: GROUP }));
      clearAgentRunContext("run-of-the-owner");
      expectHidden(await cardInRun(JOB_CHAT, { trigger: "cron", answerTarget: GROUP }));
      expectHidden(await cardInRun(DIRECT_CHAT, { trigger: "heartbeat", ...GROUP }));
    });

    it("shows it in a scheduled job that delivers to the owner's direct chat, and in one that delivers nowhere", async () => {
      expectShown(await cardInRun(JOB_CHAT, { trigger: "cron", answerTarget: OWNER }));
      expectShown(await cardInRun(JOB_CHAT, { trigger: "cron" }));
    });

    it("judges a heartbeat by its target, and a person's message by its own chat", async () => {
      expectHidden(await cardInRun(DIRECT_CHAT, { trigger: "heartbeat", ...GROUP }));
      mocks.loadProviderUsageSummary.mockClear();
      expectShown(await cardInRun(DIRECT_CHAT, { trigger: "heartbeat", ...OWNER }));
      expectShown(await cardInRun(DIRECT_CHAT, { trigger: "heartbeat" }));
      expectShown(await cardInRun(DIRECT_CHAT, { trigger: "user", channel: "telegram", to: "@somewhere" }));
    });

    it("judges a helper by where the run that started it answers", async () => {
      mocks.helperRun.mockReturnValue({ answerTarget: GROUP });
      expectHidden(await cardInRun(HELPER_CHAT, { trigger: "user" }));
      expect(mocks.helperRun).toHaveBeenCalledWith(HELPER_CHAT);
      mocks.helperRun.mockReturnValue({ answerTarget: OWNER });
      expectShown(await cardInRun(HELPER_CHAT, { trigger: "user" }));
    });

    it("judges the turn a helper's report starts the same way, and hides it once the helper's record is gone", async () => {
      const report = {
        trigger: "user",
        inputProvenance: {
          kind: "inter_session" as const,
          sourceSessionKey: HELPER_CHAT,
          sourceTool: "subagent_announce",
        },
      };
      mocks.helperRun.mockImplementation((key) => (key === HELPER_CHAT ? { answerTarget: GROUP } : null));
      expectHidden(await cardInRun(JOB_CHAT, report));
      mocks.helperRun.mockReturnValue(null);
      expectHidden(await cardInRun(JOB_CHAT, report));
      mocks.helperRun.mockReturnValue({});
      expectShown(await cardInRun(DIRECT_CHAT, report));
    });
  });

  it("reads who sent a command that calls the tool with no run", async () => {
    expectHidden(await card({ agentSessionKey: DIRECT_CHAT, senderIsOwner: false }));
    expect(await card({ agentSessionKey: DIRECT_CHAT, senderIsOwner: true })).toContain("work@example.com");
  });

  it("omits trailing account selectors on pinned models in a sandboxed status card", async () => {
    const pinnedStore = path.join(tmpDir, "sessions-pinned.json");
    fs.writeFileSync(
      pinnedStore,
      JSON.stringify({
        [DIRECT_CHAT]: chatEntry({
          sessionId: "sid-pinned",
          modelOverride: "claude-sonnet-4-6@anthropic:work",
          modelProvider: "anthropic",
          model: "claude-sonnet-4-6@anthropic:work",
        }),
      }),
    );
    const result = await createSessionStatusTool({
      agentSessionKey: DIRECT_CHAT,
      sandboxed: true,
      config: { ...CFG, session: { store: pinnedStore } } as unknown as PlayerOneConfig,
    }).execute("call-pinned", {});
    const text = (result.content[0] as { text: string }).text;
    expectHidden(text);
    expect(text).not.toContain("@anthropic:work");
  });
});
