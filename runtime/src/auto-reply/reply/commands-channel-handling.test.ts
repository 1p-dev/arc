import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import { recheckAuthSingleStoreEnabled } from "../../agents/auth-profiles/paths.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../../agents/auth-profiles/store.js";
import { setDefaultChannelPluginRegistryForTests } from "../../commands/channel-test-helpers.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { saveSessionStore } from "../../config/sessions/store.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { executePluginCommand } from "../../plugins/commands.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel.js";
import { handleAcpCommand } from "./commands-acp.js";
import { handleAllowlistCommand } from "./commands-allowlist.js";
import { handleBashCommand } from "./commands-bash.js";
import { handleCommands } from "./commands-core.js";
import { buildExportSessionReply } from "./commands-export-session.js";
import {
  handleCommandsListCommand,
  handleExportSessionCommand,
  handleHelpCommand,
  handleStatusCommand,
  handleWhoamiCommand,
} from "./commands-info.js";
import { handleModelsCommand } from "./commands-models.js";
import {
  handleFastCommand,
  handleRestartCommand,
  handleSendPolicyCommand,
  handleSessionCommand,
  handleUsageCommand,
} from "./commands-session.js";
import { buildCommandTestParams } from "./commands-spawn.test-harness.js";
import { handleSubagentsCommand } from "./commands-subagents.js";
import { handleTtsCommands } from "./commands-tts.js";
import type { HandleCommandsParams } from "./commands-types.js";
import { handleDirectiveOnly } from "./directive-handling.impl.js";
import { parseInlineDirectives } from "./directive-handling.parse.js";
import { persistInlineDirectives } from "./directive-handling.persist.js";
import { canChannelSenderPickModel, canPersistInternalExecDirective } from "./directive-handling.shared.js";
import { keepBasicChannelDirectives } from "./get-reply-directives-utils.js";

vi.mock("./commands-system-prompt.js", () => ({
  resolveCommandsSystemPromptBundle: vi.fn(async () => ({
    systemPrompt: "System prompt fixture",
    tools: [],
  })),
}));

vi.mock("../../agents/model-catalog.js", () => ({
  loadModelCatalog: vi.fn(async () => [{ provider: "anthropic", id: "claude-opus-4-5", name: "Claude Opus 4.5" }]),
}));

function buildChannelParams(
  commandBody: string,
  options: {
    channel?: string;
    senderId?: string;
    isGroup?: boolean;
    cfg?: PlayerOneConfig;
    workspaceDir?: string;
    gatewayClientScopes?: string[];
  } = {},
): HandleCommandsParams {
  const channel = options.channel ?? "telegram";
  const senderId = options.senderId ?? "1001";
  const isGroup = options.isGroup ?? false;
  const cfg: PlayerOneConfig =
    options.cfg ??
    ({
      commands: { text: true },
      channels: {
        telegram: { allowFrom: ["*"] },
        discord: { dm: { enabled: true, policy: "open", allowFrom: ["*"] } },
      },
    } as PlayerOneConfig);
  const params = buildCommandTestParams(commandBody, cfg, {
    Provider: channel,
    Surface: channel,
    OriginatingChannel: channel,
    OriginatingTo: isGroup ? `${channel}:-100200300` : `${channel}:${senderId}`,
    From: isGroup ? `${channel}:group:-100200300` : `${channel}:${senderId}`,
    SenderId: senderId,
    ChatType: isGroup ? "group" : "direct",
    ...(options.gatewayClientScopes ? { GatewayClientScopes: options.gatewayClientScopes } : {}),
  });
  params.isGroup = isGroup;
  if (options.workspaceDir) {
    params.workspaceDir = options.workspaceDir;
  }
  return params;
}

