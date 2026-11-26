// The one adapter between the gateway's `sessions.compaction.get` and the compaction tab: what the answer
// is mapped to, what is left out when part of it is not as promised, and the request itself. The answers
// are written as the runtime sends them (private-repo/1p/plans/session-compaction-strategies/
// tasks.md, task 5.1).

import { describe, expect, it, vi } from "vitest";
import { readCompactionAnswer } from "@/components/chat-settings/compaction/compaction-answer";
import { readCompaction } from "@/components/chat-settings/compaction/compaction-read";

const EFFECTIVE = {
  trigger: { percent: 95 },
  summary: { tokens: 10_000 },
  idle: { enabled: true, percent: 60 },
  source: { trigger: "default", summary: "default", idleEnabled: "default", idlePercent: "default" },
};

const ON_MODEL = {
  provider: "anthropic",
  model: "claude-sonnet-5-5",
  contextWindowTokens: 200_000,
  maxOutputTokens: 64_000,
  basePromptTokens: 20_000,
  basePromptMeasured: true,
  trigger: {
    requestedTokens: 191_000,
    effectiveTokens: 191_000,
    warningTokens: 186_000,
    reasons: ["diagnostics for the log, never shown"],
  },
  summary: { requestedTokens: 10_000, targetTokens: 10_000, replyRoomTokens: 20_000, cappedByOutputLimit: false },
  idleThresholdTokens: 92_000,
};

const IDLE = {
  applies: true,
  route: { provider: "anthropic", model: "claude-sonnet-5-5", source: "last_request" },
  cacheLifetime: 3_600_000,
  minimumCacheLifetimeMs: 1_800_000,
};

function answer(over: Record<string, unknown> = {}) {
  return {
    ok: true,
    key: "agent:main:thread-1",
    sessionId: "s-1",
    defaults: EFFECTIVE,
    effective: EFFECTIVE,
    applies: true,
    onModel: ON_MODEL,
    idle: IDLE,
    ...over,
  };
}

