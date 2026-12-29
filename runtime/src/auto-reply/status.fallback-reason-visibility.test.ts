import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { isOptionalAddonPresent } from "../../test/helpers/optional-addons.js";
import type { AuthProfileStore } from "../agents/auth-profiles.js";
import type { HarnessChatModels } from "../agents/harness-chat-model/chat-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import type { UsageSummary } from "../infra/provider-usage.js";

const mocks = vi.hoisted(() => ({
  ensureAuthProfileStore: vi.fn<() => AuthProfileStore>(),
  loadProviderUsageSummary: vi.fn<() => Promise<UsageSummary>>(),
  harnessChatModels: vi.fn<() => Promise<HarnessChatModels | undefined>>(),
}));

vi.mock("../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/auth-profiles.js")>()),
  ensureAuthProfileStore: mocks.ensureAuthProfileStore,
}));

vi.mock("../infra/provider-usage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/provider-usage.js")>()),
  loadProviderUsageSummary: mocks.loadProviderUsageSummary,
}));

vi.mock("../agents/harness-chat-model/chat-models.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/harness-chat-model/chat-models.js")>()),
  harnessChatModels: mocks.harnessChatModels,
}));

import { createSessionStatusTool } from "../agents/tools/session-status-tool.js";
import { buildStatusReply } from "./reply/commands-status.js";

const DIRECT_CHAT = "agent:main:main";
const GROUP_CHAT = "agent:main:telegram:group:-1001";
const HARNESS_CHAT = "agent:main:acp:claude-1";
const RAW_UPSTREAM_REASON = "403 Forbidden: org_secret_tenant key rejected on router https://internal.corp/v1";

const CFG = {
  agents: {
    defaults: {
      model: { primary: "anthropic/claude-sonnet-4-6" },
    },
    list: [{ id: "main", default: true }],
  },
} as unknown as PlayerOneConfig;

function fallbackEntry(overrides: Partial<SessionEntry> = {}): SessionEntry {
  return {
    sessionId: "sid-fallback-reason",
    updatedAt: 1,
    providerOverride: "anthropic",
    modelOverride: "claude-sonnet-4-6",
    modelProvider: "openai",
    model: "gpt-5.4",
    fallbackNoticeSelectedModel: "anthropic/claude-sonnet-4-6",
    fallbackNoticeActiveModel: "openai/gpt-5.4",
    fallbackNoticeReason: RAW_UPSTREAM_REASON,
    ...overrides,
  };
}

beforeEach(() => {
  mocks.ensureAuthProfileStore.mockReset();
  mocks.ensureAuthProfileStore.mockReturnValue({
    version: 1,
    profiles: {
      "anthropic:work": {
        type: "oauth",
        provider: "anthropic",
        email: "work@example.com",
        access: "test-access", // secret-scan-ok: test fixture
        refresh: "test-refresh", // secret-scan-ok: test fixture
        expires: Date.now() + 3_600_000,
      },
      "openai:backup": {
        type: "token",
        provider: "openai",
        token: "test-token", // secret-scan-ok: test fixture
      },
    },
  });
  mocks.loadProviderUsageSummary.mockReset();
  mocks.loadProviderUsageSummary.mockResolvedValue({
    updatedAt: 1,
    providers: [
      {
        provider: "anthropic",
        displayName: "Anthropic",
        profileId: "anthropic:work",
        windows: [{ label: "5h", usedPercent: 20 }],
      },
    ],
  });
  mocks.harnessChatModels.mockReset();
  mocks.harnessChatModels.mockResolvedValue(undefined);
});

