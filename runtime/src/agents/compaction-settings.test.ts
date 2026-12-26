import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import {
  ARC_OPERATOR_CHAT_SKILL,
  type CompactionSettingsEntry,
  isArcOperatorChat,
  isCompactionIdleOnByDefault,
  resolveCompactionSettings,
} from "./compaction-settings.js";

const CHAT = "agent:main:chat:one";

function configWith(compaction: Record<string, unknown>): PlayerOneConfig {
  return { agents: { defaults: { compaction } } } as PlayerOneConfig;
}

describe("resolveCompactionSettings", () => {
  it("gives the built-in defaults when neither the session nor the configuration sets anything", () => {
    expect(
      resolveCompactionSettings({ config: undefined, sessionKey: CHAT, entry: lastTurnBy(OPERATOR_IN_WEB_CHAT) }),
    ).toEqual({
      trigger: { percent: 95 },
      summary: { tokens: 10_000 },
      // Frank, 27 Nov 2026 00:40: idle summarises past 30% by default (A-1127-03).
      idle: { enabled: true, percent: 30 },
      source: { trigger: "default", summary: "default", idleEnabled: "default", idlePercent: "default" },
    });
    // Idle is on by default only once the chat's turns show it is the operator's.
    expect(resolveCompactionSettings({ config: undefined, sessionKey: CHAT }).idle.enabled).toBe(false);
  });

  it("takes the session's value over the configuration's, and the configuration's over the built-in one, field by field", () => {
    const resolved = resolveCompactionSettings({
      config: configWith({ trigger: { percent: 80 }, summary: { percent: 20 }, idle: { percent: 60 } }),
      sessionKey: CHAT,
      entry: { compaction: { trigger: "full", idle: { enabled: false } } },
    });

    expect(resolved).toEqual({
      trigger: "full",
      summary: { percent: 20 },
      idle: { enabled: false, percent: 60 },
      source: { trigger: "session", summary: "config", idleEnabled: "session", idlePercent: "config" },
    });
  });

  it("ignores the configuration's other compaction keys", () => {
    const resolved = resolveCompactionSettings({
      config: configWith({ mode: "safeguard", reserveTokens: 15_000, keepRecentTokens: 12_000 }),
      sessionKey: CHAT,
    });

    expect(resolved.source).toEqual({
      trigger: "default",
      summary: "default",
      idleEnabled: "default",
      idlePercent: "default",
    });
  });

  it("falls back past a stored value outside its range, rather than breaking the turn", () => {
    const resolved = resolveCompactionSettings({
      config: undefined,
      sessionKey: CHAT,
      entry: { compaction: { trigger: { percent: 0 } } },
    });

    expect(resolved.trigger).toEqual({ percent: 95 });
    expect(resolved.source.trigger).toBe("default");
  });

  it("lets the configuration turn idle on for every session, a sub-agent's included", () => {
    const resolved = resolveCompactionSettings({
      config: configWith({ idle: { enabled: true } }),
      sessionKey: "agent:main:subagent:worker",
    });

    expect(resolved.idle).toEqual({ enabled: true, percent: 30 });
    expect(resolved.source.idleEnabled).toBe("config");
  });
});

/** A row whose stored last turn ran as `turn` says; the runtime writes it at a turn's end (run/session-last-turn-store.ts). */
function lastTurnBy(
  turn: Record<string, unknown>,
  over: Partial<CompactionSettingsEntry> = {},
): CompactionSettingsEntry {
  return {
    sessionId: "s-1",
    lastTurn: {
      sessionId: "s-1",
      turn: { sessionId: "s-1", sessionFile: "/sessions/s-1.jsonl", workspaceDir: "/w", ...turn },
      request: { startedAt: 1, provider: "anthropic", model: "claude-test", promptTokens: 100_000 }, // secret-scan-ok -- token count
    },
    ...over,
  };
}

