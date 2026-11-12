import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import {
  compactionSummaryTokens,
  isCompactionIdleOnByDefault,
  resolveCompactionSettings,
} from "./compaction-settings.js";

const CHAT = "agent:main:chat:one";

function configWith(compaction: Record<string, unknown>): PlayerOneConfig {
  return { agents: { defaults: { compaction } } } as PlayerOneConfig;
}

describe("resolveCompactionSettings", () => {
  it("gives the built-in defaults when neither the session nor the configuration sets anything", () => {
    expect(resolveCompactionSettings({ config: undefined, sessionKey: CHAT })).toEqual({
      trigger: { percent: 95 },
      summary: { tokens: 10_000 },
      idle: { enabled: true, percent: 40 },
      source: { trigger: "default", summary: "default", idleEnabled: "default", idlePercent: "default" },
    });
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

    expect(resolved.idle).toEqual({ enabled: true, percent: 40 });
    expect(resolved.source.idleEnabled).toBe("config");
  });
});

describe("isCompactionIdleOnByDefault", () => {
  it.each([
    { name: "the operator's own chat", key: CHAT, entry: undefined, on: true },
    { name: "a chat on an outside channel", key: "agent:main:telegram:dm:42", entry: undefined, on: true },
    { name: "a sub-agent's session", key: "agent:main:subagent:worker", entry: undefined, on: false },
    { name: "an ACP harness's session", key: "agent:main:acp:codex", entry: undefined, on: false },
    { name: "a scheduled task's run", key: "agent:main:cron:nightly:run:abc", entry: undefined, on: false },
    { name: "a flow run", key: "agent:main:flowdown:run-1", entry: undefined, on: false },
    { name: "a chat an agent opened as a teammate", key: CHAT, entry: { spawnedBy: "agent:main:main" }, on: false },
    { name: "a chat made under another", key: CHAT, entry: { parentSessionKey: "agent:main:main" }, on: false },
    { name: "a chat stamped below the top of its team", key: CHAT, entry: { spawnDepth: 1 }, on: false },
    { name: "a run with no session", key: undefined, entry: undefined, on: false },
  ])("is $on for $name", ({ key, entry, on }) => {
    expect(isCompactionIdleOnByDefault(key, entry)).toBe(on);
  });
});

describe("compactionSummaryTokens", () => {
  it("gives a fixed size as it is, whatever the window", () => {
    expect(compactionSummaryTokens({ tokens: 12_000 }, 200_000)).toBe(12_000);
  });

  it("takes a percentage of the whole window, with no base offset", () => {
    expect(compactionSummaryTokens({ percent: 10 }, 200_000)).toBe(20_000);
    expect(compactionSummaryTokens({ percent: 10 }, 1_000_000)).toBe(100_000);
  });
});
