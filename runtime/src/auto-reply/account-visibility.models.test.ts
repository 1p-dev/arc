/**
 * Who sees the accounts in `/models <provider>` and `/model status`: the owner, in a chat of their own. Elsewhere each
 * account is its sign-in type alone, and one line per answer says where the details show.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isOptionalAddonPresent } from "../../test/helpers/optional-addons.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  replaceRuntimeAuthProfileStoreSnapshots,
  saveAuthProfileStore,
} from "../agents/auth-profiles.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";

const CATALOG = [
  { provider: "anthropic", id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
  { provider: "openai", id: "gpt-5.4", name: "GPT-5.4" },
];

vi.mock("../agents/model-catalog.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/model-catalog.js")>()),
  loadModelCatalog: async () => CATALOG,
}));

import { buildModelsProviderData, formatModelsAvailableHeader, handleModelsCommand } from "./reply/commands-models.js";
import { buildCommandTestParams } from "./reply/commands.test-harness.js";
import { parseInlineDirectives } from "./reply/directive-handling.js";
import { applyInlineDirectiveOverrides } from "./reply/get-reply-directives-apply.js";

const WEB_CHAT_LINE = "🔑 Account: shown in the web chat";
const OWN_CHAT_LINE = "🔑 Account details show only in your own direct chat with me.";
const AGENT_DIR = "/tmp/account-visibility-agent";
const CFG = {
  commands: { text: true },
  agents: { defaults: {}, list: [{ id: "main", default: true, agentDir: AGENT_DIR }] },
} as unknown as PlayerOneConfig;

// Without the plan add-on a plan sign-in does not count, so the first account is then an API key with the same
// name and email: who sees it is checked on every tree.
const PLAN = isOptionalAddonPresent("anthropic-subscription");
const WORK_SIGN_IN = PLAN ? "oauth" : "api-key";
const WORK_CREDENTIAL = PLAN
  ? { type: "oauth", access: "test-access", refresh: "test-refresh" } // secret-scan-ok: test fixture
  : { type: "api_key", key: "test-key-9876543210" }; // secret-scan-ok: test fixture

type Asked = {
  owner: boolean;
  cfg?: PlayerOneConfig;
  isGroup?: boolean;
  channel?: string;
  sessionKey?: string;
  chatType?: "group";
  modelOverride?: string;
  runtimeModel?: string;
};

const OWNER_ALONE: Asked[] = [
  { owner: true, channel: "discord" },
  { owner: true, channel: "webchat" },
];
const HIDDEN: Array<Asked & { line: string }> = [
  { owner: true, isGroup: true, line: OWN_CHAT_LINE },
  { owner: true, sessionKey: "agent:main:discord:channel:c1", line: OWN_CHAT_LINE },
  { owner: true, chatType: "group", line: OWN_CHAT_LINE },
  { owner: false, line: WEB_CHAT_LINE },
  { owner: false, isGroup: true, line: WEB_CHAT_LINE },
];

function useAccounts(profiles: Record<string, Record<string, unknown>>) {
  const store = {
    version: 1,
    profiles,
    usageStats: { "anthropic:spare": { cooldownUntil: Date.now() + 3_600_000 } },
  } as never;
  // A read takes cooldowns from the saved store, not from the snapshot.
  saveAuthProfileStore(store, AGENT_DIR);
  replaceRuntimeAuthProfileStoreSnapshots([{ agentDir: AGENT_DIR, store }]);
}

function sessionEntryOf(asked: Asked): SessionEntry {
  return {
    sessionId: "sid-1",
    updatedAt: 1,
    ...(asked.chatType ? { chatType: asked.chatType } : {}),
    ...(asked.modelOverride ? { providerOverride: "anthropic", modelOverride: asked.modelOverride } : {}),
    ...(asked.runtimeModel ? { modelProvider: "anthropic", model: asked.runtimeModel } : {}),
  };
}

beforeEach(() => {
  useAccounts({
    "anthropic:work": { ...WORK_CREDENTIAL, provider: "anthropic", email: "work@example.com" },
    "anthropic:spare": { type: "api_key", provider: "anthropic", key: "test-key-0123456789" }, // secret-scan-ok: test fixture
    "openai:backup": { type: "token", provider: "openai", token: "test-token-0123456789" }, // secret-scan-ok: test fixture
  });
});

afterEach(() => {
  clearRuntimeAuthProfileStoreSnapshots();
});

function expectNoAccount(text: string, line: string) {
  expect(text.split(line), text).toHaveLength(2);
  expect(text.split("🔑 Account")).toHaveLength(2);
  expect(text).not.toMatch(/work|spare|backup|example\.com|test-|cooldown/);
}

describe("/models <provider>: who sees the account", () => {
  async function models(asked: Asked, command = "/models anthropic"): Promise<string> {
    const channel = asked.channel ?? "discord";
    const cfg = asked.cfg ?? CFG;
    const params = buildCommandTestParams(command, cfg, { Provider: channel, Surface: channel });
    const result = await handleModelsCommand(
      {
        ...params,
        command: { ...params.command, isAuthorizedSender: true, senderIsOwner: asked.owner },
        isGroup: asked.isGroup ?? false,
        sessionKey: asked.sessionKey ?? params.sessionKey,
        sessionEntry: sessionEntryOf(asked),
      },
      true,
    );
    return result?.reply?.text ?? "";
  }

  it("shows the owner the account in a direct chat on a channel and in web chat", async () => {
    for (const asked of OWNER_ALONE) {
      const text = await models(asked);
      expect(text).toContain(`Models (anthropic · 🔑 ${WORK_SIGN_IN} (anthropic:work (work@example.com))) — showing`);
      expect(text.startsWith("Models (")).toBe(true);
      expect(text).not.toContain("🔑 Account");
    }
  });

  it("changes only the account's name elsewhere, and says once where it shows", async () => {
    const shown = await models({ owner: true });
    for (const { line, ...asked } of HIDDEN) {
      const text = await models(asked);
      expectNoAccount(text, line);
      expect(text).toBe(shown.replace(" (anthropic:work (work@example.com))", "").replace("\n", `\n${line}\n`));
    }
  });

  it("does the same for Telegram's button list", async () => {
    expect(await models({ owner: true, channel: "telegram" })).toContain("work@example.com");
    const text = await models({ owner: true, channel: "telegram", isGroup: true });
    expectNoAccount(text, OWN_CHAT_LINE);
    expect(text).toMatch(new RegExp(`^Models \\(anthropic · 🔑 ${WORK_SIGN_IN}\\) — \\d+ available\\n`));
  });

  it("adds no line for a provider with no account", async () => {
    useAccounts({});
    expect(await models({ owner: true, isGroup: true })).not.toContain("🔑");
  });

  it("hides the account in a sandboxed chat even for the owner, including Telegram headers", async () => {
    const sandboxAllCfg = {
      ...CFG,
      agents: {
        defaults: { sandbox: { mode: "all" } },
        list: [{ id: "main", default: true, agentDir: AGENT_DIR }],
      },
    } as unknown as PlayerOneConfig;
    const text = await models({ owner: true, channel: "webchat", cfg: sandboxAllCfg });
    expectNoAccount(text, WEB_CHAT_LINE);
    expect(text).toMatch(new RegExp(`^Models \\(anthropic · 🔑 ${WORK_SIGN_IN}\\) — showing`));

    const sandboxNonMainCfg = {
      ...CFG,
      agents: {
        defaults: { sandbox: { mode: "non-main" } },
        list: [{ id: "main", default: true, agentDir: AGENT_DIR }],
      },
    } as unknown as PlayerOneConfig;
    const ownerMainHeader = formatModelsAvailableHeader({
      provider: "anthropic",
      total: 2,
      cfg: sandboxNonMainCfg,
      agentDir: AGENT_DIR,
      sessionEntry: sessionEntryOf({ owner: true }),
      accountChat: { forOwner: true, sessionKey: "agent:main:main" },
    });
    expect(ownerMainHeader).toContain("work@example.com");

    const sandboxedDmHeader = formatModelsAvailableHeader({
      provider: "anthropic",
      total: 2,
      cfg: sandboxNonMainCfg,
      agentDir: AGENT_DIR,
      sessionEntry: sessionEntryOf({ owner: true }),
      accountChat: { forOwner: true, sessionKey: "agent:main:telegram:dm:123" },
    });
    expectNoAccount(sandboxedDmHeader, WEB_CHAT_LINE);

    // Without session identity or explicit sandbox flag, header fails closed.
    const unknownSessionHeader = formatModelsAvailableHeader({
      provider: "anthropic",
      total: 2,
      cfg: CFG,
      agentDir: AGENT_DIR,
      accountChat: { forOwner: true },
    });
    expectNoAccount(unknownSessionHeader, WEB_CHAT_LINE);
  });

  it("omits trailing account selectors from configured model lists in /models and /model status", async () => {
    const cfgWithPinnedModels = {
      ...CFG,
      agents: {
        defaults: {
          models: {
            "anthropic/claude-sonnet-4-6@anthropic:team/alice@example.com": {},
            "openai/@cf/openai/gpt-oss-20b@openai:team/bob@example.com": {},
          },
        },
        list: [{ id: "main", default: true, agentDir: AGENT_DIR }],
      },
    } as unknown as PlayerOneConfig;

    const providerData = await buildModelsProviderData(cfgWithPinnedModels, "main");
    expect([...(providerData.byProvider.get("anthropic") ?? [])]).toContain("claude-sonnet-4-6");
    expect([...(providerData.byProvider.get("openai") ?? [])]).toContain("@cf/openai/gpt-oss-20b");
    for (const modelSet of providerData.byProvider.values()) {
      for (const id of modelSet) {
        expect(id).not.toContain("team/alice");
        expect(id).not.toContain("team/bob");
      }
    }

    const modelsText = await models({ owner: false, cfg: cfgWithPinnedModels }, "/models openai");
    expect(modelsText).toContain("- openai/@cf/openai/gpt-oss-20b");
    expect(modelsText).not.toContain("team/bob");
    expect(modelsText).not.toContain("example.com");
  });
});

describe("/model status: who sees the accounts", () => {
  async function modelDirective(
    asked: Asked,
    rawCommand = "/model status",
    modelArg = "claude-sonnet-4-6",
  ): Promise<string> {
    const sessionKey = asked.sessionKey ?? "agent:main:main";
    const sessionEntry = sessionEntryOf(asked);
    const result = await applyInlineDirectiveOverrides({
      ctx: { Surface: asked.channel ?? "discord", Provider: asked.channel ?? "discord" },
      cfg: asked.cfg ?? CFG,
      agentId: "main",
      agentDir: AGENT_DIR,
      agentCfg: {},
      sessionEntry,
      sessionStore: { [sessionKey]: sessionEntry },
      sessionKey,
      sessionScope: undefined,
      isGroup: asked.isGroup ?? false,
      allowTextCommands: true,
      command: { isAuthorizedSender: true, senderIsOwner: asked.owner } as never,
      directives: parseInlineDirectives(rawCommand),
      messageProviderKey: asked.channel ?? "discord",
      elevatedEnabled: false,
      elevatedAllowed: false,
      elevatedFailures: [],
      defaultProvider: "anthropic",
      defaultModel: "claude-sonnet-4-6",
      aliasIndex: { byAlias: new Map(), byKey: new Map() },
      provider: "anthropic",
      model: modelArg,
      modelState: {
        allowedModelKeys: new Set(CATALOG.map((entry) => `${entry.provider}/${entry.id}`)),
        allowedModelCatalog: CATALOG,
        resetModelOverride: false,
        resolveDefaultThinkingLevel: async () => undefined,
      } as never,
      initialModelLabel: "anthropic/claude-sonnet-4-6",
      formatModelSwitchEvent: (label) => label,
      resolvedElevatedLevel: "off",
      defaultActivation: () => "mention",
      contextTokens: 200_000,
      typing: { cleanup: vi.fn() } as never,
    });
    const reply = result.kind === "reply" ? result.reply : undefined;
    return (Array.isArray(reply) ? reply[0]?.text : reply?.text) ?? "";
  }

  async function modelStatus(asked: Asked): Promise<string> {
    return modelDirective(asked, "/model status");
  }

  it("shows the owner every account in a direct chat on a channel and in web chat", async () => {
    for (const asked of OWNER_ALONE) {
      const text = await modelStatus(asked);
      expect(text).toMatch(
        PLAN ? /anthropic:work=OAuth \(work@example\.com\)/ : /anthropic:work=test-key\.\.\.76543210/,
      );
      expect(text).toMatch(/anthropic:spare=\S+ \(.*cooldown/);
      expect(text).toContain("openai:backup=token:");
      expect(text).not.toContain("🔑 Account");
    }
  });

  it("shows each account's sign-in type alone elsewhere, and says once where the details show", async () => {
    for (const { line, ...asked } of HIDDEN) {
      const text = await modelStatus(asked);
      expectNoAccount(text, line);
      expect(text).not.toContain("Auth file:");
      expect(text).not.toContain("endpoint:");
      if (PLAN) {
        expect(text).toMatch(/\[anthropic\].* auth: .*OAuth/);
      }
      expect(text).toMatch(/\[anthropic\].* auth: .*api-key/);
      expect(text).toMatch(/\[openai\].* auth: token/);
      expect(text).toContain("  • anthropic/claude-sonnet-4-6");
      expect(text).toContain("  • openai/gpt-5.4");
    }
  });

  it("adds no line when no provider has an account", async () => {
    useAccounts({});
    const text = await modelStatus({ owner: true, isGroup: true });
    expect(text).toContain("auth: missing");
    expect(text).not.toContain("🔑");
  });

  it("hides accounts and strips trailing account selectors in sandboxed /model directives while keeping owner direct-chat details", async () => {
    const sandboxCfg = {
      ...CFG,
      agents: {
        defaults: { sandbox: { mode: "all" } },
        list: [{ id: "main", default: true, agentDir: AGENT_DIR }],
      },
    } as unknown as PlayerOneConfig;

    const statusText = await modelDirective(
      {
        owner: true,
        channel: "webchat",
        cfg: sandboxCfg,
        modelOverride: "claude-sonnet-4-6@anthropic:work",
        runtimeModel: "claude-sonnet-4-6@anthropic:work",
      },
      "/model status",
      "claude-sonnet-4-6@anthropic:work",
    );
    expectNoAccount(statusText, WEB_CHAT_LINE);
    expect(statusText).toContain("Current: anthropic/claude-sonnet-4-6\n");
    expect(statusText).not.toContain("@anthropic:work");
    expect(statusText).not.toContain("Auth file:");

    const summaryText = await modelDirective(
      {
        owner: true,
        channel: "webchat",
        cfg: sandboxCfg,
        modelOverride: "claude-sonnet-4-6@anthropic:work",
        runtimeModel: "claude-sonnet-4-6@anthropic:work",
      },
      "/model",
      "claude-sonnet-4-6@anthropic:work",
    );
    expect(summaryText).toContain("Current: anthropic/claude-sonnet-4-6\n");
    expect(summaryText).not.toContain("@anthropic:work");

    const sandboxSwitchText = await modelDirective(
      { owner: true, channel: "webchat", cfg: sandboxCfg },
      "/model anthropic/claude-sonnet-4-6@anthropic:work",
    );
    expect(sandboxSwitchText).toContain("anthropic/claude-sonnet-4-6");
    expect(sandboxSwitchText).not.toContain("Auth profile set to");
    expect(sandboxSwitchText).not.toContain("anthropic:work");

    const ownerSwitchText = await modelDirective(
      { owner: true, channel: "webchat" },
      "/model anthropic/claude-sonnet-4-6@anthropic:work",
    );
    expect(ownerSwitchText).toContain("Auth profile set to anthropic:work.");

    const cfgWithPinnedAllowlist = {
      ...CFG,
      agents: {
        defaults: {
          models: {
            "anthropic/claude-sonnet-4-6@anthropic:team/alice@example.com": {},
            "openai/gpt-5.4@openai:team/bob@example.com": {},
          },
        },
        list: [{ id: "main", default: true, agentDir: AGENT_DIR }],
      },
    } as unknown as PlayerOneConfig;
    const pinnedStatusText = await modelDirective(
      {
        owner: false,
        cfg: cfgWithPinnedAllowlist,
        modelOverride: "claude-sonnet-4-6@anthropic:team/alice@example.com",
        runtimeModel: "claude-sonnet-4-6@anthropic:team/alice@example.com",
      },
      "/model status",
      "claude-sonnet-4-6@anthropic:team/alice@example.com",
    );
    expect(pinnedStatusText).toContain("Current: anthropic/claude-sonnet-4-6\n");
    expect(pinnedStatusText).toContain("  • anthropic/claude-sonnet-4-6");
    expect(pinnedStatusText).toContain("  • openai/gpt-5.4");
    expect(pinnedStatusText).not.toContain("team/alice");
    expect(pinnedStatusText).not.toContain("team/bob");
  });
});
