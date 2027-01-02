import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CONTACT_FAILURE_TEXT } from "../../canon/contact-failure.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";
import {
  EXEC_APPROVAL_ALWAYS_NOT_KEPT_MESSAGE,
  EXEC_APPROVAL_APP_CANNOT_APPROVE_MESSAGE,
} from "../../infra/exec-approval-reply.js";
import { typedCases } from "../../test-utils/typed-cases.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel.js";
import type { MsgContext } from "../templating.js";

const readConfigFileSnapshotMock = vi.hoisted(() => vi.fn());
// The operator's contact card, which /approve reads for the operator's own address on a channel (T-1207).
const readOperatorChannelConfigMock = vi.hoisted(() => vi.fn(() => ({ channels: {} })));
const validateConfigObjectWithPluginsMock = vi.hoisted(() => vi.fn());
const writeConfigFileMock = vi.hoisted(() => vi.fn());

const recordCardMock = vi.hoisted(() => vi.fn(async (_params: Record<string, unknown>) => ({ ok: true })));
vi.mock("../../gateway/chat-request-failure.js", () => ({ persistChatRequestFailureInSessionLane: recordCardMock }));

vi.mock("../../channels/operator/store.js", async () => {
  const actual = await vi.importActual<typeof import("../../channels/operator/store.js")>(
    "../../channels/operator/store.js",
  );
  return { ...actual, readOperatorChannelConfig: readOperatorChannelConfigMock };
});

vi.mock("../../config/config.js", async () => {
  const actual = await vi.importActual<typeof import("../../config/config.js")>("../../config/config.js");
  return {
    ...actual,
    readConfigFileSnapshot: readConfigFileSnapshotMock,
    validateConfigObjectWithPlugins: validateConfigObjectWithPluginsMock,
    writeConfigFile: writeConfigFileMock,
  };
});

// The commands write through `mutateConfigFile`. Here the config it mutates is
// the snapshot the command itself just read (the last answer of the snapshot
// mock), and a write goes to the write mock, so these cases test the commands;
// the transaction under them is `mutate.test.ts`'s subject.
vi.mock("../../config/mutate.js", async () => {
  const actual = await vi.importActual<typeof import("../../config/mutate.js")>("../../config/mutate.js");
  return {
    ...actual,
    mutateConfigFile: async (mutator: (config: Record<string, unknown>) => unknown) => {
      const lastRead = readConfigFileSnapshotMock.mock.results.at(-1)?.value as
        | Promise<{ parsed?: Record<string, unknown> | null } | undefined>
        | undefined;
      const snapshot = lastRead ? await lastRead : undefined;
      const fresh = structuredClone(snapshot?.parsed ?? {});
      const result = await mutator(fresh);
      if (result === actual.SKIP_WRITE) {
        return result;
      }
      await writeConfigFileMock(fresh);
      return result;
    },
  };
});

const readChannelAllowFromStoreMock = vi.hoisted(() => vi.fn());
const addChannelAllowFromStoreEntryMock = vi.hoisted(() => vi.fn());
const removeChannelAllowFromStoreEntryMock = vi.hoisted(() => vi.fn());

vi.mock("../../pairing/pairing-store.js", async () => {
  const actual = await vi.importActual<typeof import("../../pairing/pairing-store.js")>(
    "../../pairing/pairing-store.js",
  );
  return {
    ...actual,
    readChannelAllowFromStore: readChannelAllowFromStoreMock,
    addChannelAllowFromStoreEntry: addChannelAllowFromStoreEntryMock,
    removeChannelAllowFromStoreEntry: removeChannelAllowFromStoreEntryMock,
  };
});

vi.mock("../../channels/plugins/pairing.js", async () => {
  const actual = await vi.importActual<typeof import("../../channels/plugins/pairing.js")>(
    "../../channels/plugins/pairing.js",
  );
  return {
    ...actual,
    listPairingChannels: () => ["telegram"],
  };
});

vi.mock("../../agents/model-catalog.js", () => ({
  loadModelCatalog: vi.fn(async () => [
    { provider: "anthropic", id: "claude-opus-4-5", name: "Claude Opus" },
    { provider: "anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet" },
    { provider: "openai", id: "gpt-4.1", name: "GPT-4.1" },
    { provider: "openai", id: "gpt-4.1-mini", name: "GPT-4.1 Mini" },
    { provider: "google", id: "gemini-2.0-flash", name: "Gemini Flash" },
  ]),
}));

// The session's place, as its live row and the configuration give it: the one
// the /compact test's recorded turn ran in (run/session-turn-place.ts).
vi.mock("../../agents/pi-embedded-runner/run/session-turn-place.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/pi-embedded-runner/run/session-turn-place.js")>();
  return {
    ...actual,
    readSessionTurnPlace: () => ({
      sessionKeys: ["agent:main:main"],
      sessionId: "session-1",
      agentId: "main",
      sessionFile: "/tmp/player-one-compact-session-1.jsonl",
      workspaceDir: "/tmp/player-one-compact-workspace",
      workspaceDirs: ["/tmp/player-one-compact-workspace"],
      agentDir: "/tmp/player-one-compact-agent",
    }),
  };
});

