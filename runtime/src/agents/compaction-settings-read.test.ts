import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { type CompactionSettingsReadInputs, describeCompactionSettings } from "./compaction-settings-read.js";

// The one read of a session's compaction settings: what the chat settings
// modal and the agent's tool show. Figures are the plan's tables
// (sections/03-the-trigger.md, 04-summary-size.md, 06-idle.md).

const CHAT = "agent:main:chat:one";
const HOUR_MS = 60 * 60_000;

/** The operator's own last turn, typed in the web chat: what turns idle on by default (compaction-idle-owner.ts). */
const OPERATOR_LAST_TURN = {
  sessionId: "s1",
  turn: {
    sessionId: "s1",
    sessionFile: "/sessions/s1.jsonl",
    workspaceDir: "/w",
    trigger: "user",
    senderIsOwner: true,
    inputProvenance: { kind: "external_user", sourceChannel: "webchat" },
  },
  request: { startedAt: 1, provider: "anthropic", model: "claude-test", promptTokens: 1 },
} satisfies SessionEntry["lastTurn"];

function inputs(overrides: Partial<CompactionSettingsReadInputs> = {}): CompactionSettingsReadInputs {
  return {
    config: undefined,
    sessionKey: CHAT,
    entry: { sessionId: "s1", updatedAt: 1, lastTurn: OPERATOR_LAST_TURN } as SessionEntry,
    model: { provider: "anthropic", model: "claude-test", contextWindowTokens: 200_000, maxOutputTokens: 128_000 },
    managed: true,
    memorySession: false,
    serverCompaction: false,
    keepRecentTokens: 5_000,
    reserveTokens: 20_000,
    idleRoute: { provider: "anthropic", model: "claude-test", api: "anthropic-messages", source: "last_request" },
    idleCacheLifetime: HOUR_MS,
    ...overrides,
  };
}

function entryWith(compaction: SessionEntry["compaction"]): SessionEntry {
  return { sessionId: "s1", updatedAt: 1, lastTurn: OPERATOR_LAST_TURN, compaction } as SessionEntry;
}

describe("describeCompactionSettings: the settings, their defaults and the values in force", () => {
  it("gives the built-in defaults for a session that sets nothing, with no stored record", () => {
    const read = describeCompactionSettings(inputs());
    expect(read.stored).toBeUndefined();
    expect(read.effective).toEqual({
      trigger: { percent: 95 },
      summary: { tokens: 10_000 },
      idle: { enabled: true, percent: 60 },
      source: { trigger: "default", summary: "default", idleEnabled: "default", idlePercent: "default" },
    });
    expect(read.defaults).toEqual(read.effective);
    expect(read.applies).toBe(true);
  });

  it("shows the session's own value as stored and in force, and the default it would go back to", () => {
    const config = { agents: { defaults: { compaction: { trigger: { percent: 80 } } } } } as PlayerOneConfig;
    const read = describeCompactionSettings(
      inputs({ config, entry: entryWith({ trigger: { percent: 50 }, idle: { enabled: false } }) }),
    );
    expect(read.stored).toEqual({ trigger: { percent: 50 }, idle: { enabled: false } });
    expect(read.effective.trigger).toEqual({ percent: 50 });
    expect(read.effective.source.trigger).toBe("session");
    expect(read.effective.source.idleEnabled).toBe("session");
    expect(read.defaults.trigger).toEqual({ percent: 80 });
    expect(read.defaults.source.trigger).toBe("config");
    expect(read.defaults.idle.enabled).toBe(true);
    expect(read.defaults.source.idleEnabled).toBe("default");
  });

  it("shows what is stored as the resolver reads it: a value out of range or a field it does not know is not echoed", () => {
    const stored = {
      trigger: { percent: 0 },
      summary: { tokens: 12_000, note: "not a field" },
      idle: { enabled: true },
      extra: "<b>not a setting</b>",
    } as unknown as SessionEntry["compaction"];

    const read = describeCompactionSettings(inputs({ entry: entryWith(stored) }));

    expect(read.stored).toEqual({ summary: { tokens: 12_000 }, idle: { enabled: true } });
  });
});

