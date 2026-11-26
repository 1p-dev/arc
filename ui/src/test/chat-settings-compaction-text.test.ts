// The compaction tab's words and its pure rules: what each sentence says, how a typed number is read, and
// what a patch does to a chat's own record (which the tab shows at once, before the writer answers).

import { describe, expect, it } from "vitest";
import {
  IDLE_PERCENT_RANGE,
  SUMMARY_PERCENT_RANGE,
  TRIGGER_PERCENT_RANGE,
} from "@/components/chat-settings/compaction/compaction-limits";
import { applyCompactionPatch, readStoredCompaction } from "@/components/chat-settings/compaction/compaction-patch";
import {
  baseFigure,
  cacheLifetimeText,
  defaultWithSource,
  describeIdle,
  describeSummary,
  describeTrigger,
  formatDuration,
  formatWhen,
  idleCheckLines,
  idleFigure,
  idleIsBlocked,
  idleReasonText,
  notApplicableText,
  parseWhole,
  rangeProblem,
  roughTokens,
  summaryClampText,
  summaryFigure,
  triggerClampText,
  triggerFigure,
} from "@/components/chat-settings/compaction/compaction-text";
import type { CompactionEffective, IdleInfo } from "@/components/chat-settings/compaction/compaction-types";

const EFFECTIVE: CompactionEffective = {
  model: "claude-sonnet-5-5",
  windowTokens: 200_000,
  baseTokens: 20_400,
  baseMeasured: false,
  trigger: { tokens: 191_234, clamp: null, impossible: false },
  summary: { tokens: 20_000, clamp: null },
  idleThresholdTokens: 92_000,
};

const IDLE: IdleInfo = {
  applies: true,
  why: null,
  cacheLifetime: { kind: "ms", ms: 3_600_000 },
  route: { provider: "anthropic", model: "claude-sonnet-5-5" },
  minimumCacheLifetimeMs: 1_800_000,
  hasLastRequest: true,
  lastRequestStartedAt: 1_700_000_000_000,
  lastRequestPromptTokens: 60_000,
  nextCheckAt: null,
  lastCheck: null,
};

describe("rounding tokens", () => {
  it.each([
    [191_234, "191,000"],
    [9_999, "10,000"],
    [9_940, "9,900"],
    [1_049, "1,000"],
    [999, "999"],
    [0, "0"],
    [1_000_000, "1,000,000"],
  ])("%i reads as about %s", (tokens, text) => {
    expect(roughTokens(tokens)).toBe(text);
  });
});

describe("the setting names", () => {
  it("names a trigger, a summary size and idle", () => {
    expect(describeTrigger("full")).toBe("When full");
    expect(describeTrigger({ percent: 80 })).toBe("80%");
    expect(describeSummary({ tokens: 10_000 })).toBe("10,000 tokens");
    expect(describeSummary({ percent: 20 })).toBe("20% of the window");
    expect(describeIdle({ enabled: true, percent: 60 })).toBe("On, past 60%");
    expect(describeIdle({ enabled: false, percent: 60 })).toBe("Off");
  });

  it("says a default is the instance's own only when any of its sources is the configuration", () => {
    expect(defaultWithSource("95%")).toBe("95%");
    expect(defaultWithSource("95%", "default")).toBe("95%");
    expect(defaultWithSource("95%", "config")).toBe("95%, set for this instance");
    expect(defaultWithSource("On, past 60%", "default", "config")).toBe("On, past 60%, set for this instance");
  });
});