vi.mock("../../agents/pi-embedded.js", () => {
  const resolveEmbeddedSessionLane = (key: string) => {
    const cleaned = key.trim() || "main";
    return cleaned.startsWith("session:") ? cleaned : `session:${cleaned}`;
  };
  return {
    abortEmbeddedPiRun: vi.fn(),
    compactEmbeddedPiSession: vi.fn(),
    isEmbeddedPiRunActive: vi.fn().mockReturnValue(false),
    isEmbeddedPiRunStreaming: vi.fn().mockReturnValue(false),
    queueEmbeddedPiMessage: vi.fn().mockReturnValue(false),
    resolveEmbeddedSessionLane,
    runEmbeddedPiAgent: vi.fn(),
    waitForEmbeddedPiRunEnd: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock("../../infra/system-events.js", () => ({
  enqueueSystemEvent: vi.fn(),
}));

vi.mock("./session-updates.js", () => ({
  incrementCompactionCount: vi.fn(),
}));

const callGatewayMock = vi.hoisted(() => vi.fn());
vi.mock("../../gateway/call.js", () => ({
  callGateway: callGatewayMock,
}));

import type { HandleCommandsParams } from "./commands-types.js";

// Avoid expensive workspace scans during /context tests.
vi.mock("./commands-context-report.js", () => ({
  buildContextReply: async (params: { command: { commandBodyNormalized: string } }) => {
    const normalized = params.command.commandBodyNormalized;
    if (normalized === "/context list") {
      return { text: "Injected workspace files:\n- AGENTS.md" };
    }
    if (normalized === "/context detail") {
      return { text: "Context breakdown (detailed)\nTop tools (schema size):" };
    }
    return { text: "/context\n- /context list\nInline shortcut" };
  },
}));

vi.resetModules();

// Everything below must be imported AFTER the reset. The session store is
// SQLite-backed and hermetic tests get a `:memory:` database, so a module
// instance created before `vi.resetModules()` owns a DIFFERENT database from
// the one the command handlers read through -- a seed written via a statically
// imported `updateSessionStore` is simply invisible to them.
const { updateSessionStore } = await import("../../config/sessions.js");
const { addSubagentRunForTests, listSubagentRunsForRequester, resetSubagentRegistryForTests } =
  await import("../../agents/subagent-registry.js");
const { setDefaultChannelPluginRegistryForTests } = await import("../../commands/channel-test-helpers.js");
const internalHooks = await import("../../hooks/internal-hooks.js");
const { clearPluginCommands, registerPluginCommand } = await import("../../plugins/commands.js");
const { abortEmbeddedPiRun, compactEmbeddedPiSession, runEmbeddedPiAgent } =
  await import("../../agents/pi-embedded.js");
const { registerRunAgentCompaction } = await import("../../agents/pi-embedded-runner/run/agent-compaction-seam.js");
const { recordSessionLastTurn, resetSessionLastTurnsForTests } =
  await import("../../agents/pi-embedded-runner/run/session-last-turn.js");
const { enqueueSystemEvent } = await import("../../infra/system-events.js");
const { resetBashChatCommandForTests } = await import("./bash-command.js");
const { handleCompactCommand } = await import("./commands-compact.js");
const { incrementCompactionCount } = await import("./session-updates.js");
const { buildCommandsPaginationKeyboard } = await import("./commands-info.js");
const { extractMessageText } = await import("./commands-subagents.js");
const { buildCommandTestParams } = await import("./commands.test-harness.js");
const { parseConfigCommand } = await import("./config-commands.js");
const { parseDebugCommand } = await import("./debug-commands.js");
const { parseInlineDirectives } = await import("./directive-handling.js");
const { buildCommandContext, handleCommands } = await import("./commands.js");
const { NOT_OPERATOR_REPLY } = await import("./commands-approve.js");

let testWorkspaceDir = os.tmpdir();

beforeAll(async () => {
  testWorkspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-commands-"));
  await fs.writeFile(path.join(testWorkspaceDir, "AGENTS.md"), "# Agents\n", "utf-8");
});

afterAll(async () => {
  await fs.rm(testWorkspaceDir, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  });
});

beforeEach(() => {
  vi.useRealTimers();
  vi.clearAllTimers();
  setDefaultChannelPluginRegistryForTests();
  readConfigFileSnapshotMock.mockImplementation(async () => {
    const configPath = process.env.PLAYER_ONE_CONFIG_PATH;
    if (!configPath) {
      return { valid: false, parsed: null };
    }
    const parsed = JSON.parse(await fs.readFile(configPath, "utf-8")) as Record<string, unknown>;
    return { valid: true, parsed };
  });
  validateConfigObjectWithPluginsMock.mockImplementation((config: unknown) => ({
    ok: true,
    config,
  }));
  writeConfigFileMock.mockImplementation(async (config: unknown) => {
    const configPath = process.env.PLAYER_ONE_CONFIG_PATH;
    if (!configPath) {
      return;
    }
    await fs.writeFile(configPath, JSON.stringify(config, null, 2), "utf-8");
  });
  readChannelAllowFromStoreMock.mockResolvedValue([]);
  addChannelAllowFromStoreEntryMock.mockResolvedValue({
    changed: true,
    allowFrom: [],
  });
  removeChannelAllowFromStoreEntryMock.mockResolvedValue({
    changed: true,
    allowFrom: [],
  });
});

async function withTempConfigPath<T>(
  initialConfig: Record<string, unknown>,
  run: (configPath: string) => Promise<T>,
): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-commands-config-"));
  const configPath = path.join(dir, "1p.json");
  const previous = process.env.PLAYER_ONE_CONFIG_PATH;
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  await fs.writeFile(configPath, JSON.stringify(initialConfig, null, 2), "utf-8");
  try {
    return await run(configPath);
  } finally {
    if (previous === undefined) {
      delete process.env.PLAYER_ONE_CONFIG_PATH;
    } else {
      process.env.PLAYER_ONE_CONFIG_PATH = previous;
    }
    await fs.rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  }
}

async function readJsonFile<T>(filePath: string): Promise<T> {
  return JSON.parse(await fs.readFile(filePath, "utf-8")) as T;
}

function buildParams(commandBody: string, cfg: PlayerOneConfig, ctxOverrides?: Partial<MsgContext>) {
  return buildCommandTestParams(commandBody, cfg, ctxOverrides, {
    workspaceDir: testWorkspaceDir,
  });
}

describe("handleCommands gating", () => {
  it("blocks gated commands when disabled or not elevated-allowlisted", async () => {
    const cases = typedCases<{
      name: string;
      commandBody: string;
      makeCfg: () => PlayerOneConfig;
      applyParams?: (params: ReturnType<typeof buildParams>) => void;
      expectedText: string;
    }>([
      {
        name: "disabled bash command",
        commandBody: "/bash echo hi",
        makeCfg: () =>
          ({
            commands: { bash: false, text: true },
            whatsapp: { allowFrom: ["*"] },
          }) as PlayerOneConfig,
        applyParams: (params: ReturnType<typeof buildParams>) => {
          params.command.senderIsOwner = true;
        },
        expectedText: "bash is disabled",
      },
      {
        name: "missing elevated allowlist",
        commandBody: "/bash echo hi",
        makeCfg: () =>
          ({
            commands: { bash: true, text: true },
            whatsapp: { allowFrom: ["*"] },
          }) as PlayerOneConfig,
        applyParams: (params: ReturnType<typeof buildParams>) => {
          params.command.senderIsOwner = true;
          params.elevated = {
            enabled: true,
            allowed: false,
            failures: [{ gate: "allowFrom", key: "tools.elevated.allowFrom.whatsapp" }],
          };
        },
        expectedText: "elevated is not available",
      },
      {
        name: "disabled config command",
        commandBody: "/config show",
        makeCfg: () =>
          ({
            commands: { config: false, debug: false, text: true },
            channels: { whatsapp: { allowFrom: ["*"] } },
          }) as PlayerOneConfig,
        applyParams: (params: ReturnType<typeof buildParams>) => {
          params.command.senderIsOwner = true;
        },
        expectedText: "/config is disabled",
      },
      {
        name: "disabled debug command",
        commandBody: "/debug show",
        makeCfg: () =>
          ({
            commands: { config: false, debug: false, text: true },
            channels: { whatsapp: { allowFrom: ["*"] } },
          }) as PlayerOneConfig,
        applyParams: (params: ReturnType<typeof buildParams>) => {
          params.command.senderIsOwner = true;
        },
        expectedText: "/debug is disabled",
      },
      {
        name: "inherited bash flag does not enable command",
        commandBody: "/bash echo hi",
        makeCfg: () => {
          const inheritedCommands = Object.create({
            bash: true,
            config: true,
            debug: true,
          }) as Record<string, unknown>;
          return {
            commands: inheritedCommands as never,
            channels: { whatsapp: { allowFrom: ["*"] } },
          } as PlayerOneConfig;
        },
        applyParams: (params: ReturnType<typeof buildParams>) => {
          params.command.senderIsOwner = true;
        },
        expectedText: "bash is disabled",
      },
      {
        name: "inherited config flag does not enable command",
        commandBody: "/config show",
        makeCfg: () => {
          const inheritedCommands = Object.create({
            bash: true,
            config: true,
            debug: true,
          }) as Record<string, unknown>;
          return {
            commands: inheritedCommands as never,
            channels: { whatsapp: { allowFrom: ["*"] } },
          } as PlayerOneConfig;
        },
        applyParams: (params: ReturnType<typeof buildParams>) => {
          params.command.senderIsOwner = true;
        },
        expectedText: "/config is disabled",
      },
      {
        name: "inherited debug flag does not enable command",
        commandBody: "/debug show",
        makeCfg: () => {
          const inheritedCommands = Object.create({
            bash: true,
            config: true,
            debug: true,
          }) as Record<string, unknown>;
          return {
            commands: inheritedCommands as never,
            channels: { whatsapp: { allowFrom: ["*"] } },
          } as PlayerOneConfig;
        },
        applyParams: (params: ReturnType<typeof buildParams>) => {
          params.command.senderIsOwner = true;
        },
        expectedText: "/debug is disabled",
      },
    ]);

    for (const testCase of cases) {
      resetBashChatCommandForTests();
      const params = buildParams(testCase.commandBody, testCase.makeCfg());
      testCase.applyParams?.(params);
      const result = await handleCommands(params);
      expect(result.shouldContinue, testCase.name).toBe(false);
      expect(result.reply?.text, testCase.name).toContain(testCase.expectedText);
    }
  });
});

describe("/approve command", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    readOperatorChannelConfigMock.mockReturnValue({ channels: {} });
  });

  /** The operator's own message on a channel, as `command-auth.ts` judges it. */
  function buildOwnerParams(commandBody: string, cfg: PlayerOneConfig, ctxOverrides?: Partial<MsgContext>) {
    const params = buildParams(commandBody, cfg, ctxOverrides);
    params.command.senderIsOwner = true;
    return params;
  }

  function createTelegramApproveCfg(
    execApprovals: {
      enabled: true;
      approvers: string[];
      target: "dm";
    } | null = { enabled: true, approvers: ["123"], target: "dm" },
  ): PlayerOneConfig {
    return {
      commands: { text: true },
      channels: {
        telegram: {
          allowFrom: ["*"],
          ...(execApprovals ? { execApprovals } : {}),
        },
      },
    } as PlayerOneConfig;
  }

  it("rejects invalid usage", async () => {
    const cfg = {
      commands: { text: true },
      channels: { whatsapp: { allowFrom: ["*"] } },
    } as PlayerOneConfig;
    const params = buildOwnerParams("/approve", cfg);
    const result = await handleCommands(params);
    expect(result.shouldContinue).toBe(false);
    expect(result.reply?.text).toContain("Usage: /approve");
  });

  it("submits approval", async () => {
    const cfg = {
      commands: { text: true },
      channels: { whatsapp: { allowFrom: ["*"] } },
    } as PlayerOneConfig;
    const params = buildOwnerParams("/approve abc allow-once", cfg, {
      SenderId: "123",
    });

    callGatewayMock.mockResolvedValue({ ok: true });

    const result = await handleCommands(params);
    expect(result.shouldContinue).toBe(false);
    expect(result.reply?.text).toContain("Once: it runs this time only.");
    expect(callGatewayMock).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "exec.approval.resolve",
        params: { id: "abc", decision: "allow-once" },
      }),
    );
  });

  /**
   * The card's words (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md):
   * Once, Always and No, and each reply says what the answer did. The older
   * spellings keep working.
   */
  it("takes once, always and no, and says what each did", async () => {
    const cfg = {
      commands: { text: true },
      channels: { whatsapp: { allowFrom: ["*"] } },
    } as PlayerOneConfig;
    const cases = [
      ["once", "allow-once", "Once: it runs this time only."],
      ["always", "allow-always", "Always: the agent can use that program from now on, with any arguments."],
      ["no", "deny", "No: not this time."],
      ["deny", "deny", "No: not this time."],
    ] as const;
    for (const [word, decision, reply] of cases) {
      callGatewayMock.mockReset();
      callGatewayMock.mockResolvedValue({ ok: true });
      const result = await handleCommands(buildOwnerParams(`/approve abc ${word}`, cfg, { SenderId: "123" }));
      expect(result.reply?.text, word).toBe(`✅ ${reply}`);
      expect(callGatewayMock, word).toHaveBeenCalledWith(
        expect.objectContaining({ method: "exec.approval.resolve", params: { id: "abc", decision } }),
      );
    }
  });

  it("says plainly when Always would not be kept, instead of claiming it", async () => {
    const cfg = {
      commands: { text: true },
      channels: { whatsapp: { allowFrom: ["*"] } },
    } as PlayerOneConfig;
    callGatewayMock.mockReset();
    callGatewayMock.mockRejectedValue(new Error(EXEC_APPROVAL_ALWAYS_NOT_KEPT_MESSAGE));

    const result = await handleCommands(buildOwnerParams("/approve abc always", cfg, { SenderId: "123" }));

    expect(result.reply?.text).toBe(`⚠️ ${EXEC_APPROVAL_ALWAYS_NOT_KEPT_MESSAGE}`);
  });

  it("shows only the refusal sentence when typed /approve in an app is refused", async () => {
    const cfg = {
      commands: { text: true },
    } as PlayerOneConfig;
    callGatewayMock.mockReset();
    callGatewayMock.mockRejectedValue(new Error(EXEC_APPROVAL_APP_CANNOT_APPROVE_MESSAGE));

    const result = await handleCommands(
      buildParams("/approve abc once", cfg, {
        Provider: "webchat",
        Surface: "webchat",
        GatewayClientScopes: ["operator.admin", "operator.approvals"],
        GatewayClientIsApp: true,
      }),
    );

    expect(result.reply?.text).toBe(EXEC_APPROVAL_APP_CANNOT_APPROVE_MESSAGE);
    expect(result.reply?.text).not.toContain("Failed to submit approval");
  });

  it("teaches the card's words in its usage line", async () => {
    const cfg = {
      commands: { text: true },
      channels: { whatsapp: { allowFrom: ["*"] } },
    } as PlayerOneConfig;
    const result = await handleCommands(buildOwnerParams("/approve abc", cfg));
    expect(result.reply?.text).toBe("Usage: /approve <id> once|always|no");
  });

  it("accepts Telegram command mentions for /approve", async () => {
    const cfg = createTelegramApproveCfg();
    const params = buildParams("/approve@bot abc12345 allow-once", cfg, {
      BotUsername: "bot",
      Provider: "telegram",
      Surface: "telegram",
      SenderId: "123",
    });

    callGatewayMock.mockResolvedValue({ ok: true });

    const result = await handleCommands(params);
    expect(result.shouldContinue).toBe(false);
    expect(result.reply?.text).toContain("Once: it runs this time only.");
    expect(callGatewayMock).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "exec.approval.resolve",
        params: { id: "abc12345", decision: "allow-once" },
      }),
    );
  });

  // The operator's decision of 2026-09-27: approvals are answered on Telegram
  // by default, with no execApprovals config, by the owner alone.
  it("lets the Telegram owner answer with no execApprovals config", async () => {
    // The owner is named in commands.ownerAllowFrom, the only source of owner authority (T-inside-rule, item 21): a
    // sender on the channel's allowFrom alone is not the owner. mai names its owner as telegram:<id>.
    const cfg = {
      commands: { text: true, ownerAllowFrom: ["telegram:123"] },
      channels: { telegram: { allowFrom: ["123"] } },
    } as PlayerOneConfig;
    callGatewayMock.mockReset();
    callGatewayMock.mockResolvedValue({ ok: true });

    const result = await handleCommands(
      buildParams("/approve abc12345 once", cfg, { Provider: "telegram", Surface: "telegram", SenderId: "123" }),
    );

    expect(result.shouldContinue).toBe(false);
    expect(callGatewayMock).toHaveBeenCalledWith(
      expect.objectContaining({ method: "exec.approval.resolve", params: { id: "abc12345", decision: "allow-once" } }),
    );
  });

  it("rejects unauthorized or invalid Telegram /approve variants", async () => {
    for (const testCase of [
      {
        name: "different bot mention",
        cfg: createTelegramApproveCfg(),
        commandBody: "/approve@otherbot abc12345 allow-once",
        ctx: {
          BotUsername: "bot",
          Provider: "telegram",
          Surface: "telegram",
          SenderId: "123",
        },
        setup: undefined,
        expectedText: "targets a different Telegram bot",
        expectGatewayCalls: 0,
      },
      {
        name: "unknown approval id",
        cfg: createTelegramApproveCfg(),
        commandBody: "/approve abc12345 allow-once",
        ctx: {
          Provider: "telegram",
          Surface: "telegram",
          SenderId: "123",
        },
        setup: () => callGatewayMock.mockRejectedValue(new Error("unknown or expired approval id")),
        expectedText: "unknown or expired approval id",
        expectGatewayCalls: 1,
      },
      {
        // No explicit execApprovals: only the owner answers, from their own chat.
        name: "no explicit config, a sender who is not the owner",
        cfg: createTelegramApproveCfg(null),
        commandBody: "/approve abc12345 allow-once",
        ctx: {
          Provider: "telegram",
          Surface: "telegram",
          SenderId: "123",
        },
        setup: undefined,
        expectedText: NOT_OPERATOR_REPLY,
        expectGatewayCalls: 0,
      },
      {
        name: "explicitly turned off",
        cfg: {
          commands: { text: true },
          channels: { telegram: { allowFrom: ["123"], execApprovals: { enabled: false } } },
        } as PlayerOneConfig,
        commandBody: "/approve abc12345 allow-once",
        ctx: {
          Provider: "telegram",
          Surface: "telegram",
          SenderId: "123",
        },
        setup: undefined,
        expectedText: "Telegram exec approvals are not enabled",
        expectGatewayCalls: 0,
      },
      {
        name: "non approver",
        cfg: createTelegramApproveCfg({
          enabled: true,
          approvers: ["999"],
          target: "dm",
        }),
        commandBody: "/approve abc12345 allow-once",
        ctx: {
          Provider: "telegram",
          Surface: "telegram",
          SenderId: "123",
        },
        setup: undefined,
        expectedText: "not authorized to approve",
        expectGatewayCalls: 0,
      },
    ] as const) {
      callGatewayMock.mockReset();
      testCase.setup?.();
      const params = buildParams(testCase.commandBody, testCase.cfg, testCase.ctx);

      const result = await handleCommands(params);
      expect(result.shouldContinue, testCase.name).toBe(false);
      expect(result.reply?.text, testCase.name).toContain(testCase.expectedText);
      expect(callGatewayMock, testCase.name).toHaveBeenCalledTimes(testCase.expectGatewayCalls);
    }
  });

  // Approval cards require an operator sender regardless of commands.ownerAllowFrom.
  describe("answering a card is the operator's alone (T-1207)", () => {
    const openDmCfg = (channel: "discord" | "slack") =>
      ({
        commands: { text: true },
        channels: { [channel]: { dmPolicy: "open", allowFrom: ["*"] } },
      }) as unknown as PlayerOneConfig;

    it("refuses a contact on Discord or Slack with no owner list, before any lookup, the same for any id", async () => {
      for (const channel of ["discord", "slack"] as const) {
        for (const id of ["0", "f", "abc12345", "3f2a9c1e-7b44-4d0e-9a51-2c8e6b0d4f17"]) {
          callGatewayMock.mockReset();
          callGatewayMock.mockResolvedValue({ ok: true });
          const params = buildParams(`/approve ${id} allow-once`, openDmCfg(channel), {
            Provider: channel,
            Surface: channel,
            SenderId: "contact-77",
          });
          // Command authorization alone is not enough for /approve.
          expect(params.command.isAuthorizedSender, `${channel} ${id}`).toBe(true);
          const result = await handleCommands(params);
          expect(result.shouldContinue, `${channel} ${id}`).toBe(false);
          expect(result.reply?.text, `${channel} ${id}`).toBe(NOT_OPERATOR_REPLY);
          expect(callGatewayMock, `${channel} ${id}`).not.toHaveBeenCalled();
        }
      }
    });

    it("refuses a contact's usage-only line with the same refusal", async () => {
      const result = await handleCommands(
        buildParams("/approve", openDmCfg("discord"), { Provider: "discord", Surface: "discord", SenderId: "c" }),
      );
      expect(result.reply?.text).toBe(NOT_OPERATOR_REPLY);
    });

    it("refuses a contact in a group chat", async () => {
      callGatewayMock.mockReset();
      const result = await handleCommands(
        buildParams("/approve abc12345 once", openDmCfg("slack"), {
          Provider: "slack",
          Surface: "slack",
          SenderId: "contact-77",
          ChatType: "group",
        }),
      );
      expect(result.reply?.text).toBe(NOT_OPERATOR_REPLY);
      expect(callGatewayMock).not.toHaveBeenCalled();
    });

    it("lets the operator answer on Discord from their contact card's address, with no owner list", async () => {
      readOperatorChannelConfigMock.mockReturnValue({ channels: { discord: [{ user_id: "555" }] } });
      for (const [senderId, approved] of [
        ["555", true],
        ["556", false],
      ] as const) {
        callGatewayMock.mockReset();
        callGatewayMock.mockResolvedValue({ ok: true });
        const result = await handleCommands(
          buildParams("/approve abc12345 once", openDmCfg("discord"), {
            Provider: "discord",
            Surface: "discord",
            SenderId: senderId,
          }),
        );
        expect(callGatewayMock, senderId).toHaveBeenCalledTimes(approved ? 1 : 0);
        expect(result.reply?.text, senderId).toBe(approved ? "✅ Once: it runs this time only." : NOT_OPERATOR_REPLY);
      }
    });

    it("never takes a sender whose identity was not verified as the operator's address", async () => {
      readOperatorChannelConfigMock.mockReturnValue({ channels: { discord: [{ user_id: "555" }] } });
      callGatewayMock.mockReset();
      const result = await handleCommands(
        buildParams("/approve abc12345 once", openDmCfg("discord"), {
          Provider: "discord",
          Surface: "discord",
          SenderId: "555",
          SenderIdentityUnverified: true,
        }),
      );
      expect(result.reply?.text).toBe(NOT_OPERATOR_REPLY);
      expect(callGatewayMock).not.toHaveBeenCalled();
    });

    it("keeps an explicit Telegram approver list: a named approver answers, a contact not on it is refused", async () => {
      const cfg = createTelegramApproveCfg({ enabled: true, approvers: ["123"], target: "dm" });
      for (const [senderId, approved] of [
        ["123", true],
        ["456", false],
      ] as const) {
        callGatewayMock.mockReset();
        callGatewayMock.mockResolvedValue({ ok: true });
        const result = await handleCommands(
          buildParams("/approve abc12345 once", cfg, { Provider: "telegram", Surface: "telegram", SenderId: senderId }),
        );
        expect(callGatewayMock, senderId).toHaveBeenCalledTimes(approved ? 1 : 0);
        expect(result.reply?.text, senderId).toContain(approved ? "Once: it runs this time only." : "not authorized");
      }
    });
  });

  it("enforces gateway approval scopes", async () => {
    const cfg = {
      commands: { text: true },
    } as PlayerOneConfig;
    const cases = [
      {
        scopes: ["operator.write"],
        expectedText: "requires operator.approvals",
        expectedGatewayCalls: 0,
      },
      {
        scopes: ["operator.approvals"],
        expectedText: "Once: it runs this time only.",
        expectedGatewayCalls: 1,
      },
      {
        scopes: ["operator.admin"],
        expectedText: "Once: it runs this time only.",
        expectedGatewayCalls: 1,
      },
    ] as const;
    for (const testCase of cases) {
      callGatewayMock.mockReset();
      callGatewayMock.mockResolvedValue({ ok: true });
      const params = buildParams("/approve abc allow-once", cfg, {
        Provider: "webchat",
        Surface: "webchat",
        GatewayClientScopes: [...testCase.scopes],
      });

      const result = await handleCommands(params);
      expect(result.shouldContinue, String(testCase.scopes)).toBe(false);
      expect(result.reply?.text, String(testCase.scopes)).toContain(testCase.expectedText);
      expect(callGatewayMock, String(testCase.scopes)).toHaveBeenCalledTimes(testCase.expectedGatewayCalls);
      if (testCase.expectedGatewayCalls > 0) {
        expect(callGatewayMock, String(testCase.scopes)).toHaveBeenLastCalledWith(
          expect.objectContaining({
            method: "exec.approval.resolve",
            params: { id: "abc", decision: "allow-once" },
          }),
        );
      }
    }
  });
});