describe("describeCompactionSettings: what the settings come to on the session's model", () => {
  it.each([
    { percent: 20, expected: 56_000, warning: 54_320 },
    { percent: 50, expected: 110_000, warning: 106_700 },
    { percent: 80, expected: 164_000, warning: 159_080 },
    { percent: 95, expected: 191_000, warning: 185_270 },
  ])(
    "a $percent% trigger on a 200,000-token window compacts at $expected and warns at $warning",
    ({ percent, expected, warning }) => {
      const read = describeCompactionSettings(inputs({ entry: entryWith({ trigger: { percent } }) }));
      expect(read.onModel?.trigger.requestedTokens).toBe(expected);
      expect(read.onModel?.trigger.effectiveTokens).toBe(expected);
      expect(read.onModel?.trigger.clamp).toBeUndefined();
      expect(read.onModel?.trigger.warningTokens).toBe(warning);
      expect(read.onModel?.basePromptTokens).toBe(20_000);
      expect(read.onModel?.basePromptMeasured).toBe(false);
    },
  );

  it("counts from the session's measured base", () => {
    const read = describeCompactionSettings(
      inputs({ entry: entryWith({ trigger: { percent: 50 } }), measuredBasePromptTokens: 50_000 }),
    );
    expect(read.onModel?.basePromptTokens).toBe(50_000);
    expect(read.onModel?.basePromptMeasured).toBe(true);
    expect(read.onModel?.trigger.requestedTokens).toBe(125_000);
    // Idle's 60% counts from the same base.
    expect(read.onModel?.idleThresholdTokens).toBe(140_000);
  });

  it("gives idle's threshold at 60% of the room above the base, its default", () => {
    expect(describeCompactionSettings(inputs()).onModel?.idleThresholdTokens).toBe(128_000);
    const small = inputs({ model: { provider: "p", model: "m", contextWindowTokens: 32_000 } });
    expect(describeCompactionSettings(small).onModel?.idleThresholdTokens).toBe(27_200);
  });

  it('compacts at the window when the trigger is "full", with nothing asked for', () => {
    const read = describeCompactionSettings(inputs({ entry: entryWith({ trigger: "full" }) }));
    expect(read.onModel?.trigger.requestedTokens).toBeUndefined();
    expect(read.onModel?.trigger.effectiveTokens).toBe(200_000);
    expect(read.onModel?.trigger.clamp).toBeUndefined();
  });

  it("raises a trigger below the lowest one that frees anything, and says by how much", () => {
    // 5% asks for 29,000; the base, the kept part, a 60,000 summary and the
    // minimum saving need 86,000.
    const read = describeCompactionSettings(
      inputs({ entry: entryWith({ trigger: { percent: 5 }, summary: { percent: 30 } }) }),
    );
    expect(read.onModel?.trigger).toMatchObject({
      requestedTokens: 29_000,
      effectiveTokens: 86_000,
      clamp: "raised_to_floor",
      floorTokens: 86_000,
    });
    expect(read.onModel?.trigger.reasons).toContain(
      "compaction_trigger:configured_raised_to_model_relative_viability_floor",
    );
  });

  it.each([
    { window: 200_000, summary: { tokens: 10_000 }, asked: 10_000, room: 20_000, capped: false },
    { window: 200_000, summary: { percent: 30 }, asked: 60_000, room: 70_000, capped: false },
    { window: 1_000_000, summary: { percent: 10 }, asked: 100_000, room: 110_000, capped: false },
    { window: 1_000_000, summary: { percent: 30 }, asked: 118_000, room: 128_000, capped: true },
  ])(
    "a summary of $summary on a $window-token window asks for $asked with a room of $room",
    ({ window, summary, asked, room, capped }) => {
      const read = describeCompactionSettings(
        inputs({
          entry: entryWith({ summary }),
          model: { provider: "p", model: "m", contextWindowTokens: window, maxOutputTokens: 128_000 },
        }),
      );
      expect(read.onModel?.summary).toMatchObject({
        targetTokens: asked,
        replyRoomTokens: room,
        cappedByOutputLimit: capped,
      });
    },
  );

  it("gives no figures when no model resolves for the session", () => {
    const read = describeCompactionSettings(inputs({ model: undefined, idleRoute: undefined }));
    expect(read.onModel).toBeUndefined();
    expect(read.effective.trigger).toEqual({ percent: 95 });
  });
});