/** The operator typing in the web chat, as chat.send runs it. */
const OPERATOR_IN_WEB_CHAT = {
  trigger: "user",
  senderIsOwner: true,
  messageChannel: "webchat",
  inputProvenance: { kind: "external_user", sourceChannel: "webchat" },
};
/** The owner writing to their own agent on Telegram, as the channel's dispatch runs it. */
const OWNER_ON_TELEGRAM = {
  trigger: "user",
  senderIsOwner: true,
  messageChannel: "telegram",
  inputProvenance: { kind: "external_user", sourceChannel: "telegram" },
};

/** The mark the runtime stores with the operator's own turn (run/session-last-turn-store.ts). */
const OPERATOR_WROTE = { operatorTurnAt: 1_795_000_000_000 };

describe("isCompactionIdleOnByDefault", () => {
  it.each([
    { name: "the operator's own web chat", key: CHAT, entry: lastTurnBy(OPERATOR_IN_WEB_CHAT), on: true },
    {
      name: "the owner's own direct chat on a channel",
      key: "agent:main:telegram:direct:42",
      entry: lastTurnBy(OWNER_ON_TELEGRAM, { chatType: "direct" }),
      on: true,
    },
    {
      name: "a contact's direct chat on a channel",
      key: "agent:main:telegram:direct:77",
      entry: lastTurnBy({ ...OWNER_ON_TELEGRAM, senderIsOwner: false }, { chatType: "direct" }),
      on: false,
    },
    {
      name: "a group on a channel, even when the owner spoke last",
      key: "agent:main:telegram:group:-100",
      entry: lastTurnBy({ ...OWNER_ON_TELEGRAM, groupId: "-100" }, { chatType: "group" }),
      on: false,
    },
    {
      name: "a chat an app on the HTTP API made",
      key: "agent:main:openai:5f7c",
      entry: lastTurnBy({
        ...OPERATOR_IN_WEB_CHAT,
        inputProvenance: { kind: "external_user", sourceChannel: "openai-http" },
      }),
      on: false,
    },
    {
      name: "a chat an app on the responses API made under a key it chose",
      key: CHAT,
      entry: lastTurnBy({
        ...OPERATOR_IN_WEB_CHAT,
        inputProvenance: { kind: "external_user", sourceChannel: "openresponses-http" },
      }),
      on: false,
    },
    {
      name: "a hook's session, which runs as a scheduled run does",
      key: "agent:main:hook:2c9e",
      entry: lastTurnBy({ trigger: "cron", senderIsOwner: true }),
      on: false,
    },
    {
      name: "a chat another instance opened",
      key: CHAT,
      entry: lastTurnBy({ trigger: "user", inputProvenance: { kind: "remote_peer", sourceChannel: "a2a" } }),
      on: false,
    },
    {
      name: "a chat a coding harness drives",
      key: "agent:main:mcp:default:direct:key-1",
      entry: lastTurnBy({ ...OPERATOR_IN_WEB_CHAT, inputProvenance: { kind: "external_user", sourceChannel: "mcp" } }),
      on: false,
    },
    {
      name: "a chat another agent's session wrote to last, where the operator never wrote",
      key: CHAT,
      entry: lastTurnBy({ ...OPERATOR_IN_WEB_CHAT, inputProvenance: { kind: "inter_session" } }),
      on: false,
    },
    // A-1127-03 (Frank, 27 Nov 2026 00:38, "idle chat should be the new default mode for chats"): a person's chat
    // stays theirs when an agent writes into it or a scheduled run is the last turn.
    {
      name: "the operator's chat another agent's session wrote to last",
      key: CHAT,
      entry: lastTurnBy({ ...OPERATOR_IN_WEB_CHAT, inputProvenance: { kind: "inter_session" } }, OPERATOR_WROTE),
      on: true,
    },
    {
      name: "the operator's chat a scheduled run wrote to last",
      key: CHAT,
      entry: lastTurnBy({ trigger: "cron", senderIsOwner: true }, OPERATOR_WROTE),
      on: true,
    },
    {
      name: "the operator's chat a contact wrote to last",
      key: "agent:main:telegram:direct:42",
      entry: lastTurnBy({ ...OWNER_ON_TELEGRAM, senderIsOwner: false }, { chatType: "direct", ...OPERATOR_WROTE }),
      on: false,
    },
    {
      name: "the operator's chat an app on the HTTP API wrote to last",
      key: CHAT,
      entry: lastTurnBy(
        { ...OPERATOR_IN_WEB_CHAT, inputProvenance: { kind: "external_user", sourceChannel: "openai-http" } },
        OPERATOR_WROTE,
      ),
      on: false,
    },
    {
      name: "the operator's chat another instance wrote to last",
      key: CHAT,
      entry: lastTurnBy(
        { trigger: "user", inputProvenance: { kind: "remote_peer", sourceChannel: "a2a" } },
        OPERATOR_WROTE,
      ),
      on: false,
    },
    {
      name: "a group the operator once wrote in, an agent last",
      key: "agent:main:telegram:group:-100",
      entry: lastTurnBy(
        { ...OPERATOR_IN_WEB_CHAT, inputProvenance: { kind: "inter_session" } },
        { chatType: "group", ...OPERATOR_WROTE },
      ),
      on: false,
    },
    {
      name: "a sub-agent's session the operator wrote in",
      key: "agent:main:subagent:worker",
      entry: lastTurnBy({ ...OPERATOR_IN_WEB_CHAT, inputProvenance: { kind: "inter_session" } }, OPERATOR_WROTE),
      on: false,
    },
    { name: "a chat with no last turn yet", key: CHAT, entry: undefined, on: false },
    {
      name: "a chat whose last turn was on an earlier transcript",
      key: CHAT,
      entry: lastTurnBy(OPERATOR_IN_WEB_CHAT, { sessionId: "s-2" }),
      on: false,
    },
    {
      name: "a sub-agent's session",
      key: "agent:main:subagent:worker",
      entry: lastTurnBy(OPERATOR_IN_WEB_CHAT),
      on: false,
    },
    {
      name: "an ACP harness's session",
      key: "agent:main:acp:codex",
      entry: lastTurnBy(OPERATOR_IN_WEB_CHAT),
      on: false,
    },
    {
      name: "a scheduled task's run",
      key: "agent:main:cron:nightly:run:abc",
      entry: lastTurnBy(OPERATOR_IN_WEB_CHAT),
      on: false,
    },
    { name: "a flow run", key: "agent:main:flowdown:run-1", entry: lastTurnBy(OPERATOR_IN_WEB_CHAT), on: false },
    {
      name: "a chat an agent opened as a teammate",
      key: CHAT,
      entry: lastTurnBy(OPERATOR_IN_WEB_CHAT, { spawnedBy: "agent:main:main" }),
      on: false,
    },
    {
      name: "a chat made under another",
      key: CHAT,
      entry: lastTurnBy(OPERATOR_IN_WEB_CHAT, { parentSessionKey: "agent:main:main" }),
      on: false,
    },
    {
      name: "a chat stamped below the top of its team",
      key: CHAT,
      entry: lastTurnBy(OPERATOR_IN_WEB_CHAT, { spawnDepth: 1 }),
      on: false,
    },
    { name: "a run with no session", key: undefined, entry: lastTurnBy(OPERATOR_IN_WEB_CHAT), on: false },
  ])("is $on for $name", ({ key, entry, on }) => {
    expect(isCompactionIdleOnByDefault(key, entry)).toBe(on);
  });

  // A-1127-03, the Arc lead's list: idle summarises by default in every chat a person starts, at 30%, and stays off in
  // every session an agent starts unless its own setting or the configuration turns it on.
  const AN_AGENT_LAST = { ...OPERATOR_IN_WEB_CHAT, inputProvenance: { kind: "inter_session" } };
  it.each([
    { name: "the main web chat", key: "agent:main:main" },
    { name: "the Help sidebar's chat", key: "agent:main:aa:5d1c0a52-7b0e-4c37-9a51-0f3c2f3b9e11" },
    { name: "a person's chat with another agent", key: "agent:arc-coder:aa:0b6f4c8e-2f1d-4f6a-8d0e-3c9b1a7e5f20" },
  ])("is on at 30% for $name, by the operator's turn and after an agent's message", ({ key }) => {
    for (const entry of [lastTurnBy(OPERATOR_IN_WEB_CHAT, OPERATOR_WROTE), lastTurnBy(AN_AGENT_LAST, OPERATOR_WROTE)]) {
      expect(resolveCompactionSettings({ config: undefined, sessionKey: key, entry }).idle).toEqual({
        enabled: true,
        percent: 30,
      });
    }
  });

  it.each([
    { name: "a sub-agent's session", key: "agent:arc-coder:subagent:a2a-3f2b", over: {} },
    { name: "a teammate start", key: "agent:main:aa:7a1e", over: { spawnedBy: "agent:arc-manager:main" } },
    { name: "a coding harness's chat", key: "agent:arc-coder:acp:09c5c458", over: {} },
    { name: "a scheduled run", key: "agent:main:cron:nightly:run:abc", over: {} },
  ])("stays off for $name unless set", ({ key, over }) => {
    const entry = lastTurnBy(AN_AGENT_LAST, over);
    expect(resolveCompactionSettings({ config: undefined, sessionKey: key, entry }).idle.enabled).toBe(false);
    const set = { ...entry, compaction: { idle: { enabled: true, percent: 35 } } };
    expect(resolveCompactionSettings({ config: undefined, sessionKey: key, entry: set }).idle).toEqual({
      enabled: true,
      percent: 35,
    });
  });

  it("still lets a session's own setting turn idle on for a chat driven from outside", () => {
    const outside = lastTurnBy(
      { ...OWNER_ON_TELEGRAM, senderIsOwner: false },
      { compaction: { idle: { enabled: true } } },
    );
    const resolved = resolveCompactionSettings({
      config: undefined,
      sessionKey: "agent:main:telegram:direct:77",
      entry: outside,
    });
    expect(resolved.idle.enabled).toBe(true);
    expect(resolved.source.idleEnabled).toBe("session");
  });

  it("counts the owner's direct Telegram or pre-provenance webchat turn on agent:main:main without inputProvenance", () => {
    const telegramOwnerDm = lastTurnBy(
      { trigger: "user", senderIsOwner: true, messageProvider: "telegram" },
      { chatType: "direct" },
    );
    expect(
      resolveCompactionSettings({ config: undefined, sessionKey: "agent:main:main", entry: telegramOwnerDm }),
    ).toMatchObject({
      idle: { enabled: true, percent: 30 },
      source: { idleEnabled: "default", idlePercent: "default" },
    });

    const olderWebchat = lastTurnBy({ trigger: "user", senderIsOwner: true, messageChannel: "webchat" });
    expect(isCompactionIdleOnByDefault("agent:main:aa:f348cfe4-f672-4a16-9319-73987be4af04", olderWebchat)).toBe(true);
  });

  it.each([
    { name: "missing channel and provider", turn: { trigger: "user", senderIsOwner: true }, over: {} },
    {
      name: "mcp without inputProvenance",
      turn: { trigger: "user", senderIsOwner: true, messageChannel: "mcp" },
      over: {},
    },
    {
      name: "openai-http without inputProvenance",
      turn: { trigger: "user", senderIsOwner: true, messageChannel: "openai-http" },
      over: {},
    },
    {
      name: "a2a without inputProvenance",
      turn: { trigger: "user", senderIsOwner: true, messageProvider: "a2a" },
      over: {},
    },
    {
      name: "non-owner Telegram DM without inputProvenance",
      turn: { trigger: "user", senderIsOwner: false, messageProvider: "telegram" },
      over: { chatType: "direct" as const },
    },
    {
      name: "owner Telegram group without inputProvenance",
      turn: { trigger: "user", senderIsOwner: true, messageProvider: "telegram", groupId: "-100" },
      over: { chatType: "group" as const },
    },
  ])("does not count $name as the operator's own", ({ turn, over }) => {
    expect(isCompactionIdleOnByDefault("agent:main:main", lastTurnBy(turn, over))).toBe(false);
  });

  it("counts the Admin assistant (Help / Site Assist) chat as the operator's own at 30% from default", () => {
    const adminChatKey = "agent:main:aa:8467f7ec-2e2e-40bf-be24-a24bd3cea2b6";
    const resolved = resolveCompactionSettings({
      config: undefined,
      sessionKey: adminChatKey,
      entry: lastTurnBy(OPERATOR_IN_WEB_CHAT, OPERATOR_WROTE),
    });
    expect(resolved.idle).toEqual({ enabled: true, percent: 30 });
    expect(resolved.source).toMatchObject({ idleEnabled: "default", idlePercent: "default" });
  });
});