describe("what the settings come to", () => {
  it("says where a percentage trigger compacts and where when-full does", () => {
    expect(triggerFigure(EFFECTIVE, { percent: 95 })).toBe(
      "Compacts at about 191,000 of 200,000 tokens on claude-sonnet-5-5.",
    );
    expect(triggerFigure(EFFECTIVE, "full")).toBe(
      "Compacts only when a request no longer fits, at about 191,000 of 200,000 tokens on claude-sonnet-5-5.",
    );
  });

  it("says whether the base prompt was counted or assumed", () => {
    expect(baseFigure(EFFECTIVE)).toBe(
      "The base prompt is about 20,000 tokens, an estimate until this chat has sent a request.",
    );
    expect(baseFigure({ ...EFFECTIVE, baseMeasured: true })).toBe(
      "The base prompt is about 20,000 tokens, as the provider counted it.",
    );
  });

  it("says what a summary asks for, with its share of the window when it was a share and not moved", () => {
    expect(summaryFigure(EFFECTIVE, { tokens: 20_000 })).toBe("Asks for about 20,000 tokens on claude-sonnet-5-5.");
    expect(summaryFigure(EFFECTIVE, { percent: 10 })).toBe(
      "Asks for about 20,000 tokens, 10% of the 200,000-token window.",
    );
    expect(
      summaryFigure(
        {
          ...EFFECTIVE,
          summary: { tokens: 8_192, clamp: { reason: "model_output_limit", requestedTokens: 20_000, outputLimitTokens: 16_384 } },
        },
        { percent: 10 },
      ),
    ).toBe("Asks for about 8,200 tokens on claude-sonnet-5-5.");
  });

  it("gives both reasons a trigger moves", () => {
    expect(triggerClampText({ reason: "no_room_to_free", requestedTokens: 56_000 }, 62_000)).toBe(
      "Raised from about 56,000 to about 62,000 tokens. A compaction has to free something, so it cannot start below the base prompt, the part kept word for word and the summary together.",
    );
    expect(triggerClampText({ reason: "past_window", requestedTokens: 250_000 }, 200_000)).toBe(
      "Lowered from about 250,000 to about 200,000 tokens, the most this model's window holds.",
    );
  });

  it("says a summary is lowered because the reply must fit the limit and also leave room to think, not because the limit is the size", () => {
    expect(
      summaryClampText({ reason: "model_output_limit", requestedTokens: 120_000, outputLimitTokens: 64_000 }, 54_000),
    ).toBe(
      "Lowered from about 120,000 to about 54,000 tokens. This model can write about 64,000 tokens in one reply, and the reply also needs room to think before it writes the summary.",
    );
    expect(
      summaryClampText({ reason: "model_output_limit", requestedTokens: 120_000, outputLimitTokens: null }, 54_000),
    ).toBe(
      "Lowered from about 120,000 to about 54,000 tokens. The model's reply limit is lower, and the reply also needs room to think before it writes the summary.",
    );
  });

  it("says why the trigger and summary settings do not apply", () => {
    expect(notApplicableText("memory_session")).toMatch(/memory system.*do not apply/);
    expect(notApplicableText("server_compaction")).toBe(
      "The provider compacts this conversation on its own server, so these settings do not apply.",
    );
    expect(notApplicableText("native_mode")).toMatch(/manages its own context.*do not apply/);
    expect(notApplicableText(null)).toBe("These settings do not decide when this chat is compacted.");
  });
});

describe("a duration", () => {
  it.each([
    [300_000, "5 minutes"],
    [60_000, "1 minute"],
    [10_000, "1 minute"],
    [5_400_000, "90 minutes"],
    [3_600_000, "1 hour"],
    [7_200_000, "2 hours"],
    [1_800_000, "30 minutes"],
  ])("%i ms reads as %s", (ms, text) => {
    expect(formatDuration(ms)).toBe(text);
  });
});

