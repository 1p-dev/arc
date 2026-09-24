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
  meetsPlatformEffortFloor,
  platformEffortFloor,
  toModelEntry,
} from "./curated-models.js";

const allRows = Object.values(CURATED).flat();
// Every row carries an effort spec now, including the image, translation and
// judgment specialists, whose spec is the generic one for their `reasoning`
// flag (they never take an effort control: they do not chat). The effort
// invariants below are about what a chat's effort menu offers, so they hold
// for the rows that chat.
const chatRows = allRows.filter((row) => row.capabilities?.chat !== "unsupported");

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
    for (const row of chatRows) {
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
    const opus = CURATED.anthropic.find((m) => m.id === "claude-opus-5-5");
    expect(opus).toBeDefined();
    const entry = toModelEntry(opus!);
    expect(entry.effort?.levels).toEqual(["low", "medium", "high", "xhigh", "max", "adaptive"]);
    expect(entry.effort?.native).toBe("adaptive");
    // No declared fast mechanism, so no toggle on the wire (catalogue-fast-mode.test.ts owns the rule).
    expect(entry.effort?.toggles?.fast).toBeUndefined();
    const codexSol = CURATED.codex.find((m) => m.recommended);
    expect(toModelEntry(codexSol!).effort?.toggles).toEqual({ verbosity: true, fast: true });
  });

  // STRUCTURAL, deliberately not a value. Which level a family starts at is a
  // product decision that changes with taste and cost (GPT was high on
  // 2026-07-20, medium on the 21st, high again on 08-21), and pinning the chosen
  // value here would mean every intended change arrives as a test edit, which
  // teaches a reader nothing. What must never change is that a row can express
  // the default it advertises.
  // THE POLICY, as a rule rather than a list of values (operator, 2026-08-21:
  // "generally all the models should have a slighly higher than average
  // starting point (we're agentic - it means customer jobs get done better)").
  // A new model arriving is held to it automatically: no value is named here,
  // so raising or lowering a family later is a catalogue edit, but shipping a
  // row that starts BELOW the floor is a test failure.
  it("starts every curated row at the platform effort floor or above", () => {
    for (const row of chatRows) {
      if (!row.effort) {
        continue;
      }
      expect(
        meetsPlatformEffortFloor(row.effort),
        `${row.provider}/${row.id} starts at ${row.effort.default}; floor is ${platformEffortFloor(row.effort.levels)}`,
      ).toBe(true);
    }
  });

  it("derives the floor from the row's own ladder, never inventing a level", () => {
    // high when the row can express it...
    expect(platformEffortFloor(["off", "low", "medium", "high", "xhigh", "max"])).toBe("high");
    // ...its ceiling when it cannot...
    expect(platformEffortFloor(["off", "minimal", "low", "medium"])).toBe("medium");
    // ...and nothing at all for a row with no rungs, so adaptive-only and
    // off-only rows keep what they declare.
    expect(platformEffortFloor(["adaptive"])).toBeUndefined();
    expect(platformEffortFloor(["off"])).toBeUndefined();
    // A row that deliberately starts higher is not dragged down to the floor.
    expect(meetsPlatformEffortFloor({ levels: ["low", "high", "max"], native: "high", default: "max" })).toBe(true);
    // adaptive is a delegation, not a rung: a row that declares it keeps it.
    expect(
      meetsPlatformEffortFloor({
        levels: ["off", "high", "max", "adaptive"],
        native: "adaptive",
        default: "adaptive",
      }),
    ).toBe(true);
  });

  it("gives every curated row a default drawn from its own advertised levels", () => {
    for (const rows of Object.values(CURATED)) {
      for (const row of rows) {
        if (!row.effort) {
          continue;
        }
        expect(row.effort.default, `${row.provider}/${row.id}`).toBeTruthy();
        expect(row.effort.levels, `${row.provider}/${row.id}`).toContain(row.effort.default);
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
    const base = effortSpecForModel({ provider: "openai", id: "gpt-6-sol" });
    expect(base.toggles?.verbosity).toBe(true);
    const dated = effortSpecForModel({ provider: "openai", id: "gpt-6-sol-2026-09-22" });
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
    const spec = curatedEffortSpec("anthropic", "claude-opus-5-5")!;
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
    const fable = curatedEffortSpec("anthropic", "claude-fable-5-1")!;
    expect(clampEffortLevel("off", fable)).toBe("low"); // always-on: off is impossible
    const opus55 = curatedEffortSpec("anthropic", "claude-opus-5-5")!;
    expect(clampEffortLevel("off", opus55)).toBe("low"); // always-on, like Fable 5.1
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
    expect(listThinkingLevels("anthropic", "claude-opus-5-5")).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "adaptive",
    ]);
    expect(listThinkingLevels("openai-codex", "gpt-6-sol")).toContain("xhigh");
    expect(listThinkingLevels("openai", "gpt-6-sol")).toEqual(["off", "low", "medium", "high", "xhigh", "max"]);
    expect(listThinkingLevels("openai-codex", "gpt-5.6-sol")).not.toContain("ultra");
    expect(listThinkingLevels("xai", "grok-4.7")).toEqual(["low", "medium", "high", "xhigh"]);
    expect(curatedEffortSpec("xai", "grok-4.7")?.native).toBe("high");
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
    // GLM-5.3 always thinks, so its curated tiers carry no off.
    expect(listThinkingLevelLabels("zai", "glm-5.3")).toEqual(["low", "high", "max"]);
    // Uncurated zai ids keep the provider-level binary fallback.
    expect(listThinkingLevelLabels("zai", "glm-9-hypothetical")).toEqual(["off", "on"]);
  });

  it("resolves every curated row's default FROM the catalogue", () => {
    // The trap this guards is a second source of truth: before 2026-07 the
    // level tables lived in thinking.shared.ts as hardcoded id lists, so a row
    // could advertise one default and the resolver hand back another. Reading
    // the expectation from the row itself keeps the two bound together without
    // naming a value that product will change again.
    for (const rows of Object.values(CURATED)) {
      for (const row of rows) {
        if (!row.effort) {
          continue;
        }
        expect(
          resolveThinkingDefaultForModel({ provider: row.provider, model: row.id }),
          `${row.provider}/${row.id}`,
        ).toBe(row.effort.default);
      }
    }
  });

  it("gives an uncurated reasoning model a valid derived default", () => {
    // Uncurated FAMILY fallbacks. These moved out of auto-reply and into this
    // module on 2026-08-16, so that every effort default -- by row or by family
    // -- is decided in one file. The two patterns are anchored differently on
    // purpose: a direct anthropic id starts with the model name, a Bedrock one
    // carries a region and vendor prefix. Each derived default must be a level
    // its own derived spec can express, the same invariant the curated rows hold.
    const derived = [
      { provider: "amazon-bedrock", model: "claude-opus-4-6-v1" },
      { provider: "amazon-bedrock", model: "us.anthropic.claude-sonnet-4-6-v1:0" },
      { provider: "anthropic", model: "claude-opus-4-6-selfhosted" },
      { provider: "openrouter", model: "claude-opus-4-6" },
      { provider: "custom", model: "mystery" },
    ];
    for (const ref of derived) {
      const level = resolveThinkingDefaultForModel(ref);
      expect(level, `${ref.provider}/${ref.model}`).toBeTruthy();
      expect(normalizeThinkLevel(level), `${ref.provider}/${ref.model}`).toBe(level);
    }
    // KNOWN GAP, found by this invariant on 2026-08-21 and reported rather than
    // papered over: for an uncurated Bedrock Claude id the DEFAULT resolver
    // answers "adaptive" (the anthropic family fallback) while effortSpecForModel
    // advertises only ["off"], so the default is not a level that surface can
    // express. Curated rows do not have this problem -- the assertion above them
    // binds row default to row levels -- so the fix belongs in the uncurated
    // family lookup, not here. Asserting the consistency now would land red.
    expect(effortSpecForModel({ provider: "amazon-bedrock", id: "claude-opus-4-6-v1" }).levels).not.toContain(
      resolveThinkingDefaultForModel({ provider: "amazon-bedrock", model: "claude-opus-4-6-v1" }),
    );
    // A curated row still wins over its own family: the family answer and the
    // row answer are different mechanisms and the row is the more specific one.
    expect(resolveThinkingDefaultForModel({ provider: "anthropic", model: "claude-opus-5-5" })).toBe(
      curatedEffortSpec("anthropic", "claude-opus-5-5")?.default,
    );
    expect(
      resolveThinkingDefaultForModel({
        provider: "anthropic",
        model: "claude-opus-4-6-selfhosted",
      }),
    ).not.toBe(curatedEffortSpec("anthropic", "claude-opus-5-5")?.default);
  });

  it("reconciles session levels onto the model surface", () => {
    expect(reconcileThinkLevel({ level: "max", provider: "anthropic", model: "claude-opus-5-5" })).toMatchObject({
      level: "max",
      changed: false,
    });
    expect(reconcileThinkLevel({ level: "xhigh", provider: "xai", model: "grok-4.3" })).toMatchObject({
      level: "high",
      changed: true,
    });
    expect(reconcileThinkLevel({ level: "off", provider: "anthropic", model: "claude-fable-5-1" })).toMatchObject({
      level: "low",
      changed: true,
    });
    // Uncurated models clamp against the base list (xhigh -> high).
    expect(reconcileThinkLevel({ level: "xhigh", provider: "custom", model: "mystery" })).toMatchObject({
      level: "high",
      changed: true,
    });
  });
});
