import { describe, expect, it } from "vitest";
import {
  listThinkingLevelLabels,
  listThinkingLevels,
  normalizeThinkLevel,
  reconcileThinkLevel,
  resolveThinkingDefaultForModel,
} from "../auto-reply/thinking.js";
import {
  clampEffortLevel,
  CURATED,
  curatedEffortSpec,
  EFFORT_LEVEL_ORDER,
  type EffortLevel,
  type EffortSpec,
  effortSpecForModel,
  toModelEntry,
} from "./curated-models.js";

const allRows = Object.values(CURATED).flat();

describe("EffortSpec catalogue invariants", () => {
  it("every chat-capable reasoning row with a dispatch api carries an explicit effort spec", () => {
    for (const row of allRows) {
      if (!row.reasoning || !row.api) {
        continue;
      }
      if (row.capabilities?.chat === "unsupported") {
        continue;
      }
      expect(row.effort, `${row.provider}/${row.id} is missing an effort spec`).toBeDefined();
    }
  });

  it("spec levels are non-empty, ordered, and contain default + native", () => {
    for (const row of allRows) {
      const spec = row.effort;
      if (!spec) {
        continue;
      }
      const label = `${row.provider}/${row.id}`;
      expect(spec.levels.length, label).toBeGreaterThan(0);
      expect(spec.levels, `${label} default`).toContain(spec.default);
      expect(spec.levels, `${label} native`).toContain(spec.native);
      // Ordinals ascend per EFFORT_LEVEL_ORDER; "adaptive" (categorical) is last.
      const ordinals = spec.levels.filter((l) => l !== "adaptive");
      const ranks = ordinals.map((l) => EFFORT_LEVEL_ORDER.indexOf(l as EffortLevel));
      expect(ranks, `${label} has an unknown ordinal level`).not.toContain(-1);
      expect(
        ranks.toSorted((a, b) => a - b),
        `${label} levels out of order`,
      ).toEqual(ranks);
      if (spec.levels.includes("adaptive")) {
        expect(spec.levels.at(-1), `${label} adaptive must be last`).toBe("adaptive");
        expect(spec.adaptive, `${label} adaptive flag`).toBe(true);
      } else {
        expect(spec.adaptive ?? false, `${label} adaptive flag without level`).toBe(false);
      }
      if (spec.binary) {
        expect(spec.levels.length, `${label} binary must be a pair`).toBe(2);
        expect(spec.levels[0], `${label} binary must start off`).toBe("off");
      }
    }
  });

  it("ships the spec on the wire via the display projection", () => {
    const opus = CURATED.anthropic.find((m) => m.id === "claude-opus-5");
    expect(opus).toBeDefined();
    const entry = toModelEntry(opus!);
    expect(entry.effort?.levels).toEqual([
      "off",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "adaptive",
    ]);
    expect(entry.effort?.native).toBe("adaptive");
    expect(entry.effort?.toggles?.fast).toBe(true);
  });

  // THE POLICY, not a description of the rows. Changing an expectation here is
  // a policy change and needs the operator, not a refactor.
  //
  // Operator, 2026-08-21, verbatim: "i think we need to change the defaults for
  // models to a bit higher, like 'high' for claude". Claude rows therefore start
  // at `high`; every other adjustable family keeps `medium`, including GPT (which
  // was briefly `high` on 2026-07-20 and returned to `medium` a day later in
  // b0b6ad2ed). Catalogue defaults are the LOWEST precedence: per-chat, per-model
  // and global settings still win, so this only moves what a chat gets when
  // nobody has chosen.
  it("defaults Claude to high and other adjustable models to medium", () => {
    for (const rows of Object.values(CURATED)) {
      for (const row of rows) {
        if (!row.effort) {
          continue;
        }
        if (row.provider === "anthropic" && row.id.startsWith("claude-")) {
          // A Claude row that cannot express `high` would silently escape the
          // policy, so the level is asserted beside the default.
          expect(row.effort.levels, `${row.provider}/${row.id}`).toContain("high");
          expect(row.effort.default, `${row.provider}/${row.id}`).toBe("high");
        } else if (row.effort.levels.includes("medium")) {
          expect(row.effort.default, `${row.provider}/${row.id}`).toBe("medium");
        }
      }
    }
  });
});