describe("status fallback reason and harness card visibility", () => {
  it("sanitizes raw upstream fallback reasons on /status when accounts are hidden and keeps them for direct owner chats", async () => {
    const entry = fallbackEntry();
    const ask = async (params: { owner: boolean; isGroup?: boolean; cfg?: PlayerOneConfig }) => {
      const reply = await buildStatusReply({
        cfg: params.cfg ?? CFG,
        command: {
          surface: "discord",
          channel: "discord",
          senderIsOwner: params.owner,
          isAuthorizedSender: true,
        } as never,
        sessionEntry: entry,
        sessionKey: params.isGroup ? GROUP_CHAT : DIRECT_CHAT,
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        contextTokens: 200_000,
        resolvedVerboseLevel: "off",
        resolvedReasoningLevel: "off",
        resolveDefaultThinkingLevel: async () => undefined,
        isGroup: params.isGroup ?? false,
        defaultGroupActivation: () => "mention",
      });
      return reply?.text ?? "";
    };

    const ownerText = await ask({ owner: true });
    expect(ownerText).toContain(`(${RAW_UPSTREAM_REASON})`);

    const groupText = await ask({ owner: true, isGroup: true });
    expect(groupText).toContain("↪️ Fallback: openai/gpt-5.4 · 🔑 token (selected model unavailable)");
    expect(groupText).not.toContain("org_secret_tenant");
    expect(groupText).not.toContain("internal.corp");

    const nonOwnerText = await ask({ owner: false });
    expect(nonOwnerText).toContain("↪️ Fallback: openai/gpt-5.4 · 🔑 token (selected model unavailable)");
    expect(nonOwnerText).not.toContain("org_secret_tenant");
    expect(nonOwnerText).not.toContain("internal.corp");
  });

  // The harness sign-in it reads is a plan sign-in, which counts only with the plan add-on.
  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "sanitizes fallback reasons and hides harness sign-in details in oc_session_status for group and non-owner callers",
    async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-status-visibility-"));
      const storePath = path.join(tmpDir, "sessions.json");
      try {
        const harnessEntry: SessionEntry = {
          sessionId: "sid-harness",
          updatedAt: 1,
          acp: {
            backend: "arc",
            agent: "claude",
            runtimeSessionName: HARNESS_CHAT,
            mode: "persistent",
            state: "idle",
            lastActivityAt: 1,
            runtimeOptions: { model: "anthropic/claude-sonnet-4-6" },
          },
          harnessAccounts: {
            anthropic: { profileId: "anthropic:work", at: 1 },
          },
        };
        fs.writeFileSync(
          storePath,
          JSON.stringify({
            [DIRECT_CHAT]: fallbackEntry({ sessionId: "sid-direct" }),
            [GROUP_CHAT]: fallbackEntry({ sessionId: "sid-group", chatType: "group" }),
            [HARNESS_CHAT]: harnessEntry,
          }),
        );
        const config = { ...CFG, session: { store: storePath } } as unknown as PlayerOneConfig;

        const ownerFallbackRes = await createSessionStatusTool({
          agentSessionKey: DIRECT_CHAT,
          config,
        }).execute("call-owner-fb", {});
        const ownerFallbackText = (ownerFallbackRes.content[0] as { text: string }).text;
        expect(ownerFallbackText).toContain(`(${RAW_UPSTREAM_REASON})`);

        const groupFallbackRes = await createSessionStatusTool({
          agentSessionKey: GROUP_CHAT,
          config,
        }).execute("call-group-fb", {});
        const groupFallbackText = (groupFallbackRes.content[0] as { text: string }).text;
        expect(groupFallbackText).toContain("↪️ Fallback: openai/gpt-5.4 · 🔑 token (selected model unavailable)");
        expect(groupFallbackText).not.toContain("org_secret_tenant");
        expect(groupFallbackText).not.toContain("internal.corp");

        mocks.harnessChatModels.mockResolvedValue({
          agentId: "main",
          harness: "claude",
          models: ["anthropic/claude-sonnet-4-6"],
          source: "arc",
          running: "anthropic/claude-sonnet-4-6",
          agentDefault: "anthropic/claude-sonnet-4-6",
        });

        const ownerHarnessRes = await createSessionStatusTool({
          agentSessionKey: DIRECT_CHAT,
          config,
        }).execute("call-owner-harness", { sessionKey: HARNESS_CHAT });
        const ownerHarnessText = (ownerHarnessRes.content[0] as { text: string }).text;
        expect(ownerHarnessText).toContain("🔑 Sign-in: oauth (anthropic:work (work@example.com))");
        expect(ownerHarnessText).toContain("📊 Usage: 5h 80% left");

        const groupHarnessRes = await createSessionStatusTool({
          agentSessionKey: GROUP_CHAT,
          config,
        }).execute("call-group-harness", { sessionKey: HARNESS_CHAT });
        const groupHarnessText = (groupHarnessRes.content[0] as { text: string }).text;
        expect(groupHarnessText).toContain("🧠 Model: anthropic/claude-sonnet-4-6");
        expect(groupHarnessText).not.toContain("work@example.com");
        expect(groupHarnessText).not.toContain("anthropic:work");
        expect(groupHarnessText).not.toContain("Sign-in:");
        expect(groupHarnessText).not.toContain("Usage:");

        const nonOwnerHarnessRes = await createSessionStatusTool({
          agentSessionKey: DIRECT_CHAT,
          senderIsOwner: false,
          config,
        }).execute("call-nonowner-harness", { sessionKey: HARNESS_CHAT });
        const nonOwnerHarnessText = (nonOwnerHarnessRes.content[0] as { text: string }).text;
        expect(nonOwnerHarnessText).not.toContain("work@example.com");
        expect(nonOwnerHarnessText).not.toContain("Sign-in:");

        const sandboxConfig = {
          ...config,
          agents: {
            ...CFG.agents,
            defaults: {
              ...CFG.agents?.defaults,
              sandbox: { mode: "all" },
            },
          },
        } as unknown as PlayerOneConfig;
        mocks.harnessChatModels.mockResolvedValue(undefined);
        const sandboxFallbackRes = await createSessionStatusTool({
          agentSessionKey: DIRECT_CHAT,
          config: sandboxConfig,
        }).execute("call-sandbox-fb", {});
        const sandboxFallbackText = (sandboxFallbackRes.content[0] as { text: string }).text;
        expect(sandboxFallbackText).toContain("↪️ Fallback: openai/gpt-5.4 · 🔑 token (selected model unavailable)");
        expect(sandboxFallbackText).not.toContain("org_secret_tenant");
        expect(sandboxFallbackText).not.toContain("internal.corp");

        mocks.harnessChatModels.mockResolvedValue({
          agentId: "main",
          harness: "claude",
          models: ["anthropic/claude-sonnet-4-6"],
          source: "arc",
          running: "anthropic/claude-sonnet-4-6",
          agentDefault: "anthropic/claude-sonnet-4-6",
        });
        const sandboxHarnessRes = await createSessionStatusTool({
          agentSessionKey: DIRECT_CHAT,
          config: sandboxConfig,
        }).execute("call-sandbox-harness", { sessionKey: HARNESS_CHAT });
        const sandboxHarnessText = (sandboxHarnessRes.content[0] as { text: string }).text;
        expect(sandboxHarnessText).not.toContain("work@example.com");
        expect(sandboxHarnessText).not.toContain("Sign-in:");
        expect(sandboxHarnessText).not.toContain("Usage:");
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );
});
