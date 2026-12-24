import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setDefaultChannelPluginRegistryForTests } from "../../commands/channel-test-helpers.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { saveSessionStore } from "../../config/sessions/store.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { executePluginCommand } from "../../plugins/commands.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel.js";
import { handleAllowlistCommand } from "./commands-allowlist.js";
import { buildExportSessionReply } from "./commands-export-session.js";
import { handleExportSessionCommand } from "./commands-info.js";
import { handleRestartCommand } from "./commands-session.js";
import { buildCommandTestParams } from "./commands-spawn.test-harness.js";
import { handleSubagentsCommand } from "./commands-subagents.js";
import type { HandleCommandsParams } from "./commands-types.js";
import { handleDirectiveOnly } from "./directive-handling.impl.js";
import { parseInlineDirectives } from "./directive-handling.parse.js";
import { persistInlineDirectives } from "./directive-handling.persist.js";
import { canPersistInternalExecDirective } from "./directive-handling.shared.js";

vi.mock("./commands-system-prompt.js", () => ({
  resolveCommandsSystemPromptBundle: vi.fn(async () => ({
    systemPrompt: "System prompt fixture",
    tools: [],
  })),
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
      'Only the owner can run /restart here. If that\'s you, run it in the web app. To use it here, first send /whoami in every chat app you use with Arc, then ask your agent in the web app to add each one, like "telegram:<your id>", to commands.ownerAllowFrom. From then on, typed commands in chat apps work only for the people on that list.',
    );
    expect(dmResult?.reply?.text).not.toContain("\n");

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
          `Only the owner can run ${expectedLabel} here. If that's you, first send /whoami in every chat app you use with Arc, then ask your agent in the web app to add each one, like "telegram:<your id>", to commands.ownerAllowFrom. From then on, typed commands in chat apps work only for the people on that list.`,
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

    const parentReply = await buildExportSessionReply(baseExportParams("/export ../outside/out.html"));
    expect(parentReply.text).toContain("inside the chat workspace");
    expect(fs.existsSync(path.join(outsideDir, "out.html"))).toBe(false);

    const tildeReply = await buildExportSessionReply(baseExportParams("/export ~/export-test.html"));
    expect(tildeReply.text).toContain("inside the chat workspace");

    const tildeUserReply = await buildExportSessionReply(baseExportParams("/export ~other/export-test.html"));
    expect(tildeUserReply.text).toContain("inside the chat workspace");

    for (const rootCandidate of [".", "./", "exports/..", workspaceDir]) {
      const rootReply = await buildExportSessionReply(baseExportParams(`/export ${rootCandidate}`));
      expect(rootReply.text).toContain("inside the chat workspace");
    }

    const linkDir = path.join(workspaceDir, "link-out");
    fs.symlinkSync(outsideDir, linkDir);
    const symlinkDirReply = await buildExportSessionReply(baseExportParams("/export link-out/out.html"));
    expect(symlinkDirReply.text).toContain("inside the chat workspace");
    expect(fs.existsSync(path.join(outsideDir, "out.html"))).toBe(false);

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
});