describe("effortSpecForModel lookup", () => {
  it("resolves dated snapshot ids to their catalogue row", () => {
    const spec = effortSpecForModel({ provider: "anthropic", id: "claude-sonnet-5-20260630" });
    expect(spec.levels).toContain("max");
    expect(spec.levels).toContain("xhigh");
  });

  it("resolves a dated suffix against the full variant id", () => {
    const base = effortSpecForModel({ provider: "openai", id: "gpt-5.5" });
    expect(base.toggles?.verbosity).toBe(true);
    const dated = effortSpecForModel({ provider: "openai", id: "gpt-5.5-2026-04-23" });
    expect(dated).toEqual(base);
  });

  it("derives a generic surface for uncurated models from the reasoning flag", () => {
    const reasoning = effortSpecForModel({ provider: "custom", id: "some-model", reasoning: true });
    expect(reasoning.levels).toEqual(["off", "minimal", "low", "medium", "high", "adaptive"]);
    expect(reasoning.default).toBe("medium");
    const plain = effortSpecForModel({ provider: "custom", id: "other-model", reasoning: false });
    expect(plain.levels).toEqual(["off"]);
  });
});

describe("clampEffortLevel", () => {
  it("keeps supported levels", () => {
    const spec = curatedEffortSpec("anthropic", "claude-opus-4-8")!;
    expect(clampEffortLevel("max", spec)).toBe("max");
  });

  it("snaps to the nearest ordinal without silently crossing into off", () => {
    // Inline off/low/medium/high spec (de-pinned from grok-4.3, now removed) --
    // clamp behaviour, not a specific model, is what this checks.
    const grok: EffortSpec = {
      levels: ["off", "low", "medium", "high"],
      native: "low",
      default: "medium",
    };
    expect(clampEffortLevel("xhigh", grok)).toBe("high");
    expect(clampEffortLevel("max", grok)).toBe("high");
    expect(clampEffortLevel("minimal", grok)).toBe("low"); // never off for a non-off request
    const deepseek = curatedEffortSpec("cloud-ollama", "deepseek-v4-pro")!; // off, high, max
    expect(clampEffortLevel("medium", deepseek)).toBe("high");
    expect(clampEffortLevel("minimal", deepseek)).toBe("high");
  });

  it("maps unsupported off/adaptive on constrained models", () => {
    const fable = curatedEffortSpec("anthropic", "claude-fable-5")!;
    expect(clampEffortLevel("off", fable)).toBe("low"); // always-on: off is impossible
    // Inline no-adaptive spec (de-pinned from gpt-5.4-mini, now removed) --
    // what this checks is the clamp, not a specific model.
    const noAdaptive: EffortSpec = {
      levels: ["off", "low", "medium", "high", "xhigh"],
      native: "off",
      default: "medium",
    };
    expect(clampEffortLevel("adaptive", noAdaptive)).toBe(noAdaptive.default);
    const fixed = curatedEffortSpec("xai", "grok-build-0.1")!;
    expect(clampEffortLevel("off", fixed)).toBe("adaptive"); // single fixed level
  });
});

