/**
 * Which account `/status`, `/models <provider>` and `/model status` name: one of the pool the chat pays from, before
 * its first model call too. Real pools and projects in temporary stores.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProjectPoolFixture, LOCAL_POOL_ID } from "../../test/helpers/project-pools.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  replaceRuntimeAuthProfileStoreSnapshots,
} from "../agents/auth-profiles.js";
import { DEFAULT_ACCOUNT_POOL_ID, writeAccountPool } from "../agents/routing/pools-store.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import { setSessionProjectId } from "../projects/store.js";

const usage = vi.hoisted(() => ({ load: vi.fn() }));

vi.mock("../infra/provider-usage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/provider-usage.js")>()),
  resolveUsageProviderId: (provider?: string) => provider,
  loadProviderUsageSummary: (...args: unknown[]) => usage.load(...args),
}));

vi.mock("../agents/model-catalog.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/model-catalog.js")>()),
  loadModelCatalog: async () => [{ provider: "anthropic", id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }],
}));

import { formatModelsAvailableHeader, handleModelsCommand } from "./reply/commands-models.js";
import { buildStatusReply } from "./reply/commands-status.js";
import { buildCommandTestParams } from "./reply/commands.test-harness.js";
import { resolveAuthLabel } from "./reply/directive-handling.auth.js";

const AGENT_DIR = "/tmp/account-label-pool-agent";
const CHAT = "agent:main:main";
const DEFAULT_ACCOUNT = "anthropic:first";
const TEAM_ACCOUNT = "anthropic:team";
const CFG = {
  commands: { text: true },
  agents: { defaults: {}, list: [{ id: "main", default: true, agentDir: AGENT_DIR }] },
} as unknown as PlayerOneConfig;

const pools = createProjectPoolFixture();

function writePool(id: string, accountOrder: string[]) {
  writeAccountPool({
    id,
    name: id,
    isDefault: id === DEFAULT_ACCOUNT_POOL_ID,
    accountOrder,
    strategy: { kind: "inherit" },
  });
}

function reading(profileId: string, usedPercent: number) {
  return {
    provider: "anthropic",
    displayName: "Anthropic",
    profileId,
    windows: [{ label: "5h", usedPercent }],
  };
}

function newChat(overrides: Partial<SessionEntry> = {}): SessionEntry {
  return { sessionId: "sid-1", updatedAt: Date.now(), ...overrides };
}

const onTeamPool = { poolId: LOCAL_POOL_ID, poolAssignedBy: "operator" } as const;

beforeEach(() => {
  pools.setUp();
  writePool(DEFAULT_ACCOUNT_POOL_ID, [DEFAULT_ACCOUNT]);
  writePool(LOCAL_POOL_ID, [TEAM_ACCOUNT]);
  const signIn = (token: string) => ({ type: "token", provider: "anthropic", token });
  const store = {
    version: 1,
    profiles: {
      [DEFAULT_ACCOUNT]: signIn("test-token-first"),
      [TEAM_ACCOUNT]: signIn("test-token-team"),
    }, // secret-scan-ok: test fixture
  } as never;
  replaceRuntimeAuthProfileStoreSnapshots([{ agentDir: AGENT_DIR, store }]);
  usage.load.mockReset();
  usage.load.mockResolvedValue({
    updatedAt: Date.now(),
    providers: [reading(DEFAULT_ACCOUNT, 90), reading(TEAM_ACCOUNT, 20)],
  });
});

afterEach(() => {
  clearRuntimeAuthProfileStoreSnapshots();
  pools.tearDown();
});

async function status(sessionEntry: SessionEntry): Promise<string> {
  const reply = await buildStatusReply({
    cfg: CFG,
    command: { isAuthorizedSender: true, senderIsOwner: true, channel: "webchat" } as never,
    sessionEntry,
    sessionKey: CHAT,
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    contextTokens: 200_000,
    resolvedVerboseLevel: "off",
    resolvedReasoningLevel: "off",
    resolvedFastMode: false,
    resolveDefaultThinkingLevel: async () => "off",
    isGroup: false,
    defaultGroupActivation: () => "mention",
  });
  return reply?.text ?? "";
}

function expectTeamAccount(text: string) {
  expect(text).toContain(`🔑 token (${TEAM_ACCOUNT})`);
  expect(text).toContain("📊 Usage: 5h 80% left");
  expect(text).not.toContain(DEFAULT_ACCOUNT);
}

describe("the account a chat's commands name", () => {
  it("/status names the picked pool's account and its usage before the first model call", async () => {
    expectTeamAccount(await status(newChat(onTeamPool)));
  });

  it("/status names the account of the project's pool", async () => {
    setSessionProjectId(CHAT, pools.pooledProjectId);
    expectTeamAccount(await status(newChat()));
  });

  it("/status passes over a stored account the chat's pool doesn't hold", async () => {
    expectTeamAccount(
      await status(
        newChat({
          ...onTeamPool,
          authProfileOverride: DEFAULT_ACCOUNT,
          authProfileOverrideSource: "auto",
        }),
      ),
    );
  });

  it("/status names Default's account in a chat on Default", async () => {
    const text = await status(newChat());
    expect(text).toContain(`🔑 token (${DEFAULT_ACCOUNT})`);
    expect(text).toContain("📊 Usage: 5h 10% left");
  });

  it("/status shows no other account's usage when the chat's account has no reading", async () => {
    usage.load.mockResolvedValue({
      updatedAt: Date.now(),
      providers: [reading(DEFAULT_ACCOUNT, 90)],
    });
    const text = await status(newChat(onTeamPool));
    expect(text).toContain(`🔑 token (${TEAM_ACCOUNT})`);
    expect(text).not.toContain("Usage:");
  });

  it("/models names the pool's account", async () => {
    const params = buildCommandTestParams("/models anthropic", CFG, {
      Provider: "webchat",
      Surface: "webchat",
    });
    const result = await handleModelsCommand(
      {
        ...params,
        command: { ...params.command, isAuthorizedSender: true, senderIsOwner: true },
        isGroup: false,
        sessionKey: CHAT,
        sessionEntry: newChat(onTeamPool),
      },
      true,
    );
    expect(result?.reply?.text).toContain(`🔑 token (${TEAM_ACCOUNT})`);
  });

  it("a page of /models names the chat's stored account, or else its pool's first", () => {
    writePool(LOCAL_POOL_ID, ["anthropic:other", TEAM_ACCOUNT]);
    const header = (sessionEntry: SessionEntry, sessionKey?: string) =>
      formatModelsAvailableHeader({
        provider: "anthropic",
        total: 1,
        cfg: CFG,
        agentDir: AGENT_DIR,
        sessionEntry,
        accountChat: { forOwner: true, ...(sessionKey ? { sessionKey } : {}) },
      });
    const stored = newChat({ ...onTeamPool, authProfileOverride: TEAM_ACCOUNT, authProfileOverrideSource: "auto" });
    expect(header(stored, CHAT)).toContain(`🔑 token (${TEAM_ACCOUNT})`);
    expect(header(newChat(onTeamPool), CHAT)).toContain(`🔑 token (${TEAM_ACCOUNT})`);
    // A caller that names no chat: the stored account is still the one shown.
    expect(header(stored)).toContain(`🔑 token (${TEAM_ACCOUNT})`);
  });

  it("/model status lists the pool's accounts alone", async () => {
    const { label } = await resolveAuthLabel("anthropic", CFG, "", AGENT_DIR, "verbose", false, LOCAL_POOL_ID);
    expect(label).toContain(TEAM_ACCOUNT);
    expect(label).not.toContain(DEFAULT_ACCOUNT);
  });
});