describe("channel command handling", () => {
  beforeEach(() => {
    setDefaultChannelPluginRegistryForTests();
  });

  it("handles /restart across messaging and internal channels", async () => {
    const dmParams = buildChannelParams("/restart", {
      cfg: {
        commands: { text: true, restart: false },
        channels: { telegram: { allowFrom: ["*"] } },
      } as PlayerOneConfig,
    });
    const dmResult = await handleRestartCommand(dmParams, true);
    expect(dmResult?.shouldContinue).toBe(false);
    expect(dmResult?.reply?.text).toBe(
      'Only the owner can run /restart here. If that\'s you, run it in the web app. To use it here, first send /whoami in every chat app you use with Arc, then ask your main agent in the web app to add each one, like "telegram:<your id>", to commands.ownerAllowFrom. From then on, owner commands in chat apps work only for the people on that list.',
    );
    expect(dmResult?.reply?.text).not.toContain("\n");

    const slackParams = buildChannelParams("/restart", {
      channel: "slack",
      cfg: {
        commands: { text: true, restart: false },
      } as PlayerOneConfig,
    });
    const slackResult = await handleRestartCommand(slackParams, true);
    expect(slackResult?.reply?.text).toBe(
      'Only the owner can run /restart here. If that\'s you, run it in the web app. To use it here, first mention this bot with /whoami in Slack (like @Arc /whoami), and send /whoami in any other chat app you use with Arc, then ask your main agent in the web app to add each one, like "slack:<your id>", to commands.ownerAllowFrom. From then on, owner commands in chat apps work only for the people on that list.',
    );

    const emailParams = buildChannelParams("/restart", {
      channel: "email",
      cfg: {
        commands: { text: true, restart: false },
      } as PlayerOneConfig,
    });
    emailParams.command.isAuthorizedSender = true;
    const emailResult = await handleRestartCommand(emailParams, true);
    expect(emailResult?.reply?.text).toBe("Only the owner can run /restart here. Open the web app to run it.");

    const ircParams = buildChannelParams("/restart", {
      channel: "irc",
      cfg: {
        commands: { text: true, restart: false, ownerAllowFrom: ["irc:1001"] },
        channels: { irc: { allowFrom: ["1001"] } },
      } as PlayerOneConfig,
    });
    ircParams.command.isAuthorizedSender = true;
    const ircResult = await handleRestartCommand(ircParams, true);
    expect(ircResult?.reply?.text).toBe("Only the owner can run /restart here. Open the web app to run it.");

    const allowFromGrantParams = buildChannelParams("/restart", {
      cfg: {
        commands: { text: true, restart: false, allowFrom: { telegram: ["1001"] } },
        channels: { telegram: { allowFrom: ["1001"] } },
      } as PlayerOneConfig,
    });
    const grantResult = await handleRestartCommand(allowFromGrantParams, true);
    expect(grantResult?.reply?.text).toContain("Only the owner can run /restart here.");

    const groupParams = buildChannelParams("/restart", {
      isGroup: true,
      cfg: {
        commands: { text: true, restart: false },
        channels: { telegram: { allowFrom: ["*"] } },
      } as PlayerOneConfig,
    });
    const groupResult = await handleRestartCommand(groupParams, true);
    expect(groupResult).toEqual({ shouldContinue: false });

    const ownerParams = buildChannelParams("/restart", {
      cfg: {
        commands: { text: true, restart: false, ownerAllowFrom: ["telegram:1001"] },
        channels: { telegram: { allowFrom: ["1001"] } },
      } as PlayerOneConfig,
    });
    const ownerResult = await handleRestartCommand(ownerParams, true);
    expect(ownerResult?.reply?.text).toContain("/restart is disabled");

    const webParams = buildChannelParams("/restart", {
      channel: INTERNAL_MESSAGE_CHANNEL,
      gatewayClientScopes: ["operator.admin"],
      cfg: { commands: { text: true, restart: false } } as PlayerOneConfig,
    });
    const webResult = await handleRestartCommand(webParams, true);
    expect(webResult?.reply?.text).toContain("/restart is disabled");
  });

  it("handles /allowlist commands across direct and group chats", async () => {
    for (const cmd of ["/allowlist list", "/allowlist add dm 9999", "/allowlist remove dm 9999"]) {
      const dmResult = await handleAllowlistCommand(buildChannelParams(cmd), true);
      expect(dmResult?.shouldContinue).toBe(false);
      expect(dmResult?.reply?.text).toContain("Only the owner can run /allowlist here.");

      const grantResult = await handleAllowlistCommand(
        buildChannelParams(cmd, {
          cfg: {
            commands: { text: true, config: true, allowFrom: { telegram: ["1001"] } },
            channels: { telegram: { allowFrom: ["1001"] } },
          } as PlayerOneConfig,
        }),
        true,
      );
      expect(grantResult?.reply?.text).toContain("Only the owner can run /allowlist here.");

      const groupResult = await handleAllowlistCommand(buildChannelParams(cmd, { isGroup: true }), true);
      expect(groupResult).toEqual({ shouldContinue: false });
    }
  });

  it("handles /subagents commands and aliases across direct and group chats", async () => {
    for (const [cmd, expectedLabel] of [
      ["/subagents list", "/subagents"],
      ["/focus main", "/focus"],
      ["/subagents focus main", "/focus"],
      ["/unfocus", "/unfocus"],
      ["/subagents unfocus", "/unfocus"],
      ["/kill all", "/kill"],
      ["/steer 1 check", "/steer"],
      ["/tell 1 check", "/steer"],
      ["/agents", "/agents"],
    ] as const) {
      const dmResult = await handleSubagentsCommand(buildChannelParams(cmd), true);
      expect(dmResult?.shouldContinue).toBe(false);
      expect(dmResult?.reply?.text).toContain(`Only the owner can run ${expectedLabel} here.`);
      if (expectedLabel === "/focus" || expectedLabel === "/unfocus") {
        expect(dmResult?.reply?.text).toBe(
          `Only the owner can run ${expectedLabel} here. If that's you, first send /whoami in every chat app you use with Arc, then ask your main agent in the web app to add each one, like "telegram:<your id>", to commands.ownerAllowFrom. From then on, owner commands in chat apps work only for the people on that list.`,
        );
        expect(dmResult?.reply?.text).not.toContain("run it in the web app.");
      } else {
        expect(dmResult?.reply?.text).toContain("run it in the web app.");
      }

      const grantResult = await handleSubagentsCommand(
        buildChannelParams(cmd, {
          cfg: {
            commands: { text: true, allowFrom: { telegram: ["1001"] } },
            channels: { telegram: { allowFrom: ["1001"] } },
          } as PlayerOneConfig,
        }),
        true,
      );
      expect(grantResult?.reply?.text).toContain(`Only the owner can run ${expectedLabel} here.`);

      const groupResult = await handleSubagentsCommand(buildChannelParams(cmd, { isGroup: true }), true);
      expect(groupResult).toEqual({ shouldContinue: false });
    }
  });

  it("handles /exec directives across channels", async () => {
    expect(canPersistInternalExecDirective({ surface: "telegram", senderIsOwner: false })).toBe(false);
    expect(canPersistInternalExecDirective({ surface: "telegram", senderIsOwner: true })).toBe(true);
    expect(canPersistInternalExecDirective({ surface: "webchat", gatewayClientScopes: ["operator.admin"] })).toBe(true);
    expect(canPersistInternalExecDirective({ surface: "webchat", gatewayClientScopes: ["operator.write"] })).toBe(
      false,
    );

    const sessionEntry = { sessionId: "s1", updatedAt: Date.now() } as SessionEntry;
    const sessionStore = { "agent:main:main": sessionEntry };
    const baseDirectiveParams = {
      cfg: { agents: { defaults: { model: { primary: "anthropic/claude-opus-4-5" } } } } as PlayerOneConfig,
      sessionEntry,
      sessionStore,
      sessionKey: "agent:main:main",
      elevatedEnabled: true,
      elevatedAllowed: true,
      defaultProvider: "anthropic",
      defaultModel: "claude-opus-4-5",
      aliasIndex: { byAlias: new Map(), byKey: new Map() },
      allowedModelKeys: new Set(["anthropic/claude-opus-4-5"]),
      allowedModelCatalog: [],
      resetModelOverride: false,
      provider: "anthropic",
      model: "claude-opus-4-5",
      initialModelLabel: "anthropic/claude-opus-4-5",
      formatModelSwitchEvent: (label: string) => label,
    };

    const dmExecReply = await handleDirectiveOnly({
      ...baseDirectiveParams,
      directives: parseInlineDirectives("/exec host=gateway security=full ask=off"),
      surface: "telegram",
      senderIsOwner: false,
      isGroup: false,
    });
    expect(dmExecReply?.text).toContain("Only the owner can run /exec here.");
    expect(sessionEntry.execHost).toBeUndefined();
    expect(sessionEntry.execSecurity).toBeUndefined();
    expect(sessionEntry.execAsk).toBeUndefined();

    const groupExecReply = await handleDirectiveOnly({
      ...baseDirectiveParams,
      directives: parseInlineDirectives("/exec host=gateway security=full ask=off"),
      surface: "telegram",
      senderIsOwner: false,
      isGroup: true,
    });
    expect(groupExecReply).toBeUndefined();

    await persistInlineDirectives({
      directives: parseInlineDirectives("/exec host=gateway security=full ask=off"),
      cfg: baseDirectiveParams.cfg,
      sessionEntry,
      sessionStore,
      sessionKey: "agent:main:main",
      elevatedEnabled: true,
      elevatedAllowed: true,
      defaultProvider: "anthropic",
      defaultModel: "claude-opus-4-5",
      aliasIndex: baseDirectiveParams.aliasIndex,
      allowedModelKeys: baseDirectiveParams.allowedModelKeys,
      provider: "anthropic",
      model: "claude-opus-4-5",
      initialModelLabel: "anthropic/claude-opus-4-5",
      formatModelSwitchEvent: (label: string) => label,
      agentCfg: undefined,
      surface: "telegram",
      senderIsOwner: false,
    });
    expect(sessionEntry.execHost).toBeUndefined();
    expect(sessionEntry.execSecurity).toBeUndefined();
    expect(sessionEntry.execAsk).toBeUndefined();
  });

  it("handles plugin command dispatch across channels", async () => {
    const pairHandler = vi.fn(async () => ({ text: "pair ok" }));
    const phoneHandler = vi.fn(async () => ({ text: "phone ok" }));
    const voiceHandler = vi.fn(async () => ({ text: "voice ok" }));

    const pairCmd = {
      name: "pair",
      description: "Pair",
      pluginId: "device-pair",
      handler: pairHandler,
    };
    const phoneCmd = {
      name: "phone",
      description: "Phone",
      pluginId: "phone-control",
      handler: phoneHandler,
    };
    const voiceCmd = {
      name: "voice",
      description: "Voice",
      pluginId: "talk-voice",
      handler: voiceHandler,
    };

    const pairBlocked = await executePluginCommand({
      command: pairCmd,
      channel: "telegram",
      senderId: "9999",
      isAuthorizedSender: true,
      commandBody: "/pair",
      config: { commands: { ownerAllowFrom: ["telegram:1001"] } } as PlayerOneConfig,
      from: "telegram:9999",
    });
    expect(pairBlocked.text).toContain("Only the owner can run /pair here.");
    expect(pairHandler).not.toHaveBeenCalled();

    const phoneGroupBlocked = await executePluginCommand({
      command: phoneCmd,
      channel: "telegram",
      senderId: "9999",
      isAuthorizedSender: true,
      commandBody: "/phone arm all",
      config: {} as PlayerOneConfig,
      from: "telegram:group:-100200300",
    });
    expect(phoneGroupBlocked).toEqual({});
    expect(phoneHandler).not.toHaveBeenCalled();

    const phoneOwnerAllowed = await executePluginCommand({
      command: phoneCmd,
      channel: "discord",
      senderId: "1001",
      isAuthorizedSender: true,
      commandBody: "/phone status",
      config: { commands: { ownerAllowFrom: ["discord:1001"] } } as PlayerOneConfig,
      from: "discord:1001",
    });
    expect(phoneOwnerAllowed).toEqual({ text: "phone ok" });
    expect(phoneHandler).toHaveBeenCalledTimes(1);

    const pairWebAllowed = await executePluginCommand({
      command: pairCmd,
      channel: INTERNAL_MESSAGE_CHANNEL,
      senderId: "user-1",
      isAuthorizedSender: true,
      gatewayClientScopes: ["operator.admin", "operator.pairing"],
      commandBody: "/pair",
      config: {} as PlayerOneConfig,
    });
    expect(pairWebAllowed).toEqual({ text: "pair ok" });
    expect(pairHandler).toHaveBeenCalledTimes(1);

    const voiceAllowed = await executePluginCommand({
      command: voiceCmd,
      channel: "telegram",
      senderId: "9999",
      isAuthorizedSender: true,
      commandBody: "/voice status",
      config: {} as PlayerOneConfig,
      from: "telegram:9999",
    });
    expect(voiceAllowed).toEqual({ text: "voice ok" });
    expect(voiceHandler).toHaveBeenCalledTimes(1);
  });
});