describe("/compact command", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns null when command is not /compact", async () => {
    const cfg = {
      commands: { text: true },
      channels: { whatsapp: { allowFrom: ["*"] } },
    } as PlayerOneConfig;
    const params = buildParams("/status", cfg);

    const result = await handleCompactCommand(
      {
        ...params,
      },
      true,
    );

    expect(result).toBeNull();
    expect(vi.mocked(compactEmbeddedPiSession)).not.toHaveBeenCalled();
  });

  it("rejects unauthorized /compact commands", async () => {
    const cfg = {
      commands: { text: true },
      channels: { whatsapp: { allowFrom: ["*"] } },
    } as PlayerOneConfig;
    const params = buildParams("/compact", cfg);

    const result = await handleCompactCommand(
      {
        ...params,
        command: {
          ...params.command,
          isAuthorizedSender: false,
          senderId: "unauthorized",
        },
      },
      true,
    );

    expect(result).toEqual({ shouldContinue: false });
    expect(vi.mocked(compactEmbeddedPiSession)).not.toHaveBeenCalled();
  });

  it("routes manual compaction with explicit trigger and context metadata", async () => {
    const cfg = {
      commands: { text: true },
      channels: { whatsapp: { allowFrom: ["*"] } },
      session: { store: "/tmp/player-one-session-store.json" },
    } as PlayerOneConfig;
    const params = buildParams("/compact: focus on decisions", cfg, {
      From: "+15550001",
      To: "+15550002",
    });
    const agentDir = "/tmp/player-one-agent-compact";
    vi.mocked(compactEmbeddedPiSession).mockResolvedValueOnce({
      ok: true,
      compacted: false,
    });

    const result = await handleCompactCommand(
      {
        ...params,
        agentDir,
        sessionEntry: {
          sessionId: "session-1",
          updatedAt: Date.now(),
          groupId: "group-1",
          groupChannel: "#general",
          space: "workspace-1",
          spawnedBy: "agent:main:parent",
          totalTokens: 12345,
        },
      },
      true,
    );

    expect(result).toEqual({ shouldContinue: false });
    expect(vi.mocked(compactEmbeddedPiSession)).toHaveBeenCalledOnce();
    expect(vi.mocked(compactEmbeddedPiSession)).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "session-1",
        sessionKey: "agent:main:main",
        allowGatewaySubagentBinding: true,
        trigger: "manual",
        customInstructions: "focus on decisions",
        messageChannel: "whatsapp",
        groupId: "group-1",
        groupChannel: "#general",
        groupSpace: "workspace-1",
        spawnedBy: "agent:main:parent",
        agentDir,
      }),
    );
  });

  // The visible thread shows the outcome on the episode itself and the
  // completed entry carries the model's instruction to continue, so the
  // command injects no "Compacted (a -> b) • Context ..." line and no copy of
  // it into the next prompt (operator ruling 2026-09-16). Only a real failure
  // answers with a sentence.
  function compactParams(cfg: PlayerOneConfig, ctx?: Partial<MsgContext>) {
    const params = buildParams("/compact", cfg, ctx);
    return {
      ...params,
      sessionEntry: { sessionId: "session-1", updatedAt: Date.now(), totalTokens: 12345, contextTokens: 200_000 },
    };
  }

  const compactCfg = {
    commands: { text: true },
    channels: { whatsapp: { allowFrom: ["*"] } },
    session: { store: "/tmp/player-one-session-store.json" },
  } as PlayerOneConfig;

  it("answers nothing visible when the compaction ran", async () => {
    vi.mocked(compactEmbeddedPiSession).mockResolvedValueOnce({
      ok: true,
      compacted: true,
      result: { summary: "s", firstKeptEntryId: "e", tokensBefore: 619_000, tokensAfter: 6_600 },
    });

    const result = await handleCompactCommand(compactParams(compactCfg), true);

    expect(result).toEqual({ shouldContinue: false });
    expect(vi.mocked(enqueueSystemEvent)).not.toHaveBeenCalled();
    // The count and the token figures still land on the session row.
    expect(vi.mocked(incrementCompactionCount)).toHaveBeenCalledWith(expect.objectContaining({ tokensAfter: 6_600 }));
  });

  it("answers nothing visible on a benign skip", async () => {
    vi.mocked(compactEmbeddedPiSession).mockResolvedValueOnce({
      ok: false,
      compacted: false,
      reason: "Nothing to compact (session too small)",
    });

    const result = await handleCompactCommand(compactParams(compactCfg), true);

    expect(result).toEqual({ shouldContinue: false });
    expect(vi.mocked(enqueueSystemEvent)).not.toHaveBeenCalled();
    expect(vi.mocked(incrementCompactionCount)).not.toHaveBeenCalled();
  });

  it("answers nothing visible when the compactor declines, since its own entry words the refusal", async () => {
    vi.mocked(compactEmbeddedPiSession).mockResolvedValueOnce({
      ok: true,
      compacted: false,
      reason: "base_prompt_exceeds_model_window",
    });

    const result = await handleCompactCommand(compactParams(compactCfg), true);

    expect(result).toEqual({ shouldContinue: false });
    expect(vi.mocked(incrementCompactionCount)).not.toHaveBeenCalled();
  });

  it("answers one plain sentence on a real failure, with no context figure", async () => {
    vi.mocked(compactEmbeddedPiSession).mockResolvedValueOnce({
      ok: false,
      compacted: false,
      reason: "provider unavailable",
    });

    const result = await handleCompactCommand(compactParams(compactCfg, { SessionOwnerAuthority: true }), true);

    expect(result?.shouldContinue).toBe(false);
    const text = result?.reply?.text ?? "";
    expect(text).toContain("Compaction failed");
    expect(text).toContain("provider unavailable");
    expect(text).not.toContain("•");
    expect(text).not.toContain("Context");
    expect(text).not.toContain("200k");
    expect(vi.mocked(enqueueSystemEvent)).not.toHaveBeenCalled();
  });

  it("answers an outside contact with one fixed sentence on a real failure, and gives the owner's card the reason", async () => {
    recordCardMock.mockClear();
    vi.mocked(compactEmbeddedPiSession).mockResolvedValueOnce({
      ok: false,
      compacted: false,
      reason: "provider unavailable",
    });

    const result = await handleCompactCommand(compactParams(compactCfg), true);

    expect(result).toEqual({ shouldContinue: false, reply: { text: CONTACT_FAILURE_TEXT } });
    expect(recordCardMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ cardOnly: true, rawError: expect.stringContaining("provider unavailable") }),
    );
  });

  it("answers an outside contact with one fixed sentence when session id or pinned extension is missing", async () => {
    recordCardMock.mockClear();
    const noSession = { ...compactParams(compactCfg), sessionEntry: undefined };
    expect(await handleCompactCommand(noSession, true)).toEqual({
      shouldContinue: false,
      reply: { text: CONTACT_FAILURE_TEXT },
    });

    const missingPin = compactParams(compactCfg);
    missingPin.missingExtensionPin = {
      profileId: "openai-codex:default",
      credential: {
        type: "api_key",
        provider: "openai-codex",
        key: "test-key-0123456789", // secret-scan-ok: test fixture
      },
    };
    expect(await handleCompactCommand(missingPin, true)).toEqual({
      shouldContinue: false,
      reply: { text: CONTACT_FAILURE_TEXT },
    });
    expect(recordCardMock).toHaveBeenCalledTimes(2);
  });

  // `/compact` asks the compaction service (agents/compaction-request.ts): a
  // running turn is no longer stopped, and with none the cache-reusing call
  // makes the compaction (session-compaction-strategies task 3.2).
  it("joins a running turn at its next seam instead of stopping it", async () => {
    const offered: string[] = [];
    const unregister = registerRunAgentCompaction(["agent:main:main"], (cause) => {
      offered.push(cause);
      return { accepted: true };
    });
    try {
      const result = await handleCompactCommand(compactParams(compactCfg), true);

      expect(result).toEqual({ shouldContinue: false });
      expect(offered).toEqual(["user_requested"]);
      expect(vi.mocked(abortEmbeddedPiRun)).not.toHaveBeenCalled();
      expect(vi.mocked(compactEmbeddedPiSession)).not.toHaveBeenCalled();
      expect(vi.mocked(runEmbeddedPiAgent)).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
  });

  it("with no turn running, starts a run that only compacts from the session's last turn", async () => {
    recordSessionLastTurn({
      sessionId: "session-1",
      sessionKey: "agent:main:main",
      sessionFile: "/tmp/player-one-compact-session-1.jsonl",
      workspaceDir: "/tmp/player-one-compact-workspace",
      provider: "anthropic",
      model: "claude-test",
      prompt: "the last message",
      timeoutMs: 60_000,
      runId: "last-turn",
    });
    vi.mocked(runEmbeddedPiAgent).mockResolvedValueOnce({
      meta: { durationMs: 1 },
      compactOnly: { compacted: true, tokensAfter: 4_200 },
    });
    try {
      const result = await handleCompactCommand(compactParams(compactCfg), true);

      expect(result).toEqual({ shouldContinue: false });
      expect(vi.mocked(runEmbeddedPiAgent)).toHaveBeenCalledOnce();
      const run = vi.mocked(runEmbeddedPiAgent).mock.calls[0]?.[0];
      expect(run).toMatchObject({
        sessionId: "session-1",
        sessionKey: "agent:main:main",
        provider: "anthropic",
        model: "claude-test",
        prompt: "",
        compactOnly: { requestSource: "user" },
      });
      expect(run?.compactOnly?.operationId).toMatch(/^cmp-/u);
      expect(vi.mocked(compactEmbeddedPiSession)).not.toHaveBeenCalled();
      expect(vi.mocked(incrementCompactionCount)).toHaveBeenCalledWith(expect.objectContaining({ tokensAfter: 4_200 }));
    } finally {
      resetSessionLastTurnsForTests();
    }
  });
});