describe("the compaction answer", () => {
  it("maps the chat's own record, the defaults, the figures on its model and the idle block", () => {
    const read = readCompactionAnswer(
      answer({
        stored: { trigger: { percent: 50 }, idle: { enabled: false } },
        defaults: { ...EFFECTIVE, source: { trigger: "config", summary: "default", idleEnabled: "default", idlePercent: "config" } },
      }),
    );

    expect(read).toEqual({
      stored: { trigger: { percent: 50 }, idle: { enabled: false } },
      defaults: {
        trigger: { percent: 95 },
        summary: { tokens: 10_000 },
        idle: { enabled: true, percent: 60 },
        sources: { trigger: "config", summary: "default", idleEnabled: "default", idlePercent: "config" },
      },
      applies: true,
      whyNotApplicable: null,
      effective: {
        model: "claude-sonnet-5-5",
        windowTokens: 200_000,
        baseTokens: 20_000,
        baseMeasured: true,
        trigger: { tokens: 191_000, clamp: null, impossible: false },
        summary: { tokens: 10_000, clamp: null },
        idleThresholdTokens: 92_000,
      },
      idle: {
        applies: true,
        why: null,
        cacheLifetime: { kind: "ms", ms: 3_600_000 },
        route: { provider: "anthropic", model: "claude-sonnet-5-5" },
        minimumCacheLifetimeMs: 1_800_000,
        hasLastRequest: false,
        lastRequestStartedAt: null,
        lastRequestPromptTokens: null,
        nextCheckAt: null,
        lastCheck: null,
      },
    });
  });

  it("reads the route idle would compact on, and none where the runtime names none or no model", () => {
    const route = (value: unknown) => readCompactionAnswer(answer({ idle: { ...IDLE, route: value } }))?.idle.route;
    expect(route({ provider: "openai-codex", model: "gpt-5.5", api: "openai-codex-responses", source: "last_request" })).toEqual({
      provider: "openai-codex",
      model: "gpt-5.5",
    });
    expect(route(undefined)).toBeNull();
    expect(route({ provider: "openai-codex" })).toBeNull();
    expect(route({ provider: "openai-codex", model: "  " })).toBeNull();
    expect(route("gpt-5.5")).toBeNull();
  });

  it("has no stored settings for a chat that set none", () => {
    expect(readCompactionAnswer(answer())?.stored).toEqual({});
  });

  it("has no figures when the answer has no model, and still has everything else", () => {
    const read = readCompactionAnswer(answer({ onModel: undefined }));
    expect(read?.effective).toBeNull();
    expect(read?.defaults.trigger).toEqual({ percent: 95 });
    expect(read?.idle.applies).toBe(true);
  });

  it("has no figures when the model's block is not whole", () => {
    expect(readCompactionAnswer(answer({ onModel: { ...ON_MODEL, contextWindowTokens: "200k" } }))?.effective).toBeNull();
    expect(readCompactionAnswer(answer({ onModel: { ...ON_MODEL, trigger: undefined } }))?.effective).toBeNull();
    expect(readCompactionAnswer(answer({ onModel: { ...ON_MODEL, model: 7 } }))?.effective).toBeNull();
  });

  describe("why a value was moved", () => {
    it("reads a trigger raised to its floor and one lowered to the window", () => {
      const raised = readCompactionAnswer(
        answer({
          onModel: {
            ...ON_MODEL,
            trigger: { ...ON_MODEL.trigger, requestedTokens: 56_000, effectiveTokens: 62_000, clamp: "raised_to_floor", floorTokens: 62_000 },
          },
        }),
      );
      expect(raised?.effective?.trigger).toEqual({
        tokens: 62_000,
        clamp: { reason: "no_room_to_free", requestedTokens: 56_000 },
        impossible: false,
      });

      const lowered = readCompactionAnswer(
        answer({
          onModel: {
            ...ON_MODEL,
            trigger: { ...ON_MODEL.trigger, requestedTokens: 250_000, effectiveTokens: 200_000, clamp: "lowered_to_window" },
          },
        }),
      );
      expect(lowered?.effective?.trigger.clamp).toEqual({ reason: "past_window", requestedTokens: 250_000 });
    });

    it("has no clamp for a trigger that is when full, whatever else it carries", () => {
      const read = readCompactionAnswer(
        answer({ onModel: { ...ON_MODEL, trigger: { effectiveTokens: 200_000, warningTokens: 195_000, reasons: [] } } }),
      );
      expect(read?.effective?.trigger).toEqual({ tokens: 200_000, clamp: null, impossible: false });
    });

    it("reads a base prompt that does not fit the window", () => {
      const read = readCompactionAnswer(
        answer({
          onModel: {
            ...ON_MODEL,
            trigger: { ...ON_MODEL.trigger, impossible: "base_prompt_exceeds_model_window" },
          },
        }),
      );
      expect(read?.effective?.trigger.impossible).toBe(true);
    });

    it("reads a summary size capped by the model's output limit, with what was asked for", () => {
      const read = readCompactionAnswer(
        answer({
          onModel: {
            ...ON_MODEL,
            summary: { requestedTokens: 300_000, targetTokens: 64_000, replyRoomTokens: 74_000, cappedByOutputLimit: true },
          },
        }),
      );
      expect(read?.effective?.summary).toEqual({
        tokens: 64_000,
        clamp: { reason: "model_output_limit", requestedTokens: 300_000, outputLimitTokens: 64_000 },
      });
    });

    it("has no output limit for a summary cap when the model's block does not give one", () => {
      const read = readCompactionAnswer(
        answer({
          onModel: {
            ...ON_MODEL,
            maxOutputTokens: undefined,
            summary: { requestedTokens: 300_000, targetTokens: 20_000, replyRoomTokens: 30_000, cappedByOutputLimit: true },
          },
        }),
      );
      expect(read?.effective?.summary.clamp).toEqual({
        reason: "model_output_limit",
        requestedTokens: 300_000,
        outputLimitTokens: null,
      });
    });

    it("has no clamp for a model with no output limit, whose summary is not capped", () => {
      const read = readCompactionAnswer(answer({ onModel: { ...ON_MODEL, maxOutputTokens: undefined } }));
      expect(read?.effective?.summary.clamp).toBeNull();
    });

    it("does not show the runtime's diagnostics", () => {
      expect(JSON.stringify(readCompactionAnswer(answer()))).not.toContain("diagnostics");
    });
  });

  describe("whether the settings decide compaction here", () => {
    it.each(["memory_session", "server_compaction", "native_mode"] as const)("reads %s", (reason) => {
      const read = readCompactionAnswer(answer({ applies: false, notApplicableReason: reason }));
      expect(read?.applies).toBe(false);
      expect(read?.whyNotApplicable).toBe(reason);
    });

    it("keeps a reason out of a chat they do apply to, and gives none for a reason it does not know", () => {
      expect(readCompactionAnswer(answer({ notApplicableReason: "server_compaction" }))?.whyNotApplicable).toBeNull();
      expect(readCompactionAnswer(answer({ applies: false, notApplicableReason: "new_reason" }))?.whyNotApplicable).toBeNull();
    });
  });

  describe("the idle block", () => {
    it.each([
      "server_compaction",
      "chat_kind",
      "off",
      "cache_none",
      "cache_unknown",
      "cache_too_short",
      "memory_session",
      "native_mode",
      "history_limited",
    ] as const)(
      "reads the reason %s",
      (reason) => {
        expect(readCompactionAnswer(answer({ idle: { ...IDLE, applies: false, reason } }))?.idle.why).toBe(reason);
      },
    );

    it("gives other for a reason it does not know, and none while idle applies", () => {
      expect(readCompactionAnswer(answer({ idle: { ...IDLE, applies: false, reason: "new_reason" } }))?.idle.why).toBe("other");
      expect(readCompactionAnswer(answer({ idle: { ...IDLE, applies: false } }))?.idle.why).toBe("other");
      expect(readCompactionAnswer(answer({ idle: { ...IDLE, reason: "off" } }))?.idle.why).toBeNull();
    });

    it("knows the chat has sent a request when the block gives its last one, and not when it does not", () => {
      const lastRequest = { startedAt: 1_700_000_000_000, provider: "anthropic", model: "claude-sonnet-5-5", promptTokens: 60_000 };
      expect(readCompactionAnswer(answer({ idle: { ...IDLE, lastRequest } }))?.idle.hasLastRequest).toBe(true);
      // A-1126-39: the end-of-chat cache line counts from when it started.
      expect(readCompactionAnswer(answer({ idle: { ...IDLE, lastRequest } }))?.idle.lastRequestStartedAt).toBe(1_700_000_000_000);
      expect(readCompactionAnswer(answer({ idle: IDLE }))?.idle.lastRequestStartedAt).toBeNull();
      // And shows its countdown only for a large chat, by the count the idle timer weighs.
      expect(readCompactionAnswer(answer({ idle: { ...IDLE, lastRequest } }))?.idle.lastRequestPromptTokens).toBe(60_000);
      expect(readCompactionAnswer(answer({ idle: IDLE }))?.idle.lastRequestPromptTokens).toBeNull();
      const unmeasured = { ...lastRequest, promptTokens: undefined };
      expect(readCompactionAnswer(answer({ idle: { ...IDLE, lastRequest: unmeasured } }))?.idle.lastRequestPromptTokens).toBeNull();
      expect(readCompactionAnswer(answer({ idle: IDLE }))?.idle.hasLastRequest).toBe(false);
      expect(readCompactionAnswer(answer({ idle: { ...IDLE, lastRequest: {} } }))?.idle.hasLastRequest).toBe(false);
    });

    it("reads the next and the last check, and none of the last one's reason", () => {
      const idle = readCompactionAnswer(
        answer({
          idle: {
            ...IDLE,
            nextCheck: { at: 1_700_000_100_000, lastRequestStartedAt: 1_700_000_000_000 },
            lastCheck: { at: 1_699_999_000_000, outcome: "skipped", reason: "turn_under_way" },
          },
        }),
      )?.idle;
      expect(idle?.nextCheckAt).toBe(1_700_000_100_000);
      expect(idle?.lastCheck).toEqual({ at: 1_699_999_000_000, outcome: "skipped" });
    });

    it("reads a cache that lasts a time, is not known, or is not there", () => {
      const lifetime = (cacheLifetime: unknown) =>
        readCompactionAnswer(answer({ idle: { ...IDLE, cacheLifetime } }))?.idle.cacheLifetime;
      expect(lifetime(300_000)).toEqual({ kind: "ms", ms: 300_000 });
      expect(lifetime("unknown")).toEqual({ kind: "unknown" });
      expect(lifetime("none")).toEqual({ kind: "none" });
      expect(lifetime(-5)).toEqual({ kind: "unknown" });
      expect(lifetime(undefined)).toEqual({ kind: "unknown" });
    });

    it("reads the next and last check when they are there, and leaves them out when they are not", () => {
      const read = readCompactionAnswer(
        answer({
          idle: {
            ...IDLE,
            nextCheck: { at: 1_800_000_000_000, lastRequestStartedAt: 1_799_999_000_000 },
            lastCheck: { at: 1_799_990_000_000, outcome: "skipped", reason: "route_down" },
          },
        }),
      );
      expect(read?.idle.nextCheckAt).toBe(1_800_000_000_000);
      expect(read?.idle.lastCheck).toEqual({ at: 1_799_990_000_000, outcome: "skipped" });

      const none = readCompactionAnswer(answer());
      expect(none?.idle.nextCheckAt).toBeNull();
      expect(none?.idle.lastCheck).toBeNull();
      expect(
        readCompactionAnswer(answer({ idle: { ...IDLE, lastCheck: { at: 5, outcome: "exploded" } } }))?.idle.lastCheck,
      ).toBeNull();
    });
  });

  describe("an answer the tab cannot read", () => {
    it.each([
      ["nothing", undefined],
      ["not an object", "ok"],
      ["an array", []],
      ["a refusal", { ok: false }],
      ["no defaults", answer({ defaults: undefined })],
      ["defaults with a value out of range", answer({ defaults: { ...EFFECTIVE, trigger: { percent: 500 } } })],
      ["defaults with no idle", answer({ defaults: { ...EFFECTIVE, idle: undefined } })],
      ["defaults whose idle percentage is not a number", answer({ defaults: { ...EFFECTIVE, idle: { enabled: true, percent: "60" } } })],
      ["no idle block", answer({ idle: undefined })],
      ["no applies", answer({ applies: undefined })],
    ])("is refused for %s", (_label, payload) => {
      expect(readCompactionAnswer(payload)).toBeNull();
    });

    it("leaves out a stored field that is not valid, and keeps the rest", () => {
      const read = readCompactionAnswer(answer({ stored: { trigger: { percent: 500 }, summary: { percent: 20 } } }));
      expect(read?.stored).toEqual({ summary: { percent: 20 } });
    });
  });
});

describe("the request", () => {
  function gatewayAnswering(response: unknown) {
    return { request: vi.fn(async () => response) } as never;
  }

  it("asks sessions.compaction.get for the chat's key and returns what the answer maps to", async () => {
    const gateway = gatewayAnswering({ ok: true, payload: answer() });
    const read = await readCompaction(gateway, "agent:main:thread-1");

    expect((gateway as { request: ReturnType<typeof vi.fn> }).request).toHaveBeenCalledWith("sessions.compaction.get", {
      key: "agent:main:thread-1",
    });
    expect(read.effective?.model).toBe("claude-sonnet-5-5");
  });

  it("fails when the gateway refuses, and when the answer is not one the tab can read", async () => {
    await expect(
      readCompaction(gatewayAnswering({ ok: false, error: { code: "x", message: "no" } }), "k"),
    ).rejects.toThrow();
    await expect(readCompaction(gatewayAnswering({ ok: true, payload: { ok: true } }), "k")).rejects.toThrow();
  });
});
