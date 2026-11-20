// The adapter against answers the runtime itself gave, not answers the UI wrote for itself. The fixture is what
// `readSessionCompactionSettings` returned for five sessions of one configuration (a model with a 100,000-token
// window and an 8,192-token output limit), captured by `ui/scripts/capture-compaction-answers.mts`; capture it
// again when the runtime's answer changes, and this fails where the adapter and the answer have parted.

import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { readCompactionAnswer } from "@/components/chat-settings/compaction/compaction-answer";
import {
  cacheLifetimeText,
  idleCheckLines,
  idleReasonText,
  summaryClampText,
  triggerClampText,
  triggerFigure,
} from "@/components/chat-settings/compaction/compaction-text";

type Answers = Record<"plain" | "raised" | "full" | "idleTooShort" | "idleOff", unknown>;

const answers = JSON.parse(
  readFileSync(path.resolve(__dirname, "fixtures/sessions-compaction-get.answers.json"), "utf8"),
) as Answers;

function read(name: keyof Answers) {
  const result = readCompactionAnswer(answers[name]);
  if (!result) throw new Error(`the adapter cannot read the runtime's "${name}" answer`);
  return result;
}

describe("the adapter against the runtime's own answers", () => {
  it("reads every one of them", () => {
    for (const name of Object.keys(answers) as Array<keyof Answers>) {
      expect(readCompactionAnswer(answers[name]), name).not.toBeNull();
    }
  });

  it("reads a chat with nothing of its own: the defaults, the figures on its model, a summary size the model's limit lowered", () => {
    const plain = read("plain");
    expect(plain.stored).toEqual({});
    expect(plain.defaults).toEqual({
      trigger: { percent: 95 },
      summary: { tokens: 10_000 },
      idle: { enabled: false, percent: 60 },
      sources: { trigger: "default", summary: "default", idleEnabled: "default", idlePercent: "default" },
    });
    expect(plain.applies).toBe(true);
    expect(plain.whyNotApplicable).toBeNull();
    expect(plain.effective).toEqual({
      model: "small-model",
      windowTokens: 100_000,
      baseTokens: 30_000,
      baseMeasured: true,
      trigger: { tokens: 96_500, clamp: null, impossible: false },
      summary: { tokens: 4_096, clamp: { reason: "model_output_limit", requestedTokens: 10_000, outputLimitTokens: 8_192 } },
      idleThresholdTokens: 72_000,
    });
    expect(triggerFigure(plain.effective!, plain.defaults.trigger)).toBe(
      "Compacts at about 97,000 of 100,000 tokens on small-model.",
    );
    expect(summaryClampText(plain.effective!.summary.clamp!, plain.effective!.summary.tokens)).toBe(
      "Lowered from about 10,000 to about 4,100 tokens. This model can write about 8,200 tokens in one reply, and the reply also needs room to think before it writes the summary.",
    );
  });

  it("reads a trigger raised to its floor, with what was asked for", () => {
    const raised = read("raised");
    expect(raised.stored).toEqual({ trigger: { percent: 1 }, summary: { percent: 30 } });
    expect(raised.effective?.trigger).toEqual({
      tokens: 40_096,
      clamp: { reason: "no_room_to_free", requestedTokens: 30_700 },
      impossible: false,
    });
    expect(triggerClampText(raised.effective!.trigger.clamp!, raised.effective!.trigger.tokens)).toMatch(
      /^Raised from about 31,000 to about 40,000 tokens\./,
    );
  });

  it("reads a trigger that is when full as the window, with no clamp, and the idle threshold that follows the chat's percentage", () => {
    const full = read("full");
    expect(full.stored).toEqual({ trigger: "full", idle: { enabled: true, percent: 60 } });
    expect(full.effective?.trigger).toEqual({ tokens: 100_000, clamp: null, impossible: false });
    expect(full.effective?.idleThresholdTokens).toBe(72_000);
  });

  it("reads idle that cannot apply because the route's cache is too short, with the cache's length and the shortest worth it", () => {
    const idle = read("idleTooShort").idle;
    expect(idle).toMatchObject({
      applies: false,
      why: "cache_too_short",
      cacheLifetime: { kind: "ms", ms: 300_000 },
      minimumCacheLifetimeMs: 1_800_000,
      hasLastRequest: true,
      nextCheckAt: null,
      lastCheck: null,
    });
    expect(idleReasonText(idle)).toMatch(/^Not available for this model\. Its cache lasts about 5 minutes, but idle compaction needs at least 30 minutes/);
    expect(cacheLifetimeText(idle)).toBeNull();
  });

  it("reads idle off by default before a chat's first message, idle on with an unknown cache, and idle turned off, and shows no next or last check for any", () => {
    // Idle is off by default until the chat's first message shows what kind of chat it is.
    const byDefault = read("plain").idle;
    expect(byDefault).toMatchObject({ applies: false, why: "chat_kind", cacheLifetime: { kind: "unknown" } });
    expect(byDefault.hasLastRequest).toBe(false);
    expect(idleReasonText(byDefault)).toBe(
      "Idle compaction is off until this chat's first message. After that it is on for chats you use directly, and off for helper chats and scheduled tasks.",
    );
    expect(idleCheckLines(byDefault, new Date())).toEqual([]);

    // Turned on by the chat itself, the cache's length is still not known.
    const unknown = read("full").idle;
    expect(unknown).toMatchObject({ applies: false, why: "cache_unknown", cacheLifetime: { kind: "unknown" } });
    // This chat has sent no request yet, as the runtime's answer for it says by giving none.
    expect(unknown.hasLastRequest).toBe(false);
    // The route in the runtime's answer is a test provider with no familiar name.
    expect(unknown.route).toEqual({ provider: "test-provider", model: "small-model" });
    expect(idleReasonText(unknown)).toBe("Idle compaction isn't available: this model doesn't support it.");
    expect(idleCheckLines(unknown, new Date())).toEqual([]);

    const off = read("idleOff");
    expect(off.stored).toEqual({ idle: { enabled: false } });
    expect(off.idle.why).toBe("off");
    expect(idleReasonText(off.idle)).toBeNull();
    expect(idleCheckLines(off.idle, new Date())).toEqual([]);
  });

  it("never carries the runtime's diagnostics into what the tab shows", () => {
    for (const name of Object.keys(answers) as Array<keyof Answers>) {
      const shown = JSON.stringify(read(name));
      expect(shown, name).not.toContain("context_window:");
      expect(shown, name).not.toContain("compaction_trigger:");
      expect(shown, name).not.toContain("reasons");
    }
  });
});