describe("abort trigger command", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("rejects unauthorized natural-language abort triggers", async () => {
    const cfg = {
      commands: { text: true },
      channels: { whatsapp: { allowFrom: ["*"] } },
    } as PlayerOneConfig;
    const params = buildParams("stop", cfg);
    const sessionEntry: SessionEntry = {
      sessionId: "session-1",
      updatedAt: Date.now(),
      abortedLastRun: false,
    };
    const sessionStore: Record<string, SessionEntry> = {
      [params.sessionKey]: sessionEntry,
    };

    const result = await handleCommands({
      ...params,
      sessionEntry,
      sessionStore,
      command: {
        ...params.command,
        isAuthorizedSender: false,
        senderId: "unauthorized",
      },
    });

    expect(result).toEqual({ shouldContinue: false });
    expect(sessionStore[params.sessionKey]?.abortedLastRun).toBe(false);
    expect(vi.mocked(abortEmbeddedPiRun)).not.toHaveBeenCalled();
  });
});

describe("buildCommandsPaginationKeyboard", () => {
  it("adds agent id to callback data when provided", () => {
    const keyboard = buildCommandsPaginationKeyboard(2, 3, "agent-main");
    expect(keyboard[0]).toEqual([
      { text: "◀ Prev", callback_data: "commands_page_1:agent-main" },
      { text: "2/3", callback_data: "commands_page_noop:agent-main" },
      { text: "Next ▶", callback_data: "commands_page_3:agent-main" },
    ]);
  });
});

describe("parseConfigCommand", () => {
  it("parses config/debug command actions and JSON payloads", () => {
    const cases: Array<{
      parse: (input: string) => unknown;
      input: string;
      expected: unknown;
    }> = [
      {
        parse: parseConfigCommand,
        input: "/config",
        expected: { action: "show" },
      },
      {
        parse: parseConfigCommand,
        input: "/config show",
        expected: { action: "show", path: undefined },
      },
      {
        parse: parseConfigCommand,
        input: "/config show foo.bar",
        expected: { action: "show", path: "foo.bar" },
      },
      {
        parse: parseConfigCommand,
        input: "/config get foo.bar",
        expected: { action: "show", path: "foo.bar" },
      },
      {
        parse: parseConfigCommand,
        input: "/config unset foo.bar",
        expected: { action: "unset", path: "foo.bar" },
      },
      {
        parse: parseConfigCommand,
        input: '/config set foo={"a":1}',
        expected: { action: "set", path: "foo", value: { a: 1 } },
      },
      {
        parse: parseDebugCommand,
        input: "/debug",
        expected: { action: "show" },
      },
      {
        parse: parseDebugCommand,
        input: "/debug show",
        expected: { action: "show" },
      },
      {
        parse: parseDebugCommand,
        input: "/debug reset",
        expected: { action: "reset" },
      },
      {
        parse: parseDebugCommand,
        input: "/debug unset foo.bar",
        expected: { action: "unset", path: "foo.bar" },
      },
      {
        parse: parseDebugCommand,
        input: '/debug set foo={"a":1}',
        expected: { action: "set", path: "foo", value: { a: 1 } },
      },
    ];

    for (const testCase of cases) {
      expect(testCase.parse(testCase.input)).toEqual(testCase.expected);
    }
  });
});

describe("extractMessageText", () => {
  it("preserves user markers and sanitizes assistant markers", () => {
    const cases = [
      {
        message: { role: "user", content: "Here [Tool Call: foo (ID: 1)] ok" },
        expectedText: "Here [Tool Call: foo (ID: 1)] ok",
      },
      {
        message: {
          role: "assistant",
          content: "Here [Tool Call: foo (ID: 1)] ok",
        },
        expectedText: "Here ok",
      },
    ] as const;

    for (const testCase of cases) {
      const result = extractMessageText(testCase.message);
      expect(result?.text).toBe(testCase.expectedText);
    }
  });
});

describe("handleCommands owner gating for privileged show commands", () => {
  it("enforces owner gating for /config show and /debug show", async () => {
    const cases = [
      {
        name: "/config show blocks authorized non-owner senders",
        build: () => {
          const params = buildParams("/config show", {
            commands: { config: true, text: true },
            channels: { whatsapp: { allowFrom: ["*"] } },
          } as PlayerOneConfig);
          params.command.senderIsOwner = false;
          return params;
        },
        assert: (result: Awaited<ReturnType<typeof handleCommands>>) => {
          expect(result.shouldContinue).toBe(false);
          expect(result.reply).toBeUndefined();
        },
      },
      {
        name: "/config show stays available for owners",
        build: () => {
          readConfigFileSnapshotMock.mockResolvedValueOnce({
            valid: true,
            parsed: { messages: { ackReaction: ":)" } },
          });
          const params = buildParams("/config show messages.ackReaction", {
            commands: { config: true, text: true },
            channels: { whatsapp: { allowFrom: ["*"] } },
          } as PlayerOneConfig);
          params.command.senderIsOwner = true;
          return params;
        },
        assert: (result: Awaited<ReturnType<typeof handleCommands>>) => {
          expect(result.shouldContinue).toBe(false);
          expect(result.reply?.text).toContain("Config messages.ackReaction");
        },
      },
      {
        name: "/debug show blocks authorized non-owner senders",
        build: () => {
          const params = buildParams("/debug show", {
            commands: { debug: true, text: true },
            channels: { whatsapp: { allowFrom: ["*"] } },
          } as PlayerOneConfig);
          params.command.senderIsOwner = false;
          return params;
        },
        assert: (result: Awaited<ReturnType<typeof handleCommands>>) => {
          expect(result.shouldContinue).toBe(false);
          expect(result.reply).toBeUndefined();
        },
      },
      {
        name: "/debug show stays available for owners",
        build: () => {
          const params = buildParams("/debug show", {
            commands: { debug: true, text: true },
            channels: { whatsapp: { allowFrom: ["*"] } },
          } as PlayerOneConfig);
          params.command.senderIsOwner = true;
          return params;
        },
        assert: (result: Awaited<ReturnType<typeof handleCommands>>) => {
          expect(result.shouldContinue).toBe(false);
          expect(result.reply?.text).toContain("Debug overrides");
        },
      },
    ] as const;

    for (const testCase of cases) {
      const result = await handleCommands(testCase.build());
      testCase.assert(result);
    }
  });

  it("returns an explicit unauthorized reply for native privileged commands", async () => {
    const configParams = buildParams(
      "/config show",
      {
        commands: { config: true, text: true },
        channels: { discord: { dm: { enabled: true, policy: "open" } } },
      } as PlayerOneConfig,
      {
        Provider: "discord",
        Surface: "discord",
        CommandSource: "native",
      },
    );
    configParams.command.senderIsOwner = false;

    const configResult = await handleCommands(configParams);
    expect(configResult).toEqual({
      shouldContinue: false,
      reply: { text: "You are not authorized to use this command." },
    });

    const pluginParams = buildParams(
      "/plugins list",
      {
        commands: { plugins: true, text: true },
        channels: { discord: { dm: { enabled: true, policy: "open" } } },
      } as PlayerOneConfig,
      {
        Provider: "discord",
        Surface: "discord",
        CommandSource: "native",
      },
    );
    pluginParams.command.senderIsOwner = false;

    const pluginResult = await handleCommands(pluginParams);
    expect(pluginResult).toEqual({
      shouldContinue: false,
      reply: { text: "You are not authorized to use this command." },
    });
  });
});