describe("describeCompactionSettings: where a setting cannot apply", () => {
  it("says the settings do not apply where the provider compacts on its own server, idle included", () => {
    const read = describeCompactionSettings(inputs({ serverCompaction: true }));
    expect(read.applies).toBe(false);
    expect(read.notApplicableReason).toBe("server_compaction");
    expect(read.idle).toMatchObject({ applies: false, reason: "server_compaction" });
  });

  it("says Pi's own mode compacts at its reserve, not at the trigger", () => {
    const read = describeCompactionSettings(inputs({ managed: false }));
    expect(read.applies).toBe(false);
    expect(read.notApplicableReason).toBe("native_mode");
    expect(read.onModel?.trigger.requestedTokens).toBeUndefined();
    expect(read.onModel?.trigger.effectiveTokens).toBe(180_000);
  });

  it("keeps idle off in Pi's own mode and under a channel history limit, where a run that only compacts makes no call", () => {
    expect(describeCompactionSettings(inputs({ managed: false })).idle).toMatchObject({
      applies: false,
      reason: "native_mode",
    });
    expect(describeCompactionSettings(inputs({ historyLimited: true })).idle).toMatchObject({
      applies: false,
      reason: "history_limited",
    });
    // The provider's own compaction is named first, as for the settings.
    expect(describeCompactionSettings(inputs({ managed: false, serverCompaction: true })).idle.reason).toBe(
      "server_compaction",
    );
  });

  it("gives idle's threshold on the route idle compacts on, its window and its base", () => {
    const read = describeCompactionSettings(
      inputs({ idleRouteContextWindowTokens: 50_000, idleRouteBasePromptTokens: 20_000 }), // secret-scan-ok -- token count
    );
    // 20,000 + 60% of 30,000.
    expect(read.idle.thresholdTokens).toBe(38_000);
    expect(describeCompactionSettings(inputs()).idle.thresholdTokens).toBeUndefined();
  });

  it("keeps everything off for a memory session", () => {
    const read = describeCompactionSettings(inputs({ memorySession: true }));
    expect(read.notApplicableReason).toBe("memory_session");
    expect(read.idle).toMatchObject({ applies: false, reason: "memory_session" });
  });

  it("gives idle's reason and the route's cache, and no next or last check, which the timer adds", () => {
    const applies = describeCompactionSettings(
      inputs({ lastRequest: { startedAt: 5, provider: "anthropic", model: "claude-test", promptTokens: 120_000 } }),
    ).idle;
    expect(applies).toEqual({
      applies: true,
      route: { provider: "anthropic", model: "claude-test", api: "anthropic-messages", source: "last_request" },
      cacheLifetime: HOUR_MS,
      minimumCacheLifetimeMs: 30 * 60_000,
      lastRequest: { startedAt: 5, provider: "anthropic", model: "claude-test", promptTokens: 120_000 },
    });
    expect(describeCompactionSettings(inputs({ idleCacheLifetime: 5 * 60_000 })).idle).toMatchObject({
      applies: false,
      reason: "cache_too_short",
      cacheLifetime: 5 * 60_000,
    });
    expect(describeCompactionSettings(inputs({ sessionKey: "agent:main:subagent:worker" })).idle).toMatchObject({
      applies: false,
      reason: "chat_kind",
    });
    expect(describeCompactionSettings(inputs({ entry: entryWith({ idle: { enabled: false } }) })).idle).toMatchObject({
      applies: false,
      reason: "off",
    });
  });
});