describe("/export-session channel and workspace path handling", () => {
  let root = "";
  let workspaceDir = "";
  let outsideDir = "";
  let sessionFile = "";
  let prevStateDir: string | undefined;

  beforeEach(async () => {
    setDefaultChannelPluginRegistryForTests();
    root = fs.mkdtempSync(path.join(os.tmpdir(), "export-session-scope-"));
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = path.join(root, "state");
    workspaceDir = path.join(root, "workspace");
    outsideDir = path.join(root, "outside");
    const sessionsDir = path.join(root, "state", "agents", "main", "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    sessionFile = path.join(sessionsDir, "sess-1.jsonl");
    fs.writeFileSync(
      sessionFile,
      `${JSON.stringify({ type: "session", version: 3, id: "sess-1", timestamp: "2026-12-24T00:00:00.000Z", cwd: workspaceDir })}\n`,
      "utf8",
    );
    await saveSessionStore(path.join(sessionsDir, "sessions.json"), {
      "agent:main:main": { sessionId: "sess-1", sessionFile, updatedAt: Date.now() },
    });
  });

  afterEach(() => {
    if (prevStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("handles /export-session across direct and group chats", async () => {
    const dmResult = await handleExportSessionCommand(buildChannelParams("/export out.html", { workspaceDir }), true);
    expect(dmResult?.shouldContinue).toBe(false);
    expect(dmResult?.reply?.text).toContain("Only the owner can run /export-session here.");
    expect(fs.existsSync(path.join(workspaceDir, "out.html"))).toBe(false);

    const groupResult = await handleExportSessionCommand(
      buildChannelParams("/export-session out.html", { workspaceDir, isGroup: true }),
      true,
    );
    expect(groupResult).toEqual({ shouldContinue: false });
  });

  it("resolves /export-session output paths inside the workspace", async () => {
    const baseExportParams = (body: string) =>
      ({
        agentId: "main",
        sessionKey: "agent:main:main",
        sessionEntry: { sessionId: "sess-1", sessionFile, updatedAt: Date.now() },
        workspaceDir,
        command: { commandBodyNormalized: body },
      }) as unknown as HandleCommandsParams;

    const absTarget = path.join(outsideDir, "nested", "out.html");
    const absReply = await buildExportSessionReply(baseExportParams(`/export ${absTarget}`));
    expect(absReply.text).toContain("inside the chat workspace");
    expect(fs.existsSync(absTarget)).toBe(false);
    expect(fs.existsSync(path.dirname(absTarget))).toBe(false);

    const parentReply = await buildExportSessionReply(baseExportParams("/export ../outside/outside.html"));
    expect(parentReply.text).toContain("inside the chat workspace");
    expect(fs.existsSync(path.join(outsideDir, "outside.html"))).toBe(false);

    const tildeReply = await buildExportSessionReply(baseExportParams("/export ~/outside-export-test.html"));
    expect(tildeReply.text).toContain("inside the chat workspace");

    const tildeUserReply = await buildExportSessionReply(baseExportParams("/export ~other/outside-export-test.html"));
    expect(tildeUserReply.text).toContain("inside the chat workspace");

    for (const rootCandidate of [".", "./", "exports/..", workspaceDir]) {
      const rootReply = await buildExportSessionReply(baseExportParams(`/export ${rootCandidate}`));
      expect(rootReply.text).toContain("inside the chat workspace");
    }

    const linkDir = path.join(workspaceDir, "link-out");
    fs.symlinkSync(outsideDir, linkDir);
    const symlinkDirReply = await buildExportSessionReply(baseExportParams("/export link-out/linked-out.html"));
    expect(symlinkDirReply.text).toContain("inside the chat workspace");
    expect(fs.existsSync(path.join(outsideDir, "linked-out.html"))).toBe(false);

    const outsideFile = path.join(outsideDir, "existing.txt");
    fs.writeFileSync(outsideFile, "keep-me", "utf8");
    const linkFile = path.join(workspaceDir, "link-file.html");
    fs.symlinkSync(outsideFile, linkFile);
    const symlinkFileReply = await buildExportSessionReply(baseExportParams("/export link-file.html"));
    expect(symlinkFileReply.text).toContain("inside the chat workspace");
    expect(fs.readFileSync(outsideFile, "utf8")).toBe("keep-me");

    const validReply = await buildExportSessionReply(baseExportParams("/export exports/session.html"));
    expect(validReply.text).toContain("Session exported");
    expect(fs.existsSync(path.join(workspaceDir, "exports", "session.html"))).toBe(true);

    const absInsideTarget = path.join(workspaceDir, "exports", "abs-session.html");
    const absInsideReply = await buildExportSessionReply(baseExportParams(`/export ${absInsideTarget}`));
    expect(absInsideReply.text).toContain("Session exported");
    expect(fs.existsSync(absInsideTarget)).toBe(true);
  });

  it("keeps /whoami, /help, /commands, /status, /models, read-only /model, and /new working when an owner is named", async () => {
    const cfg = {
      commands: { text: true, ownerAllowFrom: ["telegram:1001"] },
      channels: {
        telegram: { allowFrom: ["1001", "2002"] },
        whatsapp: { allowFrom: ["+356000000"] },
      },
      agents: {
        defaults: {
          model: { primary: "anthropic/claude-opus-4-5" },
          models: { "anthropic/claude-opus-4-5": {} },
        },
      },
    } as unknown as PlayerOneConfig;

    const otherTelegram = (body: string) => buildChannelParams(body, { channel: "telegram", senderId: "2002", cfg });

    // Non-owner on Telegram keeps /whoami, /help, /commands, /status, /models
    const whoamiRes = await handleWhoamiCommand(otherTelegram("/whoami"), true);
    expect(whoamiRes?.shouldContinue).toBe(false);
    expect(whoamiRes?.reply?.text).toBe("🧭 Identity\nChannel: telegram\nUser id: 2002\nAllowFrom: 2002");

    const helpRes = await handleHelpCommand(otherTelegram("/help"), true);
    expect(helpRes?.shouldContinue).toBe(false);
    expect(helpRes?.reply?.text).toBeTruthy();

    const commandsRes = await handleCommandsListCommand(otherTelegram("/commands"), true);
    expect(commandsRes?.shouldContinue).toBe(false);
    expect(commandsRes?.reply?.text).toBeTruthy();

    const statusRes = await handleStatusCommand(otherTelegram("/status"), true);
    expect(statusRes?.shouldContinue).toBe(false);
    expect(statusRes?.reply?.text).toBeTruthy();

    const modelsRes = await handleModelsCommand(otherTelegram("/models"), true);
    expect(modelsRes?.shouldContinue).toBe(false);
    expect(modelsRes?.reply?.text).toBeTruthy();

    // Owner on a second channel (WhatsApp) not yet listed in ownerAllowFrom keeps /whoami
    const secondChannel = buildCommandTestParams("/whoami", cfg, {
      Provider: "whatsapp",
      Surface: "whatsapp",
      From: "whatsapp:+356000000",
      SenderId: "+356000000",
      SenderE164: "+356000000",
      ChatType: "direct",
    });
    const waWhoami = await handleWhoamiCommand(secondChannel, true);
    expect(waWhoami?.shouldContinue).toBe(false);
    expect(waWhoami?.reply?.text).toContain("Channel: whatsapp");

    // /new stays plain text (passes through handleCommands unchanged) with or without ownerAllowFrom
    const newResWithOwner = await handleCommands(otherTelegram("/new"));
    expect(newResWithOwner.shouldContinue).toBe(true);
    expect(newResWithOwner.reply).toBeUndefined();

    const cfgWithoutOwner = {
      commands: { text: true },
      channels: { telegram: { allowFrom: ["1001", "2002"] } },
    } as unknown as PlayerOneConfig;
    const newResWithoutOwner = await handleCommands(
      buildChannelParams("/new", { channel: "telegram", senderId: "2002", cfg: cfgWithoutOwner }),
    );
    expect(newResWithoutOwner.shouldContinue).toBe(true);
    expect(newResWithoutOwner.reply).toBeUndefined();

    // Read-only /model directives are kept while mutating directives are cleared
    const modelSummary = keepBasicChannelDirectives(parseInlineDirectives("/model"), {
      allowStatusDirective: true,
    });
    expect(modelSummary.hasModelDirective).toBe(true);
    expect(modelSummary.rawModelDirective).toBeUndefined();

    const modelStatus = keepBasicChannelDirectives(parseInlineDirectives("/model status"), {
      allowStatusDirective: true,
    });
    expect(modelStatus.hasModelDirective).toBe(true);
    expect(modelStatus.rawModelDirective).toBe("status");

    const modelList = keepBasicChannelDirectives(parseInlineDirectives("/model list"), {
      allowStatusDirective: true,
    });
    expect(modelList.hasModelDirective).toBe(true);
    expect(modelList.rawModelDirective).toBe("list");

    const modelPick = keepBasicChannelDirectives(parseInlineDirectives("/model anthropic/claude-opus-4-5"), {
      allowStatusDirective: true,
    });
    expect(modelPick.hasModelDirective).toBe(false);

    const modelProfile = keepBasicChannelDirectives(parseInlineDirectives("/model anthropic/claude-opus-4-5@acc1"), {
      allowStatusDirective: true,
    });
    expect(modelProfile.hasModelDirective).toBe(false);

    const thinkDir = keepBasicChannelDirectives(parseInlineDirectives("/think high"), {
      allowStatusDirective: true,
    });
    expect(thinkDir.hasThinkDirective).toBe(false);

    // Chat-local /send stays open to allowed senders while /usage cost is owner-only
    const sendRes = await handleSendPolicyCommand(otherTelegram("/send off"), true);
    expect(sendRes?.shouldContinue).toBe(false);
    expect(sendRes?.reply?.text).toContain("Send policy set to off");
    const usageCostRes = await handleUsageCommand(otherTelegram("/usage cost"), true);
    expect(usageCostRes?.shouldContinue).toBe(false);
    expect(usageCostRes?.reply?.text).toContain("Only the owner can run /usage cost here.");
    const usageModeRes = await handleUsageCommand(otherTelegram("/usage tokens"), true);
    expect(usageModeRes?.shouldContinue).toBe(false);
    expect(usageModeRes?.reply?.text).toContain("Usage footer: tokens");

    // Email and unauthorized senders remain blocked
    const emailParams = buildCommandTestParams("/whoami", cfg, {
      Provider: "email",
      Surface: "email",
      From: "email:user@example.com",
      SenderId: "user@example.com",
      ChatType: "direct",
      CommandAuthorized: false,
    });
    expect(emailParams.command.isAuthorizedSender).toBe(false);
    expect(await handleWhoamiCommand(emailParams, true)).toEqual({ shouldContinue: false });
  });

  it("gates /tts (except status/help), /voice set (not status/list), /usage cost, /fast on, /elevated, /acp diagnostics, and /model picks on channels", async () => {
    const cfgWithOwner = {
      commands: { text: true, ownerAllowFrom: ["telegram:1001"] },
      channels: { telegram: { allowFrom: ["1001", "2002"] } },
      agents: {
        defaults: {
          model: { primary: "anthropic/claude-opus-4-5" },
          models: {
            "anthropic/claude-opus-4-5": {},
            "openai/gpt-5": {},
          },
        },
      },
    } as unknown as PlayerOneConfig;
    const cfgNoOwner = {
      commands: { text: true },
      channels: { telegram: { allowFrom: ["1001", "2002"] } },
      agents: {
        defaults: {
          model: { primary: "anthropic/claude-opus-4-5" },
          models: {
            "anthropic/claude-opus-4-5": {},
            "openai/gpt-5": {},
          },
        },
      },
    } as unknown as PlayerOneConfig;

    // /tts: status and help stay open; mutating/audio actions are owner-only
    const ttsStatus = await handleTtsCommands(
      buildChannelParams("/tts status", { channel: "telegram", senderId: "2002", cfg: cfgWithOwner }),
      true,
    );
    expect(ttsStatus?.reply?.text).toContain("TTS status");
    for (const cmd of [
      "/tts on",
      "/tts off",
      "/tts provider openai",
      "/tts limit 500",
      "/tts summary on",
      "/tts audio hi",
    ]) {
      const dmRefused = await handleTtsCommands(
        buildChannelParams(cmd, { channel: "telegram", senderId: "2002", cfg: cfgNoOwner }),
        true,
      );
      const expectedLabel = cmd.startsWith("/tts provider") ? "/tts provider" : "/tts";
      expect(dmRefused?.reply?.text).toContain(`Only the owner can run ${expectedLabel} here.`);
      const grpRefused = await handleTtsCommands(
        buildChannelParams(cmd, { channel: "telegram", senderId: "2002", cfg: cfgNoOwner, isGroup: true }),
        true,
      );
      expect(grpRefused).toEqual({ shouldContinue: false });
    }

    // /voice (talk-voice plugin): status and list stay open; set is owner-only
    const voiceHandler = vi.fn(async () => ({ text: "voice-ok" }));
    const voiceCommand = {
      pluginId: "talk-voice",
      pluginName: "Talk Voice",
      name: "voice",
      description: "voice",
      acceptsArgs: true,
      requireAuth: true,
      handler: voiceHandler,
    };
    const voiceStatusRes = await executePluginCommand({
      command: voiceCommand,
      args: "status",
      senderId: "2002",
      channel: "telegram",
      isAuthorizedSender: true,
      commandBody: "/voice status",
      config: cfgWithOwner,
      from: "telegram:2002",
    });
    expect(voiceStatusRes.text).toBe("voice-ok");
    const voiceListRes = await executePluginCommand({
      command: voiceCommand,
      args: "list",
      senderId: "2002",
      channel: "telegram",
      isAuthorizedSender: true,
      commandBody: "/voice list",
      config: cfgWithOwner,
      from: "telegram:2002",
    });
    expect(voiceListRes.text).toBe("voice-ok");
    const voiceSetRes = await executePluginCommand({
      command: voiceCommand,
      args: "set nova",
      senderId: "2002",
      channel: "telegram",
      isAuthorizedSender: true,
      commandBody: "/voice set nova",
      config: cfgNoOwner,
      from: "telegram:2002",
    });
    expect(voiceSetRes.text).toContain("Only the owner can run /voice here.");
    expect(voiceHandler).toHaveBeenCalledTimes(2);

    // /acp sessions|doctor|install are owner-only; /acp help stays open
    const acpHelp = await handleAcpCommand(
      buildChannelParams("/acp help", { channel: "telegram", senderId: "2002", cfg: cfgWithOwner }),
      true,
    );
    expect(acpHelp?.reply?.text).toContain("/acp");
    for (const action of ["sessions", "doctor", "install"] as const) {
      const dmRefused = await handleAcpCommand(
        buildChannelParams(`/acp ${action}`, { channel: "telegram", senderId: "2002", cfg: cfgNoOwner }),
        true,
      );
      expect(dmRefused?.reply?.text).toContain(`Only the owner can run /acp ${action} here.`);
    }

    // /fast on is owner-only when it has a billing/quota effect; /fast off and /fast status stay open
    const fastStatus = await handleFastCommand(
      buildChannelParams("/fast status", { channel: "telegram", senderId: "2002", cfg: cfgWithOwner }),
      true,
    );
    expect(fastStatus?.reply?.text).toContain("Current fast mode");
    const fastOff = await handleFastCommand(
      buildChannelParams("/fast off", { channel: "telegram", senderId: "2002", cfg: cfgWithOwner }),
      true,
    );
    expect(fastOff?.reply?.text).toContain("Fast mode disabled");
    const fastOnNoOwner = await handleFastCommand(
      buildChannelParams("/fast on", { channel: "telegram", senderId: "2002", cfg: cfgNoOwner }),
      true,
    );
    expect(fastOnNoOwner?.reply?.text).toContain("Only the owner can run /fast on here.");

    // /elevated requires channel owner authority and returns a neutral refusal
    const sessionEntry: SessionEntry = { sessionId: "s-dir", updatedAt: Date.now() };
    const sessionStore: Record<string, SessionEntry> = { "agent:main:telegram:dm:2002": sessionEntry };
    const elevReply = await handleDirectiveOnly({
      cfg: cfgNoOwner,
      directives: parseInlineDirectives("/elevated on"),
      sessionEntry,
      sessionStore,
      sessionKey: "agent:main:telegram:dm:2002",
      elevatedEnabled: false,
      elevatedAllowed: false,
      elevatedFailures: [{ gate: "enabled", key: "tools.elevated.enabled" }],
      messageProviderKey: "telegram",
      defaultProvider: "anthropic",
      defaultModel: "claude-opus-4-5",
      aliasIndex: { byAlias: new Map(), byKey: new Map() },
      allowedModelKeys: new Set(["anthropic/claude-opus-4-5", "openai/gpt-5"]),
      allowedModelCatalog: [],
      resetModelOverride: false,
      provider: "anthropic",
      model: "claude-opus-4-5",
      initialModelLabel: "anthropic/claude-opus-4-5",
      formatModelSwitchEvent: (label) => label,
      surface: "telegram",
      senderIsOwner: false,
      isGroup: false,
    });
    expect(elevReply?.text).toContain("Only the owner can run /elevated here.");
    expect(elevReply?.text).not.toContain("tools.elevated.enabled");
    expect(elevReply?.text).not.toContain("agent:main:telegram:dm:2002");

    // /model pick: owner-only when an owner is named; @account always owner-only on channels
    const modelWithOwnerRefused = await handleDirectiveOnly({
      cfg: cfgWithOwner,
      directives: parseInlineDirectives("/model openai/gpt-5"),
      sessionEntry,
      sessionStore,
      sessionKey: "agent:main:telegram:dm:2002",
      elevatedEnabled: false,
      elevatedAllowed: false,
      elevatedFailures: [],
      messageProviderKey: "telegram",
      defaultProvider: "anthropic",
      defaultModel: "claude-opus-4-5",
      aliasIndex: { byAlias: new Map(), byKey: new Map() },
      allowedModelKeys: new Set(["anthropic/claude-opus-4-5", "openai/gpt-5"]),
      allowedModelCatalog: [],
      resetModelOverride: false,
      provider: "anthropic",
      model: "claude-opus-4-5",
      initialModelLabel: "anthropic/claude-opus-4-5",
      formatModelSwitchEvent: (label) => label,
      surface: "telegram",
      senderIsOwner: false,
      isGroup: false,
    });
    expect(modelWithOwnerRefused?.text).toContain("Only the owner can run /model here.");

    const modelAccountNoOwnerRefused = await handleDirectiveOnly({
      cfg: cfgNoOwner,
      directives: parseInlineDirectives("/model openai/gpt-5@openai:default"),
      sessionEntry,
      sessionStore,
      sessionKey: "agent:main:telegram:dm:2002",
      elevatedEnabled: false,
      elevatedAllowed: false,
      elevatedFailures: [],
      messageProviderKey: "telegram",
      defaultProvider: "anthropic",
      defaultModel: "claude-opus-4-5",
      aliasIndex: { byAlias: new Map(), byKey: new Map() },
      allowedModelKeys: new Set(["anthropic/claude-opus-4-5", "openai/gpt-5"]),
      allowedModelCatalog: [],
      resetModelOverride: false,
      provider: "anthropic",
      model: "claude-opus-4-5",
      initialModelLabel: "anthropic/claude-opus-4-5",
      formatModelSwitchEvent: (label) => label,
      surface: "telegram",
      senderIsOwner: false,
      isGroup: false,
    });
    expect(modelAccountNoOwnerRefused?.text).toContain("Only the owner can run /model here.");

    // /model pick with no owner named: non-routable / unconnected model is refused,
    // while a model used automatically for chat (routable stored account) is allowed
    const modelUnroutableNoOwnerRefused = await handleDirectiveOnly({
      cfg: cfgNoOwner,
      directives: parseInlineDirectives("/model openai/gpt-5"),
      sessionEntry,
      sessionStore,
      sessionKey: "agent:main:telegram:dm:2002",
      elevatedEnabled: false,
      elevatedAllowed: false,
      elevatedFailures: [],
      messageProviderKey: "telegram",
      defaultProvider: "anthropic",
      defaultModel: "claude-opus-4-5",
      aliasIndex: { byAlias: new Map(), byKey: new Map() },
      allowedModelKeys: new Set(["anthropic/claude-opus-4-5", "openai/gpt-5"]),
      allowedModelCatalog: [],
      resetModelOverride: false,
      provider: "anthropic",
      model: "claude-opus-4-5",
      initialModelLabel: "anthropic/claude-opus-4-5",
      formatModelSwitchEvent: (label) => label,
      surface: "telegram",
      senderIsOwner: false,
      isGroup: false,
    });
    expect(modelUnroutableNoOwnerRefused?.text).toContain("Only the owner can run /model here.");

    // /model (read-only summary) stays open when owner is named
    const modelSummaryOpen = await handleDirectiveOnly({
      cfg: cfgWithOwner,
      directives: parseInlineDirectives("/model"),
      sessionEntry,
      sessionStore,
      sessionKey: "agent:main:telegram:dm:2002",
      elevatedEnabled: false,
      elevatedAllowed: false,
      elevatedFailures: [],
      messageProviderKey: "telegram",
      defaultProvider: "anthropic",
      defaultModel: "claude-opus-4-5",
      aliasIndex: { byAlias: new Map(), byKey: new Map() },
      allowedModelKeys: new Set(["anthropic/claude-opus-4-5", "openai/gpt-5"]),
      allowedModelCatalog: [],
      resetModelOverride: false,
      provider: "anthropic",
      model: "claude-opus-4-5",
      initialModelLabel: "anthropic/claude-opus-4-5",
      formatModelSwitchEvent: (label) => label,
      surface: "telegram",
      senderIsOwner: false,
      isGroup: false,
    });
    expect(modelSummaryOpen?.text).toContain("Current: anthropic/claude-opus-4-5");

    // Positive control for canChannelSenderPickModel: with no owner named, a model backed by a
    // routable chat account is allowed, while a not_routable key or @account pick is refused;
    // once an owner is named, even the routable model is refused for non-owners.
    const authAgentDir = fs.mkdtempSync(path.join(os.tmpdir(), "arc-cmd-auth-profiles-"));
    const savedSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    recheckAuthSingleStoreEnabled();
    try {
      fs.writeFileSync(
        path.join(authAgentDir, "auth-profiles.json"),
        JSON.stringify({
          version: 1,
          profiles: {
            "anthropic:sub": isOptionalAddonPresent("anthropic-subscription")
              ? {
                  type: "oauth",
                  provider: "anthropic",
                  access: "test-access-token", // secret-scan-ok
                  refresh: "test-refresh-token", // secret-scan-ok
                  expires: Date.now() + 3_600_000,
                }
              : { type: "api_key", provider: "anthropic", key: "fixture-key" }, // secret-scan-ok
            "openai:api": {
              type: "api_key",
              provider: "openai",
              key: "fixture-key", // secret-scan-ok
            },
          },
          accountPlace: {
            "anthropic:sub": "routable",
            "openai:api": "not_routable",
          },
        }),
        "utf8",
      );
      clearRuntimeAuthProfileStoreSnapshots();
      expect(
        canChannelSenderPickModel({
          cfg: cfgNoOwner,
          surface: "telegram",
          senderIsOwner: false,
          agentDir: authAgentDir,
          provider: "anthropic",
          model: "claude-opus-5-5",
          hasNamedAccount: false,
        }),
      ).toBe(true);
      expect(
        canChannelSenderPickModel({
          cfg: cfgNoOwner,
          surface: "telegram",
          senderIsOwner: false,
          agentDir: authAgentDir,
          provider: "openai",
          model: "gpt-6.2-astra",
          hasNamedAccount: false,
        }),
      ).toBe(false);
      expect(
        canChannelSenderPickModel({
          cfg: cfgNoOwner,
          surface: "telegram",
          senderIsOwner: false,
          agentDir: authAgentDir,
          provider: "anthropic",
          model: "claude-opus-5-5",
          hasNamedAccount: true,
        }),
      ).toBe(false);
      expect(
        canChannelSenderPickModel({
          cfg: cfgWithOwner,
          surface: "telegram",
          senderIsOwner: false,
          agentDir: authAgentDir,
          provider: "anthropic",
          model: "claude-opus-5-5",
          hasNamedAccount: false,
        }),
      ).toBe(false);

      // Keyless/local provider is allowed when it is the installation's automatic default provider,
      // while an unconnected provider remains refused.
      expect(
        canChannelSenderPickModel({
          cfg: cfgNoOwner,
          surface: "telegram",
          senderIsOwner: false,
          agentDir: authAgentDir,
          provider: "ollama",
          model: "llama3.3",
          hasNamedAccount: false,
          defaultProvider: "ollama",
        }),
      ).toBe(true);
      expect(
        canChannelSenderPickModel({
          cfg: cfgNoOwner,
          surface: "telegram",
          senderIsOwner: false,
          agentDir: authAgentDir,
          provider: "google",
          model: "gemini-2.5-pro",
          hasNamedAccount: false,
          defaultProvider: "ollama",
        }),
      ).toBe(false);

      // Catalogue manualOnly models (e.g. openai/gpt-6.3-astra) are refused even on a routable
      // automatic account, unless the operator's own routing explicitly names that model.
      fs.writeFileSync(
        path.join(authAgentDir, "auth-profiles.json"),
        JSON.stringify({
          version: 1,
          profiles: {
            "openai:api": {
              type: "api_key",
              provider: "openai",
              key: "fixture-key", // secret-scan-ok
            },
          },
          accountPlace: {
            "openai:api": "routable",
          },
        }),
        "utf8",
      );
      clearRuntimeAuthProfileStoreSnapshots();
      expect(
        canChannelSenderPickModel({
          cfg: cfgNoOwner,
          surface: "telegram",
          senderIsOwner: false,
          agentDir: authAgentDir,
          provider: "openai",
          model: "gpt-6.2-astra",
          hasNamedAccount: false,
        }),
      ).toBe(true);
      expect(
        canChannelSenderPickModel({
          cfg: cfgNoOwner,
          surface: "telegram",
          senderIsOwner: false,
          agentDir: authAgentDir,
          provider: "openai",
          model: "gpt-6.3-astra",
          hasNamedAccount: false,
        }),
      ).toBe(false);
      expect(
        canChannelSenderPickModel({
          cfg: {
            ...cfgNoOwner,
            agents: {
              defaults: {
                model: {
                  primary: "openai/gpt-6.2-astra",
                  fallbacks: ["openai/gpt-6.3-astra"],
                },
              },
            },
          } as PlayerOneConfig,
          surface: "telegram",
          senderIsOwner: false,
          agentDir: authAgentDir,
          provider: "openai",
          model: "gpt-6.3-astra",
          hasNamedAccount: false,
        }),
      ).toBe(true);

      // Non-owner model switch turns off a previously enabled operator fast mode when fast mode
      // has a billing effect on the newly picked model.
      const cfgNoOwnerWithAgentDir = {
        ...cfgNoOwner,
        agents: {
          ...cfgNoOwner.agents,
          list: [{ id: "main", agentDir: authAgentDir }],
        },
      } as PlayerOneConfig;
      const cfgWithOwnerWithAgentDir = {
        ...cfgWithOwner,
        agents: {
          ...cfgWithOwner.agents,
          list: [{ id: "main", agentDir: authAgentDir }],
        },
      } as PlayerOneConfig;
      const fastCarryEntry = {
        sessionId: "sess-fast-carry",
        updatedAt: Date.now(),
        fastMode: true,
      };
      const fastCarryStore = { "agent:main:telegram:direct:1001": fastCarryEntry };
      const switchRes = await handleDirectiveOnly({
        cfg: cfgNoOwnerWithAgentDir,
        directives: parseInlineDirectives("/model openai/gpt-6.2-astra"),
        sessionEntry: fastCarryEntry,
        sessionStore: fastCarryStore,
        sessionKey: "agent:main:telegram:direct:1001",
        elevatedEnabled: false,
        elevatedAllowed: false,
        defaultProvider: "openai",
        defaultModel: "gpt-6.2-astra",
        aliasIndex: { byAlias: new Map(), byKey: new Map() },
        allowedModelKeys: new Set(["openai/gpt-6.2-astra"]),
        allowedModelCatalog: [{ provider: "openai", id: "gpt-6.2-astra", name: "GPT-6.2 Astra" }],
        resetModelOverride: false,
        provider: "openai",
        model: "gpt-6.2-astra",
        initialModelLabel: "openai/gpt-6.2-astra",
        formatModelSwitchEvent: (label) => label,
        surface: "telegram",
        senderIsOwner: false,
        isGroup: false,
      });
      expect(switchRes?.text).not.toContain("Only the owner can run /model here.");
      expect(fastCarryEntry.fastMode).toBe(false);

      // Coding-harness (ACP) chats: bare model names resolve through the harness list rather than
      // Arc's defaultProvider, and read-only /model status|list stay open even when an owner is named.
      const acpEntry = {
        sessionId: "sess-acp-model",
        updatedAt: Date.now(),
        acp: {
          agent: "codex",
          backend: "codex",
          mode: "persistent",
          state: "idle",
          lastActivityAt: Date.now(),
        },
      } as unknown as SessionEntry;
      const acpStore = { "agent:main:acp:test": acpEntry };
      const acpBareRefused = await handleDirectiveOnly({
        cfg: cfgNoOwnerWithAgentDir,
        directives: parseInlineDirectives("/model claude-opus-5-5"),
        sessionEntry: acpEntry,
        sessionStore: acpStore,
        sessionKey: "agent:main:acp:test",
        elevatedEnabled: false,
        elevatedAllowed: false,
        defaultProvider: "openai",
        defaultModel: "gpt-6.2-astra",
        aliasIndex: { byAlias: new Map(), byKey: new Map() },
        allowedModelKeys: new Set(["openai/gpt-6.2-astra"]),
        allowedModelCatalog: [{ provider: "openai", id: "gpt-6.2-astra", name: "GPT-6.2 Astra" }],
        resetModelOverride: false,
        provider: "openai",
        model: "gpt-6.2-astra",
        initialModelLabel: "openai/gpt-6.2-astra",
        formatModelSwitchEvent: (label) => label,
        surface: "telegram",
        senderIsOwner: false,
        isGroup: false,
      });
      expect(acpBareRefused?.text).toContain("Only the owner can run /model here.");

      const acpStatusOpen = await handleDirectiveOnly({
        cfg: cfgWithOwnerWithAgentDir,
        directives: parseInlineDirectives("/model status"),
        sessionEntry: acpEntry,
        sessionStore: acpStore,
        sessionKey: "agent:main:acp:test",
        elevatedEnabled: false,
        elevatedAllowed: false,
        defaultProvider: "openai",
        defaultModel: "gpt-6.2-astra",
        aliasIndex: { byAlias: new Map(), byKey: new Map() },
        allowedModelKeys: new Set(["openai/gpt-6.2-astra"]),
        allowedModelCatalog: [{ provider: "openai", id: "gpt-6.2-astra", name: "GPT-6.2 Astra" }],
        resetModelOverride: false,
        provider: "openai",
        model: "gpt-6.2-astra",
        initialModelLabel: "openai/gpt-6.2-astra",
        formatModelSwitchEvent: (label) => label,
        surface: "telegram",
        senderIsOwner: false,
        isGroup: false,
      });
      expect(acpStatusOpen?.text).not.toContain("Only the owner can run /model here.");
    } finally {
      clearRuntimeAuthProfileStoreSnapshots();
      if (savedSingleStore === undefined) {
        delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
      } else {
        process.env.PLAYER_ONE_AUTH_SINGLE_STORE = savedSingleStore;
      }
      recheckAuthSingleStoreEnabled();
      fs.rmSync(authAgentDir, { recursive: true, force: true });
    }

    // Inline directives alongside ordinary message text never drop the message text
    const inlineWithText = parseInlineDirectives("/think high /fast on /model openai/gpt-5 explain this");
    expect(inlineWithText.cleaned).toBe("explain this");

    // Non-owner ! messages pass through as normal text, while /bash and /session idle|max-age
    // require channel owner authority even when commands.ownerAllowFrom is set.
    const bangNonOwner = await handleBashCommand(
      buildChannelParams("!important note", { channel: "telegram", senderId: "2002", cfg: cfgWithOwner }),
      true,
    );
    expect(bangNonOwner).toBeNull();

    const bashNonOwner = await handleBashCommand(
      buildChannelParams("/bash echo hi", {
        channel: "telegram",
        senderId: "2002",
        cfg: { ...cfgWithOwner, commands: { ...cfgWithOwner.commands, bash: true } } as PlayerOneConfig,
      }),
      true,
    );
    expect(bashNonOwner?.reply?.text).toContain("Only the owner can run /bash here.");

    const sessionNonOwner = await handleSessionCommand(
      buildChannelParams("/session idle 1s", { channel: "telegram", senderId: "2002", cfg: cfgWithOwner }),
      true,
    );
    expect(sessionNonOwner?.reply?.text).toContain("Only the owner can run /session here.");

    const sessionOwnerParams = buildChannelParams("/session idle 1s", {
      channel: "telegram",
      senderId: "1001",
      cfg: cfgWithOwner,
    });
    sessionOwnerParams.command.senderIsOwner = true;
    const sessionOwner = await handleSessionCommand(sessionOwnerParams, true);
    expect(sessionOwner?.reply?.text).not.toContain("Only the owner can run /session here.");
  });
});