describe("handleCommands /config configWrites gating", () => {
  it("blocks disallowed /config set writes", async () => {
    const cases = [
      {
        name: "channel config writes disabled",
        params: (() => {
          const params = buildParams('/config set messages.ackReaction=":)"', {
            commands: { config: true, text: true },
            channels: { whatsapp: { allowFrom: ["*"], configWrites: false } },
          } as PlayerOneConfig);
          params.command.senderIsOwner = true;
          return params;
        })(),
        expectedText: "Config writes are disabled",
      },
      {
        name: "target account disables writes",
        params: (() => {
          const params = buildPolicyParams(
            "/config set channels.telegram.accounts.work.enabled=false",
            {
              commands: { config: true, text: true },
              channels: {
                telegram: {
                  configWrites: true,
                  accounts: {
                    work: { configWrites: false, enabled: true },
                  },
                },
              },
            } as PlayerOneConfig,
            {
              AccountId: "default",
              Provider: "telegram",
              Surface: "telegram",
            },
          );
          params.command.senderIsOwner = true;
          return params;
        })(),
        expectedText: "channels.telegram.accounts.work.configWrites=true",
      },
      {
        name: "ambiguous channel-root write",
        params: (() => {
          const params = buildPolicyParams(
            '/config set channels.telegram={"enabled":false}',
            {
              commands: { config: true, text: true },
              channels: { telegram: { configWrites: true } },
            } as PlayerOneConfig,
            {
              Provider: "telegram",
              Surface: "telegram",
            },
          );
          params.command.senderIsOwner = true;
          return params;
        })(),
        expectedText: "cannot replace channels, channel roots, or accounts collections",
      },
    ] as const;

    for (const testCase of cases) {
      const previousWriteCount = writeConfigFileMock.mock.calls.length;
      const result = await handleCommands(testCase.params);
      expect(result.shouldContinue, testCase.name).toBe(false);
      expect(result.reply?.text, testCase.name).toContain(testCase.expectedText);
      expect(writeConfigFileMock.mock.calls.length, testCase.name).toBe(previousWriteCount);
    }
  });

  it("enforces gateway client permissions for /config commands", async () => {
    const baseCfg = {
      commands: { config: true, text: true },
    } as PlayerOneConfig;
    const cases = [
      {
        name: "blocks /config set from gateway clients without operator.admin",
        run: async () => {
          const params = buildParams('/config set messages.ackReaction=":)"', baseCfg, {
            Provider: INTERNAL_MESSAGE_CHANNEL,
            Surface: INTERNAL_MESSAGE_CHANNEL,
            GatewayClientScopes: ["operator.write"],
          });
          params.command.channel = INTERNAL_MESSAGE_CHANNEL;
          params.command.senderIsOwner = true;
          const result = await handleCommands(params);
          expect(result.shouldContinue).toBe(false);
          expect(result.reply?.text).toContain("requires operator.admin");
        },
      },
      {
        name: "keeps /config show available to gateway operator.write clients",
        run: async () => {
          readConfigFileSnapshotMock.mockResolvedValueOnce({
            valid: true,
            parsed: { messages: { ackReaction: ":)" } },
          });
          const params = buildParams("/config show messages.ackReaction", baseCfg, {
            Provider: INTERNAL_MESSAGE_CHANNEL,
            Surface: INTERNAL_MESSAGE_CHANNEL,
            GatewayClientScopes: ["operator.write"],
          });
          params.command.channel = INTERNAL_MESSAGE_CHANNEL;
          params.command.senderIsOwner = false;
          const result = await handleCommands(params);
          expect(result.shouldContinue).toBe(false);
          expect(result.reply?.text).toContain("Config messages.ackReaction");
        },
      },
      {
        name: "keeps /config set working for gateway operator.admin clients",
        run: async () => {
          await withTempConfigPath({ messages: { ackReaction: ":)" } }, async (configPath) => {
            readConfigFileSnapshotMock.mockResolvedValueOnce({
              valid: true,
              parsed: { messages: { ackReaction: ":)" } },
            });
            validateConfigObjectWithPluginsMock.mockImplementation((config: unknown) => ({
              ok: true,
              config,
            }));
            const params = buildParams('/config set messages.ackReaction=":D"', baseCfg, {
              Provider: INTERNAL_MESSAGE_CHANNEL,
              Surface: INTERNAL_MESSAGE_CHANNEL,
              GatewayClientScopes: ["operator.write", "operator.admin"],
            });
            params.command.channel = INTERNAL_MESSAGE_CHANNEL;
            params.command.senderIsOwner = true;
            const result = await handleCommands(params);
            expect(result.shouldContinue).toBe(false);
            expect(result.reply?.text).toContain("Config updated");
            const written = await readJsonFile<PlayerOneConfig>(configPath);
            expect(written.messages?.ackReaction).toBe(":D");
          });
        },
      },
      {
        name: "keeps /config set working for gateway operator.admin on protected account paths",
        run: async () => {
          const initialConfig = {
            channels: {
              telegram: {
                accounts: {
                  work: { enabled: true, configWrites: false },
                },
              },
            },
          };
          await withTempConfigPath(initialConfig, async (configPath) => {
            readConfigFileSnapshotMock.mockResolvedValueOnce({
              valid: true,
              parsed: structuredClone(initialConfig),
            });
            validateConfigObjectWithPluginsMock.mockImplementation((config: unknown) => ({
              ok: true,
              config,
            }));
            const params = buildParams(
              "/config set channels.telegram.accounts.work.enabled=false",
              {
                commands: { config: true, text: true },
                channels: {
                  telegram: {
                    accounts: {
                      work: { enabled: true, configWrites: false },
                    },
                  },
                },
              } as PlayerOneConfig,
              {
                Provider: INTERNAL_MESSAGE_CHANNEL,
                Surface: INTERNAL_MESSAGE_CHANNEL,
                GatewayClientScopes: ["operator.write", "operator.admin"],
              },
            );
            params.command.channel = INTERNAL_MESSAGE_CHANNEL;
            params.command.senderIsOwner = true;
            const result = await handleCommands(params);
            expect(result.shouldContinue).toBe(false);
            expect(result.reply?.text).toContain("Config updated");
            const written = await readJsonFile<PlayerOneConfig>(configPath);
            expect(written.channels?.telegram?.accounts?.work?.enabled).toBe(false);
          });
        },
      },
    ] as const;

    for (const testCase of cases) {
      await testCase.run();
    }
  });
});

describe("handleCommands bash alias", () => {
  it("routes !poll and !stop through the /bash handler", async () => {
    const cfg = {
      commands: { bash: true, text: true },
      whatsapp: { allowFrom: ["*"] },
    } as PlayerOneConfig;
    for (const aliasCommand of ["!poll", "!stop"]) {
      resetBashChatCommandForTests();
      const params = buildParams(aliasCommand, cfg);
      params.command.senderIsOwner = true;
      const result = await handleCommands(params);
      expect(result.shouldContinue).toBe(false);
      expect(result.reply?.text).toContain("No active bash job");
    }
  });
});

function buildPolicyParams(
  commandBody: string,
  cfg: PlayerOneConfig,
  ctxOverrides?: Partial<MsgContext>,
): HandleCommandsParams {
  const ctx = {
    Body: commandBody,
    CommandBody: commandBody,
    CommandSource: "text",
    CommandAuthorized: true,
    Provider: "telegram",
    Surface: "telegram",
    ...ctxOverrides,
  } as MsgContext;

  const command = buildCommandContext({
    ctx,
    cfg,
    isGroup: false,
    triggerBodyNormalized: commandBody.trim(),
    commandAuthorized: true,
  });

  const params: HandleCommandsParams = {
    ctx,
    cfg,
    command,
    directives: parseInlineDirectives(commandBody),
    elevated: { enabled: true, allowed: true, failures: [] },
    sessionKey: "agent:main:main",
    workspaceDir: "/tmp",
    defaultGroupActivation: () => "mention",
    resolvedVerboseLevel: "off",
    resolvedReasoningLevel: "off",
    resolveDefaultThinkingLevel: async () => undefined,
    provider: "telegram",
    model: "test-model",
    contextTokens: 0,
    isGroup: false,
  };
  return params;
}