describe("isArcOperatorChat and an arc operator chat's defaults: 65%, and idle at 30%", () => {
  const ARC_CHAT = "agent:main:aa:2fc3bbe1-d0af-4d1f-a577-9d9ebdaf2a96";
  const ARC_SKILL_PIN = {
    id: "pin-arc",
    kind: "skill" as const,
    value: ARC_OPERATOR_CHAT_SKILL,
    by: { operator: true as const },
    at: 1_795_850_000_000,
  };

  it("takes both from the built-in defaults when the top chat carries an active arc-operator-chat skill pin", () => {
    const entry = lastTurnBy(OPERATOR_IN_WEB_CHAT, {
      ...OPERATOR_WROTE,
      pins: [ARC_SKILL_PIN],
      loadedSkills: [ARC_OPERATOR_CHAT_SKILL],
    });
    expect(isArcOperatorChat(ARC_CHAT, entry)).toBe(true);
    const resolved = resolveCompactionSettings({ config: undefined, sessionKey: ARC_CHAT, entry });
    expect(resolved).toEqual({
      trigger: { percent: 65 },
      summary: { tokens: 10_000 },
      idle: { enabled: true, percent: 30 },
      source: { trigger: "default", summary: "default", idleEnabled: "default", idlePercent: "default" },
    });
  });

  it("takes them for an approved arc top chat or pre-17 Nov top chat with arcTeamsLed", () => {
    const approved = lastTurnBy(OPERATOR_IN_WEB_CHAT, { ...OPERATOR_WROTE, arcApprovedAt: 1_795_850_000_000 });
    expect(resolveCompactionSettings({ config: undefined, sessionKey: ARC_CHAT, entry: approved })).toMatchObject({
      trigger: { percent: 65 },
      idle: { enabled: true, percent: 30 },
      source: { trigger: "default", idleEnabled: "default", idlePercent: "default" },
    });

    const pre17NovTop = lastTurnBy(OPERATOR_IN_WEB_CHAT, { ...OPERATOR_WROTE, arcTeamsLed: ["arc-1"] });
    expect(isArcOperatorChat(ARC_CHAT, pre17NovTop)).toBe(true);
    expect(resolveCompactionSettings({ config: undefined, sessionKey: ARC_CHAT, entry: pre17NovTop })).toMatchObject({
      trigger: { percent: 65 },
      idle: { enabled: true, percent: 30 },
    });
  });

  it("lets config and session overrides win over the arc operator defaults", () => {
    const entry = lastTurnBy(OPERATOR_IN_WEB_CHAT, {
      ...OPERATOR_WROTE,
      pins: [ARC_SKILL_PIN],
      loadedSkills: [ARC_OPERATOR_CHAT_SKILL],
    });
    const fromConfig = resolveCompactionSettings({
      config: configWith({ trigger: { percent: 85 }, idle: { percent: 45 } }),
      sessionKey: ARC_CHAT,
      entry,
    });
    expect(fromConfig.idle).toEqual({ enabled: true, percent: 45 });
    expect(fromConfig.trigger).toEqual({ percent: 85 });
    expect(fromConfig.source).toMatchObject({ trigger: "config", idleEnabled: "default", idlePercent: "config" });

    const fromSession = resolveCompactionSettings({
      config: configWith({ trigger: { percent: 85 }, idle: { percent: 45 } }),
      sessionKey: ARC_CHAT,
      entry: { ...entry, compaction: { trigger: { percent: 50 }, idle: { percent: 75 } } },
    });
    expect(fromSession.idle).toEqual({ enabled: true, percent: 75 });
    expect(fromSession.trigger).toEqual({ percent: 50 });
    expect(fromSession.source).toMatchObject({ trigger: "session", idlePercent: "session" });
  });

  it("keeps a lead at the settings its arc started it with", () => {
    const lead = lastTurnBy(OPERATOR_IN_WEB_CHAT, {
      reportsTo: ARC_CHAT,
      arcTeam: "arc-1",
      role: "manager",
      compaction: { trigger: { percent: 90 }, idle: { enabled: true, percent: 60 } },
    });
    expect(
      resolveCompactionSettings({ config: undefined, sessionKey: "agent:arc-lead:subagent:lead-1", entry: lead }),
    ).toMatchObject({ trigger: { percent: 90 }, idle: { enabled: true, percent: 60 } });
  });

  it.each([
    {
      name: "a division lead with arcTeamsLed, arcTeam, role, and reportsTo",
      key: "agent:arc-lead:aa:lead-1",
      entry: lastTurnBy(OPERATOR_IN_WEB_CHAT, {
        ...OPERATOR_WROTE,
        reportsTo: ARC_CHAT,
        arcTeam: "arc-1",
        role: "manager",
        arcTeamsLed: ["div-runtime"],
      }),
    },
    {
      name: "a worker or sub-agent carrying the pin",
      key: "agent:main:subagent:worker-1",
      entry: lastTurnBy(OPERATOR_IN_WEB_CHAT, {
        ...OPERATOR_WROTE,
        pins: [ARC_SKILL_PIN],
        loadedSkills: [ARC_OPERATOR_CHAT_SKILL],
      }),
    },
    {
      name: "a chat whose arc-operator-chat pin was dropped from loadedSkills",
      key: ARC_CHAT,
      entry: lastTurnBy(OPERATOR_IN_WEB_CHAT, {
        ...OPERATOR_WROTE,
        pins: [ARC_SKILL_PIN],
        loadedSkills: ["other-skill"],
      }),
    },
    {
      name: "a plain operator chat with no arc marker",
      key: CHAT,
      entry: lastTurnBy(OPERATOR_IN_WEB_CHAT, OPERATOR_WROTE),
    },
    {
      name: "an ACP harness session",
      key: "agent:main:acp:harness-1",
      entry: lastTurnBy(OPERATOR_IN_WEB_CHAT, {
        ...OPERATOR_WROTE,
        arcApprovedAt: 1_795_850_000_000,
      }),
    },
    {
      name: "an HTTP API session key",
      key: "agent:main:openai:req-1",
      entry: lastTurnBy(OPERATOR_IN_WEB_CHAT, {
        ...OPERATOR_WROTE,
        arcApprovedAt: 1_795_850_000_000,
      }),
    },
  ])("does not misfire on $name", ({ key, entry }) => {
    expect(isArcOperatorChat(key, entry)).toBe(false);
    expect(resolveCompactionSettings({ config: undefined, sessionKey: key, entry }).trigger).toEqual({ percent: 95 });
  });
});
