import { describe, expect, it } from "vitest";
import { fixtureModel, realCatalogue, useFixtureCatalogue } from "../../test/helpers/models.js";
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
  // Rows the operator set below the floor by name (provider and id), each with the exact default the decision chose;
  // every other row, and any new one, is still held to the floor. The floor: operator, 2026-08-21, "generally all the
  // models should have a slighly higher than average starting point (we're agentic - it means customer jobs get done
  // better)". The exception: operator, 2026-12-21 23:49, "we should pick 5.6 medium i guess right? as the catalogue
  // default".
  const operatorBelowFloor: ReadonlyMap<string, string> = new Map([
    ["anthropic/claude-opus-5-6", "medium"],
    ["anthropic/claude-sonnet-5-6", "medium"],
  ]);

  it("starts the operator's named rows at exactly the default the operator chose", () => {
    for (const [ref, expected] of operatorBelowFloor) {
      const row = chatRows.find((candidate) => `${candidate.provider}/${candidate.id}` === ref);
      expect(row, `${ref} is a shipped chat row`).toBeDefined();
      expect(row?.effort?.default, `${ref} starts at the operator's chosen default`).toBe(expected);
    }
  });

  it("starts every curated row at the platform effort floor or above", () => {
    for (const row of chatRows) {
      if (!row.effort || operatorBelowFloor.has(`${row.provider}/${row.id}`)) {
        continue;
      }
      expect(
        meetsPlatformEffortFloor(row.effort),
        `${row.provider}/${row.id} starts at ${row.effort.default}; floor is ${platformEffortFloor(row.effort.levels)}`,
      ).toBe(true);
    }
  });

  it("derives the floor from the row's own ladder, never inventing a level", () => {
    // high when the row has a rung above it...
    expect(platformEffortFloor(["off", "low", "medium", "high", "xhigh", "max"])).toBe("high");
    expect(platformEffortFloor(["low", "high", "max"])).toBe("high");
    // ...else the middle of its own ladder, never its top or bottom (operator, 2026-11-12)...
    expect(platformEffortFloor(["low", "medium", "high"])).toBe("medium");
    expect(platformEffortFloor(["off", "minimal", "low", "medium"])).toBe("low");
    expect(platformEffortFloor(["minimal", "low", "medium", "high"])).toBe("medium");
    // ...the lower of two rungs, and a single rung itself...
    expect(platformEffortFloor(["low", "high"])).toBe("low");
    expect(platformEffortFloor(["medium"])).toBe("medium");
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

describe("the thinking surface reads the shipped catalogue", () => {
  it("lists every chat model's levels from its spec", () => {
    for (const row of chatRows) {
      expect(listThinkingLevels(row.provider, row.id), `${row.provider}/${row.id}`).toEqual(
        effortSpecForModel({ provider: row.provider, id: row.id }).levels,
      );
    }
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

  it("treats zai as binary per model, not per provider", () => {
    // A curated zai row answers with its own levels...
    const zai = realCatalogue.recommended("zai");
    expect(listThinkingLevelLabels(zai.provider, zai.id)).toEqual(
      effortSpecForModel({ provider: zai.provider, id: zai.id }).levels,
    );
    // ...and an uncurated zai id keeps the provider-level binary fallback.
    expect(listThinkingLevelLabels("zai", "uncurated-model")).toEqual(["off", "on"]);
  });

  it("gives an uncurated reasoning model a valid derived default", () => {
    // Each derived default must be a level its own derived spec can express,
    // the same invariant the curated rows hold. The refs are found by role: a
    // superseded Anthropic id (it takes its successor's default), the Bedrock
    // spelling of it, an Anthropic-named id no row or superseded key matches,
    // and an id nobody curates.
    const superseded = realCatalogue.superseded("anthropic");
    const derived = [
      { provider: "amazon-bedrock", model: `us.anthropic.${superseded.id}-v1:0` },
      { provider: "anthropic", model: `${superseded.id}-selfhosted` },
      { provider: "custom", model: "mystery" },
    ];
    for (const ref of derived) {
      const level = resolveThinkingDefaultForModel(ref);
      expect(level, `${ref.provider}/${ref.model}`).toBeTruthy();
      expect(normalizeThinkLevel(level), `${ref.provider}/${ref.model}`).toBe(level);
    }
    // A superseded id and its Bedrock spelling take the successor's default.
    const successorDefault = curatedEffortSpec(superseded.provider, superseded.successor.id)?.default;
    expect(resolveThinkingDefaultForModel({ provider: superseded.provider, model: superseded.id })).toBe(
      successorDefault,
    );
    expect(
      resolveThinkingDefaultForModel({ provider: "amazon-bedrock", model: `us.anthropic.${superseded.id}-v1:0` }),
    ).toBe(successorDefault);
    // The gap found by this invariant on 2026-08-21 is closed for every Bedrock
    // model the catalogue carries: an amazon-bedrock row's default is one of
    // its own levels, like any row's.
    const bedrockRows = realCatalogue.all().filter((model) => model.provider === "amazon-bedrock");
    expect(bedrockRows.length).toBeGreaterThan(0);
    for (const row of bedrockRows) {
      expect(effortSpecForModel({ provider: row.provider, id: row.id }).levels, row.id).toContain(
        resolveThinkingDefaultForModel({ provider: row.provider, model: row.id }),
      );
    }
    // What remains: a Bedrock id the catalogue does NOT carry (an operator's own
    // Geo pin, which the picker no longer lists) takes its DEFAULT from the
    // anthropic row it names while effortSpecForModel advertises the derived
    // ["off"]. Such an id is outside the catalogue by definition.
    const bedrockId = `us.anthropic.${superseded.successor.id}-v1:0`;
    expect(effortSpecForModel({ provider: "amazon-bedrock", id: bedrockId }).levels).not.toContain(
      resolveThinkingDefaultForModel({ provider: "amazon-bedrock", model: bedrockId }),
    );
    // A curated row answers for itself.
    const anthropic = realCatalogue.recommended("anthropic");
    expect(resolveThinkingDefaultForModel({ provider: anthropic.provider, model: anthropic.id })).toBe(
      curatedEffortSpec(anthropic.provider, anthropic.id)?.default,
    );
  });
});

describe("effort lookups", () => {
  useFixtureCatalogue();

  it("ships the spec on the wire via the display projection, with the fast toggle only where a mechanism is declared", () => {
    const thinker = fixtureModel("api-thinker");
    const entry = toModelEntry(thinker.row);
    expect(entry.effort?.levels).toEqual(thinker.row.effort?.levels);
    expect(entry.effort?.native).toBe(thinker.row.effort?.native);
    // No declared fast mechanism, so no toggle on the wire (catalogue-fast-mode.test.ts owns the rule).
    expect(entry.effort?.toggles?.fast).toBeUndefined();
    const flagship = fixtureModel("api-flagship");
    expect(flagship.row.fast).toBeDefined();
    expect(toModelEntry(flagship.row).effort?.toggles).toEqual({ ...flagship.row.effort?.toggles, fast: true });
  });

  it("resolves dated snapshot ids to their catalogue row", () => {
    const flagship = fixtureModel("api-flagship");
    const base = effortSpecForModel({ provider: flagship.provider, id: flagship.id });
    expect(base.toggles?.verbosity).toBe(true);
    expect(effortSpecForModel({ provider: flagship.provider, id: `${flagship.id}-20260630` })).toEqual(base);
    expect(effortSpecForModel({ provider: flagship.provider, id: `${flagship.id}-2026-09-22` })).toEqual(base);
  });

  it("derives a generic surface for uncurated models from the reasoning flag", () => {
    const reasoning = effortSpecForModel({ provider: "custom", id: "some-model", reasoning: true });
    expect(reasoning.levels).toEqual(["off", "minimal", "low", "medium", "high", "adaptive"]);
    expect(reasoning.default).toBe("medium");
    const plain = effortSpecForModel({ provider: "custom", id: "other-model", reasoning: false });
    expect(plain.levels).toEqual(["off"]);
  });

  it("lists a model's levels, and reconciles a session level onto them", () => {
    const thinker = fixtureModel("api-thinker");
    expect(listThinkingLevels(thinker.provider, thinker.id)).toEqual(thinker.row.effort?.levels);
    expect(reconcileThinkLevel({ level: "max", provider: thinker.provider, model: thinker.id })).toMatchObject({
      level: "max",
      changed: false,
    });
    // Always thinks: off is impossible, so it clamps to the lowest rung.
    expect(reconcileThinkLevel({ level: "off", provider: thinker.provider, model: thinker.id })).toMatchObject({
      level: "low",
      changed: true,
    });
    // A ladder that tops out at high takes xhigh as high.
    const mini = fixtureModel("api-mini");
    expect(reconcileThinkLevel({ level: "xhigh", provider: mini.provider, model: mini.id })).toMatchObject({
      level: "high",
      changed: true,
    });
    // Uncurated models clamp against the base list (xhigh -> high).
    expect(reconcileThinkLevel({ level: "xhigh", provider: "custom", model: "mystery" })).toMatchObject({
      level: "high",
      changed: true,
    });
  });
});

describe("clampEffortLevel", () => {
  it("keeps supported levels", () => {
    expect(clampEffortLevel("max", { levels: ["low", "high", "max"], native: "high", default: "high" })).toBe("max");
  });

  it("snaps to the nearest ordinal without silently crossing into off", () => {
    const ladder: EffortSpec = {
      levels: ["off", "low", "medium", "high"],
      native: "low",
      default: "medium",
    };
    expect(clampEffortLevel("xhigh", ladder)).toBe("high");
    expect(clampEffortLevel("max", ladder)).toBe("high");
    expect(clampEffortLevel("minimal", ladder)).toBe("low"); // never off for a non-off request
    // Off, thinking and max thinking, with nothing between: a middle request goes up.
    const threeModes: EffortSpec = { levels: ["off", "high", "max"], native: "high", default: "high" };
    expect(clampEffortLevel("medium", threeModes)).toBe("high");
    expect(clampEffortLevel("minimal", threeModes)).toBe("high");
  });

  it("maps unsupported off/adaptive on constrained models", () => {
    const alwaysOn: EffortSpec = {
      levels: ["low", "medium", "high", "xhigh", "max", "adaptive"],
      native: "adaptive",
      default: "high",
      adaptive: true,
    };
    expect(clampEffortLevel("off", alwaysOn)).toBe("low"); // always-on: off is impossible
    const noAdaptive: EffortSpec = {
      levels: ["off", "low", "medium", "high", "xhigh"],
      native: "off",
      default: "medium",
    };
    expect(clampEffortLevel("adaptive", noAdaptive)).toBe(noAdaptive.default);
    const fixed: EffortSpec = { levels: ["adaptive"], native: "adaptive", default: "adaptive", adaptive: true };
    expect(clampEffortLevel("off", fixed)).toBe("adaptive"); // single fixed level
  });

  it("normalizes legacy ultra free text to max", () => {
    expect(normalizeThinkLevel("max")).toBe("max");
    expect(normalizeThinkLevel("MAXIMUM")).toBe("max");
    expect(normalizeThinkLevel("ultra")).toBe("max");
    expect(normalizeThinkLevel("ultrathink")).toBe("max");
  });
});