describe("handleCommands /allowlist", () => {
  const buildAllowlistParams = (commandBody: string, cfg: PlayerOneConfig, ctxOverrides?: Partial<MsgContext>) => {
    const params = buildPolicyParams(commandBody, cfg, ctxOverrides);
    params.command.senderIsOwner = true;
    return params;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    setDefaultChannelPluginRegistryForTests();
  });

  it("lists config + store allowFrom entries", async () => {
    readChannelAllowFromStoreMock.mockResolvedValueOnce(["456"]);

    const cfg = {
      commands: { text: true },
      channels: { telegram: { allowFrom: ["123", "@Alice"] } },
    } as PlayerOneConfig;
    const params = buildAllowlistParams("/allowlist list dm", cfg);
    const result = await handleCommands(params);

    expect(result.shouldContinue).toBe(false);
    expect(result.reply?.text).toContain("Channel: telegram");
    expect(result.reply?.text).toContain("DM allowFrom (config): 123, @alice");
    expect(result.reply?.text).toContain("Paired allowFrom (store): 456");
  });

  it("adds allowlist entries to config and pairing stores", async () => {
    validateConfigObjectWithPluginsMock.mockImplementation((config: unknown) => ({
      ok: true,
      config,
    }));
    const cases = [
      {
        name: "default account",
        run: async () => {
          await withTempConfigPath(
            {
              channels: { telegram: { allowFrom: ["123"] } },
            },
            async (configPath) => {
              readConfigFileSnapshotMock.mockResolvedValueOnce({
                valid: true,
                parsed: {
                  channels: { telegram: { allowFrom: ["123"] } },
                },
              });
              addChannelAllowFromStoreEntryMock.mockResolvedValueOnce({
                changed: true,
                allowFrom: ["123", "789"],
              });

              const params = buildAllowlistParams("/allowlist add dm 789", {
                commands: { text: true, config: true },
                channels: { telegram: { allowFrom: ["123"] } },
              } as PlayerOneConfig);
              const result = await handleCommands(params);

              expect(result.shouldContinue).toBe(false);
              const written = await readJsonFile<PlayerOneConfig>(configPath);
              expect(written.channels?.telegram?.allowFrom, "default account").toEqual(["123", "789"]);
              expect(addChannelAllowFromStoreEntryMock, "default account").toHaveBeenCalledWith({
                channel: "telegram",
                entry: "789",
                accountId: "default",
              });
              expect(result.reply?.text, "default account").toContain("DM allowlist added");
            },
          );
        },
      },
      {
        name: "selected account scope",
        run: async () => {
          readConfigFileSnapshotMock.mockResolvedValueOnce({
            valid: true,
            parsed: {
              channels: {
                telegram: { accounts: { work: { allowFrom: ["123"] } } },
              },
            },
          });
          addChannelAllowFromStoreEntryMock.mockResolvedValueOnce({
            changed: true,
            allowFrom: ["123", "789"],
          });

          const params = buildAllowlistParams(
            "/allowlist add dm --account work 789",
            {
              commands: { text: true, config: true },
              channels: {
                telegram: { accounts: { work: { allowFrom: ["123"] } } },
              },
            } as PlayerOneConfig,
            {
              AccountId: "work",
            },
          );
          const result = await handleCommands(params);

          expect(result.shouldContinue, "selected account scope").toBe(false);
          expect(addChannelAllowFromStoreEntryMock, "selected account scope").toHaveBeenCalledWith({
            channel: "telegram",
            entry: "789",
            accountId: "work",
          });
        },
      },
    ] as const;

    for (const testCase of cases) {
      await testCase.run();
    }
  });

  it("blocks config-targeted /allowlist edits when the target account disables writes", async () => {
    const previousWriteCount = writeConfigFileMock.mock.calls.length;
    const cfg = {
      commands: { text: true, config: true },
      channels: {
        telegram: {
          configWrites: true,
          accounts: {
            work: { configWrites: false, allowFrom: ["123"] },
          },
        },
      },
    } as PlayerOneConfig;
    readConfigFileSnapshotMock.mockResolvedValueOnce({
      valid: true,
      parsed: structuredClone(cfg),
    });
    const params = buildAllowlistParams("/allowlist add dm --account work --config 789", cfg, {
      AccountId: "default",
      Provider: "telegram",
      Surface: "telegram",
    });
    const result = await handleCommands(params);

    expect(result.shouldContinue).toBe(false);
    expect(result.reply?.text).toContain("channels.telegram.accounts.work.configWrites=true");
    expect(writeConfigFileMock.mock.calls.length).toBe(previousWriteCount);
  });

  it("removes default-account entries from scoped and legacy pairing stores", async () => {
    removeChannelAllowFromStoreEntryMock
      .mockResolvedValueOnce({
        changed: true,
        allowFrom: [],
      })
      .mockResolvedValueOnce({
        changed: true,
        allowFrom: [],
      });

    const cfg = {
      commands: { text: true, config: true },
      channels: { telegram: { allowFrom: ["123"] } },
    } as PlayerOneConfig;
    const params = buildAllowlistParams("/allowlist remove dm --store 789", cfg);
    const result = await handleCommands(params);

    expect(result.shouldContinue).toBe(false);
    expect(removeChannelAllowFromStoreEntryMock).toHaveBeenNthCalledWith(1, {
      channel: "telegram",
      entry: "789",
      accountId: "default",
    });
    expect(removeChannelAllowFromStoreEntryMock).toHaveBeenNthCalledWith(2, {
      channel: "telegram",
      entry: "789",
    });
  });

  it("rejects blocked account ids and keeps Object.prototype clean", async () => {
    delete (Object.prototype as Record<string, unknown>).allowFrom;

    const cfg = {
      commands: { text: true, config: true },
      channels: { telegram: { allowFrom: ["123"] } },
    } as PlayerOneConfig;
    const params = buildAllowlistParams("/allowlist add dm --account __proto__ 789", cfg);
    const result = await handleCommands(params);

    expect(result.shouldContinue).toBe(false);
    expect(result.reply?.text).toContain("Invalid account id");
    expect((Object.prototype as Record<string, unknown>).allowFrom).toBeUndefined();
    expect(writeConfigFileMock).not.toHaveBeenCalled();
  });

  it("removes DM allowlist entries from canonical allowFrom and deletes legacy dm.allowFrom", async () => {
    const cases = [
      {
        provider: "slack",
        removeId: "U111",
        initialAllowFrom: ["U111", "U222"],
        expectedAllowFrom: ["U222"],
      },
      {
        provider: "discord",
        removeId: "111",
        initialAllowFrom: ["111", "222"],
        expectedAllowFrom: ["222"],
      },
    ] as const;
    validateConfigObjectWithPluginsMock.mockImplementation((config: unknown) => ({
      ok: true,
      config,
    }));

    for (const testCase of cases) {
      const initialConfig = {
        channels: {
          [testCase.provider]: {
            allowFrom: testCase.initialAllowFrom,
            dm: { allowFrom: testCase.initialAllowFrom },
            configWrites: true,
          },
        },
      };
      await withTempConfigPath(initialConfig, async (configPath) => {
        readConfigFileSnapshotMock.mockResolvedValueOnce({
          valid: true,
          parsed: structuredClone(initialConfig),
        });

        const cfg = {
          commands: { text: true, config: true },
          channels: {
            [testCase.provider]: {
              allowFrom: testCase.initialAllowFrom,
              dm: { allowFrom: testCase.initialAllowFrom },
              configWrites: true,
            },
          },
        } as PlayerOneConfig;

        const params = buildAllowlistParams(`/allowlist remove dm ${testCase.removeId}`, cfg, {
          Provider: testCase.provider,
          Surface: testCase.provider,
        });
        const result = await handleCommands(params);

        expect(result.shouldContinue).toBe(false);
        const written = await readJsonFile<PlayerOneConfig>(configPath);
        const channelConfig = written.channels?.[testCase.provider];
        expect(channelConfig?.allowFrom).toEqual(testCase.expectedAllowFrom);
        expect(channelConfig?.dm?.allowFrom).toBeUndefined();
        expect(result.reply?.text).toContain(`channels.${testCase.provider}.allowFrom`);
      });
    }
  });
});

describe("/models command", () => {
  const cfg = {
    commands: { text: true },
    agents: { defaults: { model: { primary: "anthropic/claude-opus-4-5" } } },
  } as unknown as PlayerOneConfig;

  it.each(["discord", "whatsapp"])("lists providers on %s (text)", async (surface) => {
    const params = buildPolicyParams("/models", cfg, {
      Provider: surface,
      Surface: surface,
    });
    const result = await handleCommands(params);
    expect(result.shouldContinue).toBe(false);
    expect(result.reply?.text).toContain("Providers:");
    expect(result.reply?.text).toContain("anthropic");
    expect(result.reply?.text).toContain("Use: `/models <provider>`");
  });

  it("rejects unauthorized /models commands", async () => {
    const params = buildPolicyParams("/models", cfg, {
      Provider: "discord",
      Surface: "discord",
    });
    const result = await handleCommands({
      ...params,
      command: {
        ...params.command,
        isAuthorizedSender: false,
        senderId: "unauthorized",
      },
    });
    expect(result).toEqual({ shouldContinue: false });
  });

  it("lists providers on telegram (buttons)", async () => {
    const params = buildPolicyParams("/models", cfg, {
      Provider: "telegram",
      Surface: "telegram",
    });
    const result = await handleCommands(params);
    expect(result.shouldContinue).toBe(false);
    expect(result.reply?.text).toBe("Select a provider:");
    const buttons = (result.reply?.channelData as { telegram?: { buttons?: unknown[][] } })?.telegram?.buttons;
    expect(buttons).toBeDefined();
    expect(buttons?.length).toBeGreaterThan(0);
  });

  it("handles provider model pagination, all mode, and unknown providers", async () => {
    const cases = [
      {
        name: "lists provider models with pagination hints",
        command: "/models anthropic",
        includes: [
          "Models (anthropic",
          "page 1/",
          "anthropic/claude-opus-4-5",
          "Switch: `/model <provider/model>`",
          "All: /models anthropic all",
        ],
        excludes: [],
      },
      {
        name: "ignores page argument when all flag is present",
        command: "/models anthropic 3 all",
        includes: ["Models (anthropic", "page 1/1", "anthropic/claude-opus-4-5"],
        excludes: ["Page out of range"],
      },
      {
        name: "errors on out-of-range pages",
        command: "/models anthropic 4",
        includes: ["Page out of range", "valid: 1-"],
        excludes: [],
      },
      {
        name: "handles unknown providers",
        command: "/models not-a-provider",
        includes: ["Unknown provider", "Available providers"],
        excludes: [],
      },
    ] as const;

    for (const testCase of cases) {
      // Use discord surface for deterministic text-based output assertions.
      const result = await handleCommands(
        buildPolicyParams(testCase.command, cfg, {
          Provider: "discord",
          Surface: "discord",
        }),
      );
      expect(result.shouldContinue, testCase.name).toBe(false);
      for (const expected of testCase.includes) {
        expect(result.reply?.text, `${testCase.name}: ${expected}`).toContain(expected);
      }
      for (const blocked of testCase.excludes ?? []) {
        expect(result.reply?.text, `${testCase.name}: !${blocked}`).not.toContain(blocked);
      }
    }
  });

  it("lists configured models outside the curated catalog", async () => {
    const customCfg = {
      commands: { text: true },
      agents: {
        defaults: {
          model: {
            primary: "localai/ultra-chat",
            fallbacks: ["anthropic/claude-opus-4-5"],
          },
          imageModel: "visionpro/studio-v1",
        },
      },
    } as unknown as PlayerOneConfig;

    // Use discord surface for text-based output tests
    const providerList = await handleCommands(buildPolicyParams("/models", customCfg, { Surface: "discord" }));
    expect(providerList.reply?.text).toContain("localai");
    expect(providerList.reply?.text).toContain("visionpro");

    const result = await handleCommands(buildPolicyParams("/models localai", customCfg, { Surface: "discord" }));
    expect(result.shouldContinue).toBe(false);
    expect(result.reply?.text).toContain("Models (localai");
    expect(result.reply?.text).toContain("localai/ultra-chat");
    expect(result.reply?.text).not.toContain("Unknown provider");
  });

  // Per-agent model choice is no longer read off `agents.list[].model`: the
  // DB-backed Model Router owns it (20cefd52c), and legacy config is migrated
  // into an `agent` rule. So the agent scoping this asserts now has to be
  // seeded as a routing rule rather than as config.
  it("threads the routed agent through /models replies", async () => {
    const { readRoutingTable, writeRoutingTable } = await import("../../agents/routing/store.js");
    const { setProvidersDbPathForTests, upsertProvider } = await import("../../agents/providers/store.js");
    const { flushRouterCaches } = await import("../../agents/routing/router.js");
    const { CURATED } = await import("../../catalog/curated-models.js");
    // Source-of-truth model id: any curated provider the mocked catalog above
    // does not list, so seeing it proves the agent rule (not the catalog) drove
    // the reply.
    const routed = CURATED.xai[0];
    const routedProvider = routed.provider;
    const providersDir = await fs.mkdtemp(path.join(os.tmpdir(), "commands-models-providers-"));
    setProvidersDbPathForTests(path.join(providersDir, "providers.db"));
    upsertProvider({ id: routedProvider, type: routedProvider, enabled: true, discovery: false }, "operator");
    const previousTable = readRoutingTable();
    writeRoutingTable({
      ...previousTable,
      rules: [
        ...(previousTable.rules ?? []),
        {
          id: "agent-support",
          when: [{ provider: "agent", value: "support" }],
          use: { models: [`${routedProvider}/${routed.id}`] },
        },
      ],
    });
    flushRouterCaches();
    try {
      // The routed provider is connected through an auth profile: the router keeps
      // only connected providers' rows, and a profile adds nothing to the /models list.
      const scopedCfg = {
        commands: { text: true },
        auth: { profiles: { [`${routedProvider}:default`]: { provider: routedProvider, mode: "api_key" } } },
      } as unknown as PlayerOneConfig;
      const params = buildPolicyParams("/models", scopedCfg, {
        Provider: "discord",
        Surface: "discord",
      });

      const routedResult = await handleCommands({
        ...params,
        agentId: "support",
        sessionKey: "agent:support:main",
      });
      expect(routedResult.reply?.text).toContain(routedProvider);

      // An agent with no rule must not inherit the routed agent's provider.
      const unroutedResult = await handleCommands({
        ...params,
        agentId: "other",
        sessionKey: "agent:other:main",
      });
      expect(unroutedResult.reply?.text).not.toContain(routedProvider);
    } finally {
      setProvidersDbPathForTests(null);
      writeRoutingTable(previousTable);
      flushRouterCaches();
      await fs.rm(providersDir, { recursive: true, force: true });
    }
  });
});

describe("handleCommands plugin commands", () => {
  it("dispatches registered plugin commands", async () => {
    clearPluginCommands();
    const result = registerPluginCommand("test-plugin", {
      name: "card",
      description: "Test card",
      handler: async () => ({ text: "from plugin" }),
    });
    expect(result.ok).toBe(true);

    const cfg = {
      commands: { text: true },
      channels: { whatsapp: { allowFrom: ["*"] } },
    } as PlayerOneConfig;
    const params = buildParams("/card", cfg);
    const commandResult = await handleCommands(params);

    expect(commandResult.shouldContinue).toBe(false);
    expect(commandResult.reply?.text).toBe("from plugin");
    clearPluginCommands();
  });
});