describe("idle compaction's reason and cache", () => {
  const off = (why: IdleInfo["why"], over: Partial<IdleInfo> = {}): IdleInfo => ({
    ...IDLE,
    applies: false,
    why,
    ...over,
  });

  it("is blocked for every reason but the chat's own setting and its kind's default", () => {
    expect(idleIsBlocked(IDLE)).toBe(false);
    expect(idleIsBlocked(off("off"))).toBe(false);
    expect(idleIsBlocked(off("chat_kind"))).toBe(false);
    for (const why of [
      "cache_none",
      "cache_unknown",
      "cache_too_short",
      "server_compaction",
      "memory_session",
      "native_mode",
      "history_limited",
      "other",
    ] as const) {
      expect(idleIsBlocked(off(why)), why).toBe(true);
    }
  });

  it("says nothing of a setting that is only off, and explains a kind's default", () => {
    expect(idleReasonText(IDLE)).toBeNull();
    expect(idleReasonText(off("off"))).toBeNull();
    expect(idleReasonText(off("chat_kind"))).toMatch(/^Idle compaction is off by default for chats you don't type in yourself, such as helper chats/);
  });

  it("says a chat with no request yet has idle off until its first message, not that it is plainly off", () => {
    const fresh = idleReasonText(off("chat_kind", { hasLastRequest: false }));
    expect(fresh).toBe(
      "Idle compaction is off until this chat's first message. After that it is on for chats you use directly, and off for helper chats and scheduled tasks.",
    );
    // Only for the built-in default: a reason that is not the chat's kind says what it says.
    expect(idleReasonText(off("cache_none", { hasLastRequest: false }))).toBe(
      "Not available for this model. It has no cache, so idle compaction would save nothing.",
    );
  });

  it("gives the cache's length and the shortest worth it when the cache is too short", () => {
    expect(idleReasonText(off("cache_too_short", { cacheLifetime: { kind: "ms", ms: 300_000 } }))).toBe(
      "Not available for this model. Its cache lasts about 5 minutes, but idle compaction needs at least 30 minutes, or it would compact a chat you are still reading.",
    );
    expect(idleReasonText(off("cache_too_short", { cacheLifetime: { kind: "unknown" } }))).toBe(
      "Not available for this model. Its cache is too short for idle compaction to save anything.",
    );
  });

  it("gives each other reason in words", () => {
    expect(idleReasonText(off("cache_unknown"))).toBe("Idle compaction isn't available: this model doesn't support it.");
    expect(idleReasonText(off("cache_none"))).toBe(
      "Not available for this model. It has no cache, so idle compaction would save nothing.",
    );
    expect(idleReasonText(off("server_compaction"))).toBe(
      "Not needed here. The provider compacts this conversation on its own server.",
    );
    expect(idleReasonText(off("memory_session"))).toBe(
      "Not used here. This chat belongs to Player One's memory system, which looks after its own context.",
    );
    expect(idleReasonText(off("native_mode"))).toBe(
      "Not used here. This chat runs in a mode that looks after its own context.",
    );
    expect(idleReasonText(off("history_limited"))).toBe(
      "Not used here. This chat's channel shows only part of the conversation, so compacting it while idle would hide what you can still see.",
    );
    expect(idleReasonText(off("other"))).toBe("Idle compaction is not available for this chat right now.");
  });

  it("says the shortest cache idle compaction needs from the runtime's figure, not one of its own", () => {
    expect(
      idleReasonText(off("cache_too_short", { cacheLifetime: { kind: "ms", ms: 300_000 }, minimumCacheLifetimeMs: 3_600_000 })),
    ).toMatch(/needs at least 1 hour,/);
  });

  it("says in one short line that the model's family does not support idle compaction where the cache's lifetime is not known", () => {
    const unknown = (provider: string, model: string) => off("cache_unknown", { route: { provider, model } });
    expect(idleReasonText(unknown("openai-codex", "gpt-5.5"))).toBe("Idle compaction isn't available: GPT doesn't support it.");
    expect(idleReasonText(unknown("google", "gemini-4-carbon"))).toBe("Idle compaction isn't available: Gemini doesn't support it.");
    expect(idleReasonText(unknown("xai", "grok-4"))).toBe("Idle compaction isn't available: Grok doesn't support it.");
    // No familiar name: this model.
    expect(idleReasonText(unknown("test-provider", "small-model"))).toBe("Idle compaction isn't available: this model doesn't support it.");
    expect(idleReasonText(off("cache_unknown", { route: null }))).toBe("Idle compaction isn't available: this model doesn't support it.");
    // Nothing of the cache is explained, no other model is suggested, and no lifetime is said beside it.
    const line = idleReasonText(unknown("openai-codex", "gpt-5.5")) ?? "";
    expect(line).not.toMatch(/cache|minutes|hour|Claude|Anthropic|OpenAI|works with|choose/i);
    expect(cacheLifetimeText(unknown("openai-codex", "gpt-5.5"))).toBeNull();
    expect(cacheLifetimeText({ ...unknown("openai-codex", "gpt-5.5"), cacheLifetime: { kind: "ms", ms: 3_600_000 } })).toBeNull();
  });

  it("opens each reason about the model, or about the chat, so a person can tell which to change", () => {
    for (const why of ["cache_none", "cache_too_short"] as const) {
      expect(idleReasonText(off(why)), why).toMatch(/^Not available for this model\./);
    }
    // A cache whose lifetime is not known is the one line that names the model's family (above).
    expect(idleReasonText(off("cache_unknown"))).toMatch(/^Idle compaction isn't available: /);
    for (const why of ["memory_session", "native_mode", "history_limited"] as const) {
      expect(idleReasonText(off(why)), why).toMatch(/^Not used here\./);
    }
    expect(idleReasonText(off("server_compaction"))).toMatch(/^Not needed here\./);
    // Nothing in them is the runtime's own jargon.
    for (const why of ["cache_none", "cache_unknown", "cache_too_short", "chat_kind", "memory_session", "native_mode", "history_limited"] as const) {
      expect(idleReasonText(off(why)), why).not.toMatch(/\broute\b/i);
    }
  });

  it("says how long the cache lasts beside the reason, unless the reason already says it or there is none to say", () => {
    expect(cacheLifetimeText(IDLE)).toBe("This model's cache lasts about 1 hour.");
    expect(cacheLifetimeText(off("off"))).toBe("This model's cache lasts about 1 hour.");
    expect(cacheLifetimeText(off("cache_too_short"))).toBeNull();
    expect(cacheLifetimeText(off("server_compaction"))).toBeNull();
    expect(cacheLifetimeText(off("memory_session"))).toBeNull();
    expect(cacheLifetimeText(off("native_mode"))).toBeNull();
    expect(cacheLifetimeText(off("history_limited"))).toBeNull();
    expect(cacheLifetimeText(off("cache_unknown", { cacheLifetime: { kind: "unknown" } }))).toBeNull();
    expect(cacheLifetimeText(off("cache_none", { cacheLifetime: { kind: "none" } }))).toBeNull();
  });

  it("says what conversation size idle compacts above", () => {
    expect(idleFigure(92_000)).toBe("Compacts a conversation that has passed about 92,000 tokens.");
  });
});

describe("the idle checks", () => {
  const NOW = new Date("2026-11-13T12:00:00.000Z");
  const at = (iso: string) => new Date(iso).getTime();

  it("gives today's time bare and another day's with its date", () => {
    expect(formatWhen(at("2026-11-13T12:30:00.000Z"), NOW)).toMatch(/\d{1,2}:\d{2}/);
    expect(formatWhen(at("2026-11-13T12:30:00.000Z"), NOW)).not.toMatch(/Nov/);
    expect(formatWhen(at("2026-11-11T09:05:00.000Z"), NOW)).toMatch(/Nov/);
    expect(formatWhen("2026-11-11T09:05:00.000Z", NOW)).toMatch(/Nov/);
    expect(formatWhen("not a time", NOW)).toBe("");
  });

  it("lists the next check only while idle applies, and the last one always, and nothing that is absent", () => {
    const lines = idleCheckLines(
      {
        ...IDLE,
        nextCheckAt: at("2026-11-13T12:54:00.000Z"),
        lastCheck: { at: at("2026-11-13T09:00:00.000Z"), outcome: "compacted" },
      },
      NOW,
    );
    expect(lines).toHaveLength(2);
    // The time is in the browser's own style (24 hours, or with AM or PM).
    expect(lines[0]).toMatch(/^Next check at \d{1,2}:\d{2}(\s?[AP]M)?\.$/i);
    expect(lines[1]).toMatch(/^Last check \d{1,2}:\d{2}(\s?[AP]M)?: compacted the chat\.$/i);

    const notApplying: IdleInfo = {
      ...IDLE,
      applies: false,
      why: "cache_none",
      nextCheckAt: at("2026-11-13T12:54:00.000Z"),
      lastCheck: { at: at("2026-11-13T09:00:00.000Z"), outcome: "skipped" },
    };
    expect(idleCheckLines(notApplying, NOW)).toEqual([expect.stringMatching(/left the chat alone\.$/)]);
    expect(idleCheckLines({ ...notApplying, lastCheck: null }, NOW)).toEqual([]);
    expect(idleCheckLines(IDLE, NOW)).toEqual([]);
  });
});

describe("a typed number", () => {
  it.each([
    ["95", TRIGGER_PERCENT_RANGE, 95],
    [" 50 ", TRIGGER_PERCENT_RANGE, 50],
    ["1", TRIGGER_PERCENT_RANGE, 1],
    ["100", TRIGGER_PERCENT_RANGE, 100],
    ["50", SUMMARY_PERCENT_RANGE, 50],
    ["20,000", { min: 1, max: 1_000_000 }, 20_000],
    ["20 000", { min: 1, max: 1_000_000 }, 20_000],
  ])("reads %j in %j as %i", (text, range, value) => {
    expect(parseWhole(text, range)).toBe(value);
  });

  it.each([
    ["", TRIGGER_PERCENT_RANGE],
    ["0", TRIGGER_PERCENT_RANGE],
    ["101", TRIGGER_PERCENT_RANGE],
    ["51", SUMMARY_PERCENT_RANGE],
    ["-5", IDLE_PERCENT_RANGE],
    ["12.5", IDLE_PERCENT_RANGE],
    ["1e2", IDLE_PERCENT_RANGE],
    ["ninety", IDLE_PERCENT_RANGE],
    ["99999999999999999999", IDLE_PERCENT_RANGE],
  ])("refuses %j in %j", (text, range) => {
    expect(parseWhole(text, range)).toBeNull();
  });

  it("names the range it takes", () => {
    expect(rangeProblem(TRIGGER_PERCENT_RANGE)).toBe("Enter a whole number from 1 to 100.");
    expect(rangeProblem({ min: 1, max: 1_000_000 })).toBe("Enter a whole number from 1 to 1,000,000.");
  });
});

describe("a chat's own record", () => {
  it("keeps only the fields that hold a valid value", () => {
    expect(
      readStoredCompaction({
        trigger: { percent: 50 },
        summary: { tokens: 0 },
        idle: { enabled: true, percent: 500, extra: 1 },
        other: "x",
      }),
    ).toEqual({ trigger: { percent: 50 }, idle: { enabled: true } });
    expect(readStoredCompaction({ trigger: "full", summary: { percent: 20 } })).toEqual({
      trigger: "full",
      summary: { percent: 20 },
    });
    expect(readStoredCompaction(undefined)).toEqual({});
    expect(readStoredCompaction([])).toEqual({});
    expect(readStoredCompaction({ trigger: "sometimes" })).toEqual({});
  });

  it("applies a patch as the writer does: a named field is set, null clears it, the rest stay", () => {
    const start = { trigger: { percent: 50 }, summary: { tokens: 5_000 }, idle: { enabled: false, percent: 60 } };

    expect(applyCompactionPatch(start, { trigger: "full" })).toEqual({ ...start, trigger: "full" });
    expect(applyCompactionPatch(start, { summary: null })).toEqual({ trigger: start.trigger, idle: start.idle });
    expect(applyCompactionPatch(start, { idle: null })).toEqual({ trigger: start.trigger, summary: start.summary });
    // Idle's two parts change on their own.
    expect(applyCompactionPatch(start, { idle: { enabled: true } })).toEqual({
      ...start,
      idle: { enabled: true, percent: 60 },
    });
    expect(applyCompactionPatch(start, { idle: { percent: null } })).toEqual({ ...start, idle: { enabled: false } });
    expect(applyCompactionPatch({ idle: { percent: 60 } }, { idle: { percent: null } })).toEqual({});
    expect(applyCompactionPatch(start, {})).toEqual(start);
    // The record it was given is left alone.
    expect(start.trigger).toEqual({ percent: 50 });
  });
});