describe("thinking surface reads the catalogue", () => {
  it("normalizes legacy ultra free text to max", () => {
    expect(normalizeThinkLevel("max")).toBe("max");
    expect(normalizeThinkLevel("MAXIMUM")).toBe("max");
    expect(normalizeThinkLevel("ultra")).toBe("max");
    expect(normalizeThinkLevel("ultrathink")).toBe("max");
  });

  it("lists per-model levels from the spec", () => {
    expect(listThinkingLevels("anthropic", "claude-opus-5")).toEqual([
      "off",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "adaptive",
    ]);
    expect(listThinkingLevels("openai-codex", "gpt-5.5")).toContain("xhigh");
    expect(listThinkingLevels("openai", "gpt-5.6-terra")).toEqual([
      "off",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(listThinkingLevels("openai-codex", "gpt-5.6-sol")).not.toContain("ultra");
    expect(listThinkingLevels("xai", "grok-4.5")).toEqual(["low", "medium", "high"]);
    expect(curatedEffortSpec("xai", "grok-4.5")?.native).toBe("high");
    expect(listThinkingLevels("xai", "grok-build-0.1")).toEqual(["adaptive"]);
  });

  it("reads Kimi API and Kimi Code effort surfaces (verified 2026-08-12)", () => {
    // Kimi API / Open Platform K3: reasoning_effort low/high/max, default max.
    expect(listThinkingLevels("moonshot", "kimi-k3")).toEqual(["low", "high", "max"]);
    expect(curatedEffortSpec("moonshot", "kimi-k3")?.default).toBe("max");
    // K2.7 Code (open platform) is thinking-on only.
    expect(listThinkingLevels("moonshot", "kimi-k2.7-code")).toEqual(["adaptive"]);
    // Kimi Code K3 / k3-256k: low/high/max, but the subscription default is HIGH.
    expect(listThinkingLevels("kimi", "k3")).toEqual(["low", "high", "max"]);
    expect(curatedEffortSpec("kimi", "k3")?.default).toBe("high");
    expect(curatedEffortSpec("kimi", "k3-256k")?.default).toBe("high");
    // Kimi Code K2.7 Code (kimi-for-coding + HighSpeed): thinking-on only.
    expect(listThinkingLevels("kimi", "kimi-for-coding")).toEqual(["adaptive"]);
    expect(listThinkingLevels("kimi", "kimi-for-coding-highspeed")).toEqual(["adaptive"]);
  });

  it("treats zai as binary per model, not per provider", () => {
    expect(listThinkingLevelLabels("zai", "glm-5")).toEqual(["off", "on"]);
    expect(listThinkingLevelLabels("zai", "glm-5.2")).toEqual(["off", "high", "max", "adaptive"]);
    // Uncurated zai ids keep the provider-level binary fallback.
    expect(listThinkingLevelLabels("zai", "glm-9-hypothetical")).toEqual(["off", "on"]);
  });

  it("resolves platform defaults from the spec", () => {
    // Claude curated rows resolve to the raised default (operator, 2026-08-21);
    // GPT and the rest still resolve to medium, just below.
    expect(resolveThinkingDefaultForModel({ provider: "anthropic", model: "claude-opus-5" })).toBe(
      "high",
    );
    expect(
      resolveThinkingDefaultForModel({ provider: "anthropic", model: "claude-haiku-4-5-20251001" }),
    ).toBe("high");
    expect(resolveThinkingDefaultForModel({ provider: "openai", model: "gpt-5.5-pro" })).toBe(
      "medium",
    );
    // Uncurated FAMILY fallbacks. These moved out of auto-reply and into this
    // module on 2026-08-16, so that every effort default -- by row or by family
    // -- is decided in one file. The two patterns are anchored differently on
    // purpose: a direct anthropic id starts with the model name, a Bedrock one
    // carries a region and vendor prefix.
    expect(
      resolveThinkingDefaultForModel({ provider: "amazon-bedrock", model: "claude-opus-4-6-v1" }),
    ).toBe("adaptive");
    expect(
      resolveThinkingDefaultForModel({
        provider: "amazon-bedrock",
        model: "us.anthropic.claude-sonnet-4-6-v1:0",
      }),
    ).toBe("adaptive");
    expect(
      resolveThinkingDefaultForModel({
        provider: "anthropic",
        model: "claude-opus-4-6-selfhosted",
      }),
    ).toBe("adaptive");
    // A curated row still wins over its own family.
    expect(
      resolveThinkingDefaultForModel({ provider: "anthropic", model: "claude-opus-5" }),
    ).not.toBe("adaptive");
    // The family is anthropic's, not everyone's: the same id elsewhere gets the
    // generic uncurated answer.
    expect(
      resolveThinkingDefaultForModel({ provider: "openrouter", model: "claude-opus-4-6" }),
    ).toBe("off");
  });

  it("reconciles session levels onto the model surface", () => {
    expect(
      reconcileThinkLevel({ level: "max", provider: "anthropic", model: "claude-opus-5" }),
    ).toMatchObject({ level: "max", changed: false });
    expect(
      reconcileThinkLevel({ level: "xhigh", provider: "xai", model: "grok-4.3" }),
    ).toMatchObject({ level: "high", changed: true });
    expect(
      reconcileThinkLevel({ level: "off", provider: "anthropic", model: "claude-fable-5" }),
    ).toMatchObject({ level: "low", changed: true });
    // Uncurated models clamp against the base list (xhigh -> high).
    expect(
      reconcileThinkLevel({ level: "xhigh", provider: "custom", model: "mystery" }),
    ).toMatchObject({ level: "high", changed: true });
  });
});