describe("handleCommands identity", () => {
  it("returns sender details for /whoami", async () => {
    const cfg = {
      commands: { text: true },
      channels: { whatsapp: { allowFrom: ["*"] } },
    } as PlayerOneConfig;
    const params = buildParams("/whoami", cfg, {
      SenderId: "12345",
      SenderUsername: "TestUser",
      ChatType: "direct",
    });
    const result = await handleCommands(params);
    expect(result.shouldContinue).toBe(false);
    expect(result.reply?.text).toContain("Channel: whatsapp");
    expect(result.reply?.text).toContain("User id: 12345");
    expect(result.reply?.text).toContain("Username: @TestUser");
    expect(result.reply?.text).toContain("AllowFrom: 12345");
  });
});

// There is no `/new` or `/reset` (operator ruling, 2026-09-24): neither is a
// command, so neither fires a reset hook nor answers; the turn goes on to the
// model with the words as typed.
describe("handleCommands: /new and /reset are words", () => {
  it.each(["/new", "/new take notes", "/reset", "/RESET now"])("lets %j through to the model", async (text) => {
    const params = buildParams(text, {
      commands: { text: true },
      channels: { whatsapp: { allowFrom: ["*"] } },
    } as PlayerOneConfig);
    const spy = vi.spyOn(internalHooks, "triggerInternalHook").mockResolvedValue();
    try {
      const result = await handleCommands(params);
      expect(result).toEqual({ shouldContinue: true });
      expect(spy).not.toHaveBeenCalledWith(expect.objectContaining({ type: "command", action: "new" }));
      expect(spy).not.toHaveBeenCalledWith(expect.objectContaining({ type: "command", action: "reset" }));
    } finally {
      spy.mockRestore();
    }
  });
});

describe("handleCommands context", () => {
  it("returns expected details for /context commands", async () => {
    const cfg = {
      commands: { text: true },
      channels: { whatsapp: { allowFrom: ["*"] } },
    } as PlayerOneConfig;
    const cases = [
      {
        commandBody: "/context",
        expectedText: ["/context list", "Inline shortcut"],
      },
      {
        commandBody: "/context list",
        expectedText: ["Injected workspace files:", "AGENTS.md"],
      },
      {
        commandBody: "/context detail",
        expectedText: ["Context breakdown (detailed)", "Top tools (schema size):"],
      },
    ] as const;
    for (const testCase of cases) {
      const params = buildParams(testCase.commandBody, cfg);
      params.command.senderIsOwner = true;
      const result = await handleCommands(params);
      expect(result.shouldContinue).toBe(false);
      for (const expectedText of testCase.expectedText) {
        expect(result.reply?.text).toContain(expectedText);
      }
    }
  });
});

describe("handleCommands subagents", () => {
  const buildSubagentsParams = (commandBody: string, cfg: PlayerOneConfig, ctxOverrides?: Partial<MsgContext>) => {
    const params = buildParams(commandBody, cfg, ctxOverrides);
    params.command.senderIsOwner = true;
    return params;
  };

  beforeEach(() => {
    resetSubagentRegistryForTests();
    callGatewayMock.mockClear().mockImplementation(async () => ({}));
  });

  it("lists subagents when none exist", async () => {
    const cfg = {
      commands: { text: true },
      channels: { whatsapp: { allowFrom: ["*"] } },
    } as PlayerOneConfig;
    const params = buildSubagentsParams("/subagents list", cfg);
    const result = await handleCommands(params);
    expect(result.shouldContinue).toBe(false);
    expect(result.reply?.text).toContain("active subagents:");
    expect(result.reply?.text).toContain("active subagents:\n-----\n");
    expect(result.reply?.text).toContain("recent subagents (last 30m):");
    expect(result.reply?.text).toContain("\n\nrecent subagents (last 30m):");
    expect(result.reply?.text).toContain("recent subagents (last 30m):\n-----\n");
  });

  it("truncates long subagent task text in /subagents list", async () => {
    addSubagentRunForTests({
      runId: "run-long-task",
      childSessionKey: "agent:main:subagent:long-task",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "This is a deliberately long task description used to verify that subagent list output keeps the full task text instead of appending ellipsis after a short hard cutoff.",
      cleanup: "keep",
      createdAt: 1000,
      startedAt: 1000,
    });
    const cfg = {
      commands: { text: true },
      channels: { whatsapp: { allowFrom: ["*"] } },
    } as PlayerOneConfig;
    const params = buildSubagentsParams("/subagents list", cfg);
    const result = await handleCommands(params);
    expect(result.shouldContinue).toBe(false);
    expect(result.reply?.text).toContain(
      "This is a deliberately long task description used to verify that subagent list output keeps the full task text",
    );
    expect(result.reply?.text).toContain("...");
    expect(result.reply?.text).not.toContain("after a short hard cutoff.");
  });

  it("lists subagents for the command target session for native /subagents", async () => {
    addSubagentRunForTests({
      runId: "run-target",
      childSessionKey: "agent:main:subagent:target",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "agent:main:main",
      task: "target run",
      cleanup: "keep",
      createdAt: 1000,
      startedAt: 1000,
    });
    addSubagentRunForTests({
      runId: "run-slash",
      childSessionKey: "agent:main:subagent:slash",
      requesterSessionKey: "agent:main:slack:slash:u1",
      requesterDisplayKey: "agent:main:slack:slash:u1",
      task: "slash run",
      cleanup: "keep",
      createdAt: 2000,
      startedAt: 2000,
    });
    const cfg = {
      commands: { text: true },
      channels: { whatsapp: { allowFrom: ["*"] } },
    } as PlayerOneConfig;
    const params = buildSubagentsParams("/subagents list", cfg, {
      CommandSource: "native",
      CommandTargetSessionKey: "agent:main:main",
    });
    params.sessionKey = "agent:main:slack:slash:u1";
    const result = await handleCommands(params);
    expect(result.shouldContinue).toBe(false);
    expect(result.reply?.text).toContain("active subagents:");
    expect(result.reply?.text).toContain("target run");
    expect(result.reply?.text).not.toContain("slash run");
  });

  it("keeps ended orchestrators in active list while descendants are pending", async () => {
    const now = Date.now();
    addSubagentRunForTests({
      runId: "run-orchestrator-ended",
      childSessionKey: "agent:main:subagent:orchestrator-ended",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "orchestrate child workers",
      cleanup: "keep",
      createdAt: now - 120_000,
      startedAt: now - 120_000,
      endedAt: now - 60_000,
      outcome: { status: "ok" },
    });
    addSubagentRunForTests({
      runId: "run-orchestrator-child-active",
      childSessionKey: "agent:main:subagent:orchestrator-ended:subagent:child",
      requesterSessionKey: "agent:main:subagent:orchestrator-ended",
      requesterDisplayKey: "subagent:orchestrator-ended",
      task: "child worker still running",
      cleanup: "keep",
      createdAt: now - 30_000,
      startedAt: now - 30_000,
    });

    const cfg = {
      commands: { text: true },
      channels: { whatsapp: { allowFrom: ["*"] } },
    } as PlayerOneConfig;
    const params = buildSubagentsParams("/subagents list", cfg);
    const result = await handleCommands(params);

    expect(result.shouldContinue).toBe(false);
    expect(result.reply?.text).toContain("active (waiting on 1 child)");
    expect(result.reply?.text).not.toContain("recent subagents (last 30m):\n-----\n1. orchestrate child workers");
  });

  it("formats subagent usage with io and prompt/cache breakdown", async () => {
    addSubagentRunForTests({
      runId: "run-usage",
      childSessionKey: "agent:main:subagent:usage",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "do thing",
      cleanup: "keep",
      createdAt: 1000,
      startedAt: 1000,
    });
    const storePath = path.join(testWorkspaceDir, "sessions-subagents-usage.json");
    await updateSessionStore(storePath, "test", (store) => {
      store["agent:main:subagent:usage"] = {
        sessionId: "child-session-usage",
        updatedAt: Date.now(),
        inputTokens: 12,
        outputTokens: 1000,
        totalTokens: 197000,
        model: "opencode/claude-opus-4-6",
      };
    });
    const cfg = {
      commands: { text: true },
      channels: { whatsapp: { allowFrom: ["*"] } },
      session: { store: storePath },
    } as PlayerOneConfig;
    const params = buildSubagentsParams("/subagents list", cfg);
    const result = await handleCommands(params);
    expect(result.shouldContinue).toBe(false);
    expect(result.reply?.text).toMatch(/tokens 1(\.0)?k \(in 12 \/ out 1(\.0)?k\)/);
    expect(result.reply?.text).toContain("prompt/cache 197k");
    expect(result.reply?.text).not.toContain("1k io");
  });

  it.each([
    {
      name: "omits subagent status line when none exist",
      seedRuns: () => undefined,
      verboseLevel: "on" as const,
      expectedText: [] as string[],
      unexpectedText: ["Subagents:"],
    },
    {
      name: "includes subagent count in /status when active",
      seedRuns: () => {
        addSubagentRunForTests({
          runId: "run-1",
          childSessionKey: "agent:main:subagent:abc",
          requesterSessionKey: "agent:main:main",
          requesterDisplayKey: "main",
          task: "do thing",
          cleanup: "keep",
          createdAt: 1000,
          startedAt: 1000,
        });
      },
      verboseLevel: "off" as const,
      expectedText: ["🤖 Subagents: 1 active"],
      unexpectedText: [] as string[],
    },
    {
      name: "includes subagent details in /status when verbose",
      seedRuns: () => {
        addSubagentRunForTests({
          runId: "run-1",
          childSessionKey: "agent:main:subagent:abc",
          requesterSessionKey: "agent:main:main",
          requesterDisplayKey: "main",
          task: "do thing",
          cleanup: "keep",
          createdAt: 1000,
          startedAt: 1000,
        });
        addSubagentRunForTests({
          runId: "run-2",
          childSessionKey: "agent:main:subagent:def",
          requesterSessionKey: "agent:main:main",
          requesterDisplayKey: "main",
          task: "finished task",
          cleanup: "keep",
          createdAt: 900,
          startedAt: 900,
          endedAt: 1200,
          outcome: { status: "ok" },
        });
      },
      verboseLevel: "on" as const,
      expectedText: ["🤖 Subagents: 1 active", "· 1 done"],
      unexpectedText: [] as string[],
    },
  ])("$name", async ({ seedRuns, verboseLevel, expectedText, unexpectedText }) => {
    seedRuns();
    const cfg = {
      commands: { text: true },
      channels: { whatsapp: { allowFrom: ["*"] } },
      session: { mainKey: "main", scope: "per-sender" },
    } as PlayerOneConfig;
    const params = buildParams("/status", cfg);
    if (verboseLevel === "on") {
      params.resolvedVerboseLevel = "on";
    }
    const result = await handleCommands(params);
    expect(result.shouldContinue).toBe(false);
    for (const expected of expectedText) {
      expect(result.reply?.text).toContain(expected);
    }
    for (const blocked of unexpectedText) {
      expect(result.reply?.text).not.toContain(blocked);
    }
  });

  it("returns help/usage for invalid or incomplete subagents commands", async () => {
    const cfg = {
      commands: { text: true },
      channels: { whatsapp: { allowFrom: ["*"] } },
    } as PlayerOneConfig;
    const cases = [
      { commandBody: "/subagents foo", expectedText: "/subagents" },
      { commandBody: "/subagents info", expectedText: "/subagents info" },
    ] as const;
    for (const testCase of cases) {
      const params = buildSubagentsParams(testCase.commandBody, cfg);
      const result = await handleCommands(params);
      expect(result.shouldContinue).toBe(false);
      expect(result.reply?.text).toContain(testCase.expectedText);
    }
  });

  it("returns info for a subagent", async () => {
    const now = Date.now();
    addSubagentRunForTests({
      runId: "run-1",
      childSessionKey: "agent:main:subagent:abc",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "do thing",
      cleanup: "keep",
      createdAt: now - 20_000,
      startedAt: now - 20_000,
      endedAt: now - 1_000,
      outcome: { status: "ok" },
    });
    const cfg = {
      commands: { text: true },
      channels: { whatsapp: { allowFrom: ["*"] } },
      session: { mainKey: "main", scope: "per-sender" },
    } as PlayerOneConfig;
    const params = buildSubagentsParams("/subagents info 1", cfg);
    const result = await handleCommands(params);
    expect(result.shouldContinue).toBe(false);
    expect(result.reply?.text).toContain("Subagent info");
    expect(result.reply?.text).toContain("Run: run-1");
    expect(result.reply?.text).toContain("Status: done");
  });

  it("kills subagents via /kill alias without a confirmation reply", async () => {
    addSubagentRunForTests({
      runId: "run-1",
      childSessionKey: "agent:main:subagent:abc",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "do thing",
      cleanup: "keep",
      createdAt: 1000,
      startedAt: 1000,
    });
    const cfg = {
      commands: { text: true },
      channels: { whatsapp: { allowFrom: ["*"] } },
    } as PlayerOneConfig;
    const params = buildSubagentsParams("/kill 1", cfg);
    const result = await handleCommands(params);
    expect(result.shouldContinue).toBe(false);
    expect(result.reply).toBeUndefined();
  });

  it("resolves numeric aliases in active-first display order", async () => {
    const now = Date.now();
    addSubagentRunForTests({
      runId: "run-active",
      childSessionKey: "agent:main:subagent:active",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "active task",
      cleanup: "keep",
      createdAt: now - 120_000,
      startedAt: now - 120_000,
    });
    addSubagentRunForTests({
      runId: "run-recent",
      childSessionKey: "agent:main:subagent:recent",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "recent task",
      cleanup: "keep",
      createdAt: now - 30_000,
      startedAt: now - 30_000,
      endedAt: now - 10_000,
      outcome: { status: "ok" },
    });
    const cfg = {
      commands: { text: true },
      channels: { whatsapp: { allowFrom: ["*"] } },
    } as PlayerOneConfig;
    const params = buildSubagentsParams("/kill 1", cfg);
    const result = await handleCommands(params);
    expect(result.shouldContinue).toBe(false);
    expect(result.reply).toBeUndefined();
  });

  it("sends follow-up messages to finished subagents", async () => {
    callGatewayMock.mockImplementation(async (opts: unknown) => {
      const request = opts as { method?: string; params?: { runId?: string } };
      if (request.method === "agent") {
        return { runId: "run-followup-1" };
      }
      if (request.method === "agent.wait") {
        return { status: "done" };
      }
      if (request.method === "chat.history") {
        return { messages: [] };
      }
      return {};
    });
    const now = Date.now();
    addSubagentRunForTests({
      runId: "run-1",
      childSessionKey: "agent:main:subagent:abc",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "do thing",
      cleanup: "keep",
      createdAt: now - 20_000,
      startedAt: now - 20_000,
      endedAt: now - 1_000,
      outcome: { status: "ok" },
    });
    const cfg = {
      commands: { text: true },
      channels: { whatsapp: { allowFrom: ["*"] } },
    } as PlayerOneConfig;
    const params = buildSubagentsParams("/subagents send 1 continue with follow-up details", cfg);
    const result = await handleCommands(params);
    expect(result.shouldContinue).toBe(false);
    expect(result.reply?.text).toContain("✅ Sent to");

    const agentCall = callGatewayMock.mock.calls.find((call) => (call[0] as { method?: string }).method === "agent");
    expect(agentCall?.[0]).toMatchObject({
      method: "agent",
      params: {
        lane: "subagent",
        sessionKey: "agent:main:subagent:abc",
        timeout: 0,
      },
    });

    const waitCall = callGatewayMock.mock.calls.find(
      (call) =>
        (call[0] as { method?: string; params?: { runId?: string } }).method === "agent.wait" &&
        (call[0] as { method?: string; params?: { runId?: string } }).params?.runId === "run-followup-1",
    );
    expect(waitCall).toBeDefined();
  });

  it("blocks leaf subagents from sending to explicitly-owned child sessions", async () => {
    const leafKey = "agent:main:subagent:leaf";
    const childKey = `${leafKey}:subagent:child`;
    const storePath = path.join(testWorkspaceDir, "sessions-subagents-send-scope.json");
    await updateSessionStore(storePath, "test", (store) => {
      store[leafKey] = {
        sessionId: "leaf-session",
        updatedAt: Date.now(),
        spawnedBy: "agent:main:main",
        subagentRole: "leaf",
        subagentControlScope: "none",
      };
      store[childKey] = {
        sessionId: "child-session",
        updatedAt: Date.now(),
        spawnedBy: leafKey,
        subagentRole: "leaf",
        subagentControlScope: "none",
      };
    });
    addSubagentRunForTests({
      runId: "run-child-send",
      childSessionKey: childKey,
      requesterSessionKey: leafKey,
      requesterDisplayKey: leafKey,
      task: "child follow-up target",
      cleanup: "keep",
      createdAt: Date.now() - 20_000,
      startedAt: Date.now() - 20_000,
      endedAt: Date.now() - 1_000,
      outcome: { status: "ok" },
    });
    const cfg = {
      commands: { text: true },
      channels: { whatsapp: { allowFrom: ["*"] } },
      session: { store: storePath },
    } as PlayerOneConfig;
    const params = buildSubagentsParams("/subagents send 1 continue with follow-up details", cfg);
    params.sessionKey = leafKey;

    const result = await handleCommands(params);

    expect(result.shouldContinue).toBe(false);
    expect(result.reply?.text).toContain("Leaf subagents cannot control other sessions.");
    expect(callGatewayMock).not.toHaveBeenCalled();
  });

  it("steers subagents via /steer alias", async () => {
    callGatewayMock.mockImplementation(async (opts: unknown) => {
      const request = opts as { method?: string };
      if (request.method === "agent") {
        return { runId: "run-steer-1" };
      }
      return {};
    });
    const storePath = path.join(testWorkspaceDir, "sessions-subagents-steer.json");
    await updateSessionStore(storePath, "test", (store) => {
      store["agent:main:subagent:abc"] = {
        sessionId: "child-session-steer",
        updatedAt: Date.now(),
      };
    });
    addSubagentRunForTests({
      runId: "run-1",
      childSessionKey: "agent:main:subagent:abc",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "do thing",
      cleanup: "keep",
      createdAt: 1000,
      startedAt: 1000,
    });
    const cfg = {
      commands: { text: true },
      channels: { whatsapp: { allowFrom: ["*"] } },
      session: { store: storePath },
    } as PlayerOneConfig;
    const params = buildSubagentsParams("/steer 1 check timer.ts instead", cfg);
    const result = await handleCommands(params);
    expect(result.shouldContinue).toBe(false);
    expect(result.reply?.text).toContain("steered");
    const steerWaitIndex = callGatewayMock.mock.calls.findIndex(
      (call) =>
        (call[0] as { method?: string; params?: { runId?: string } }).method === "agent.wait" &&
        (call[0] as { method?: string; params?: { runId?: string } }).params?.runId === "run-1",
    );
    expect(steerWaitIndex).toBeGreaterThanOrEqual(0);
    const steerRunIndex = callGatewayMock.mock.calls.findIndex(
      (call) => (call[0] as { method?: string }).method === "agent",
    );
    expect(steerRunIndex).toBeGreaterThan(steerWaitIndex);
    expect(callGatewayMock.mock.calls[steerWaitIndex]?.[0]).toMatchObject({
      method: "agent.wait",
      params: { runId: "run-1", timeoutMs: 5_000 },
      timeoutMs: 7_000,
    });
    expect(callGatewayMock.mock.calls[steerRunIndex]?.[0]).toMatchObject({
      method: "agent",
      params: {
        lane: "subagent",
        sessionKey: "agent:main:subagent:abc",
        sessionId: "child-session-steer",
        timeout: 0,
      },
    });
    const trackedRuns = listSubagentRunsForRequester("agent:main:main");
    expect(trackedRuns).toHaveLength(1);
    expect(trackedRuns[0].runId).toBe("run-steer-1");
    expect(trackedRuns[0].endedAt).toBeUndefined();
  });

  it("restores announce behavior when /steer replacement dispatch fails", async () => {
    callGatewayMock.mockImplementation(async (opts: unknown) => {
      const request = opts as { method?: string };
      if (request.method === "agent.wait") {
        return { status: "timeout" };
      }
      if (request.method === "agent") {
        throw new Error("dispatch failed");
      }
      return {};
    });
    addSubagentRunForTests({
      runId: "run-1",
      childSessionKey: "agent:main:subagent:abc",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "do thing",
      cleanup: "keep",
      createdAt: 1000,
      startedAt: 1000,
    });
    const cfg = {
      commands: { text: true },
      channels: { whatsapp: { allowFrom: ["*"] } },
    } as PlayerOneConfig;
    const params = buildSubagentsParams("/steer 1 check timer.ts instead", cfg);
    const result = await handleCommands(params);
    expect(result.shouldContinue).toBe(false);
    expect(result.reply?.text).toContain("send failed: dispatch failed");

    const trackedRuns = listSubagentRunsForRequester("agent:main:main");
    expect(trackedRuns).toHaveLength(1);
    expect(trackedRuns[0].runId).toBe("run-1");
    expect(trackedRuns[0].suppressAnnounceReason).toBeUndefined();
  });
});

describe("handleCommands /tts", () => {
  it("returns status for bare /tts on text command surfaces, hiding provider details outside owner DMs, and restricts /tts provider", async () => {
    const cfg = {
      commands: { text: true },
      channels: { whatsapp: { allowFrom: ["*"] } },
      messages: { tts: { prefsPath: path.join(testWorkspaceDir, "tts.json") } },
    } as PlayerOneConfig;
    const ownerParams = buildParams("/tts", cfg);
    ownerParams.command.senderIsOwner = true;
    ownerParams.command.ownerAuthoritySource = "connection";
    const ownerResult = await handleCommands(ownerParams);
    expect(ownerResult.shouldContinue).toBe(false);
    expect(ownerResult.reply?.text).toContain("TTS status");
    expect(ownerResult.reply?.text).toContain("Provider:");

    const contactParams = buildParams("/tts", cfg);
    const contactResult = await handleCommands(contactParams);
    expect(contactResult.shouldContinue).toBe(false);
    expect(contactResult.reply?.text).toContain("TTS status");
    expect(contactResult.reply?.text).toContain("State:");
    expect(contactResult.reply?.text).not.toContain("Provider:");
    expect(contactResult.reply?.text).not.toContain("Last attempt");

    const ownerInGroup = buildParams("/tts status", cfg, { ChatType: "group" });
    ownerInGroup.command.senderIsOwner = true;
    ownerInGroup.isGroup = true;
    const groupStatus = await handleCommands(ownerInGroup);
    expect(groupStatus.shouldContinue).toBe(false);
    expect(groupStatus.reply?.text).toContain("TTS status");
    expect(groupStatus.reply?.text).not.toContain("Provider:");

    const providerContact = buildParams("/tts provider", cfg);
    const providerResult = await handleCommands(providerContact);
    expect(providerResult.shouldContinue).toBe(false);
    expect(providerResult.reply?.text).toContain("Only the owner can run /tts provider here.");

    const providerGroup = buildParams("/tts provider", cfg, { ChatType: "group" });
    providerGroup.command.senderIsOwner = true;
    providerGroup.isGroup = true;
    expect(await handleCommands(providerGroup)).toEqual({ shouldContinue: false });
  });
});
