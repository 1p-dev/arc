import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { realCatalogue } from "../../../test/helpers/models.js";
import { stripEffortFromModelName } from "../../agents/providers/effort-variant-folding.js";
import { curatedProviderBilling, harnessModelIdFor, isCuratedModel } from "../../catalog/curated-models.js";
import { ANTIGRAVITY_HARNESS, HARNESSES, HARNESS_IDS } from "./index.js";
import {
  harnessOwnDefaultModel,
  harnessOwnModelCatalogue,
  harnessOwnModelDefaultEffort,
  harnessOwnModelOf,
  harnessOwnModelRef,
  harnessOwnModelValue,
} from "./own-models.js";

/**
 * A-1126-40 (Frank, 26 Nov 2026: "show the models in our picker - depend on our model catalogue and then match / map
 * to antigravity"): the one map from Antigravity CLI's models to the catalogue, held to agy 1.5.18's own `session/new`
 * answers, captured on a Google AI Pro sign-in and on a Google AI Ultra one on 26 Nov 2026. Each plan lists its own
 * models, so the map knows every model either lists.
 */

type Option = { id: string; category?: string; currentValue?: string; options: { value: string; name: string }[] };
type Answer = { models: { availableModels: { modelId: string }[] }; configOptions: Option[] };

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (file: string) =>
  JSON.parse(fs.readFileSync(path.join(here, "../../../test/fixtures/antigravity", file), "utf8")) as Answer;
const answers = {
  pro: read("session-new-1.5.18-2026-11-26.json"),
  ultra: read("session-new-1.5.18-ultra-2026-11-26.json"),
};
const plans = Object.entries(answers);
const option = (live: Answer, category: string) => live.configOptions.find((entry) => entry.category === category)!;
const definition = ANTIGRAVITY_HARNESS;
const known = definition.models.own.known;
const currentRefs = new Set(realCatalogue.all().map((row) => row.ref));
const currentIds = new Set(realCatalogue.all().map((row) => row.id));

describe("Antigravity CLI's models, matched to the catalogue", () => {
  it.each(plans)("knows every model agy offers on %s, by its model option's values and names", (_plan, live) => {
    const names = new Map<string, string>(known.map((model) => [model.value, model.name]));
    for (const entry of option(live, "model").options) {
      expect(names.get(entry.value), entry.value).toBe(stripEffortFromModelName(entry.name));
    }
  });

  it("knows no model that no plan's answer offers", () => {
    const offered = new Set(plans.flatMap(([, live]) => option(live, "model").options.map((entry) => entry.value)));
    expect(known.map((model) => model.value).filter((value) => !offered.has(value))).toEqual([]);
  });

  it.each(plans)(
    "gives each model on %s the levels agy's older model list names it with, and none for one it lists bare",
    (_plan, live) => {
      const ids = live.models.availableModels.map((model) => model.modelId);
      const offered = new Set(option(live, "model").options.map((entry) => entry.value));
      for (const model of known.filter((entry) => offered.has(entry.value))) {
        // A longer value that starts with this one (an Orchestrator's) is its own model, not a level of this one.
        const levels = ids
          .filter((id) => id.startsWith(`${model.value}-`) && !offered.has(id))
          .map((id) => id.slice(model.value.length + 1));
        expect([...model.levels].toSorted(), model.value).toEqual(levels.toSorted());
      }
    },
  );

  it("matches a model only to a current catalogue row, and leaves none unmatched that has one", () => {
    for (const model of known) {
      if ("catalogue" in model) {
        expect(currentRefs.has(model.catalogue), model.catalogue).toBe(true);
      } else {
        // No current row carries the model's id on any provider, so nothing is missed.
        expect(currentIds.has(model.value), model.value).toBe(false);
      }
    }
  });

  // A match is display only: the ref is always the harness's own, so nothing routes a model to the row's provider.
  it("reads each model as its own ref, shown as its row, and sends it back as agy's own value", () => {
    for (const model of known) {
      const ref = harnessOwnModelRef(definition, model.value);
      expect(ref).toBe(`antigravity/${model.value}`);
      expect(harnessOwnModelCatalogue(definition, ref)).toBe("catalogue" in model ? model.catalogue : undefined);
      const value = model.value;
      expect(harnessOwnModelValue(definition, ref)).toBe(value);
      // The turn's model control sends agy's value, never a successor the catalogue moves an old id to.
      expect(harnessModelIdFor("antigravity", ref)).toBe(value);
    }
    // A catalogue ref names no model of the harness's.
    expect(harnessOwnModelValue(definition, "google/gemini-3.8-flash")).toBeUndefined();
  });

  it("reads a model it does not know (one Google rolls out later) by agy's own value, with no change here", () => {
    expect((known.map((model) => model.value) as readonly string[]).includes("gemini-5-krypton")).toBe(false);
    const ref = harnessOwnModelRef(definition, "gemini-5-krypton");
    expect(ref).toBe("antigravity/gemini-5-krypton");
    expect(harnessOwnModelValue(definition, ref)).toBe("gemini-5-krypton");
    expect(harnessModelIdFor("antigravity", ref)).toBe("gemini-5-krypton");
    expect(harnessModelIdFor("antigravity", "gemini-5-krypton")).toBe("gemini-5-krypton");
  });

  it.each(plans)("takes agy's thinking level on %s by its real option id, in Arc's own effort names", (_plan, live) => {
    const thought = option(live, "thought_level");
    expect(definition.effort).toMatchObject({ via: "acp-option", id: thought.id });
    expect(definition.effort.levels).toEqual(thought.options.map((entry) => entry.value));
  });

  it("is the only harness with a list of its own, so no other harness's names change", () => {
    expect(HARNESS_IDS.filter((id) => HARNESSES[id].models.own)).toEqual(["antigravity"]);
    expect(harnessOwnModelValue(HARNESSES.claude, "antigravity/gemini-4-neon")).toBeUndefined();
  });
});

/**
 * A-1127 (Frank, 27 Nov 2026: "neon as default recommend"): a new agy session runs Gemini 4 Neon where the sign-in
 * offers it, else Gemini 4 Hydrogen, read from the session's own list. The defaults are the definition's, so this test
 * names no model of its own.
 */
describe("the model a new Antigravity CLI session runs", () => {
  const defaults = definition.models.own.defaults;
  const offeredOn = (live: Answer) => option(live, "model").options.map((entry) => entry.value);

  it("is the first default on the Ultra list, and the next on the Pro list, which lacks the first", () => {
    const [first, next] = defaults;
    expect(offeredOn(answers.ultra)).toContain(first);
    expect(offeredOn(answers.pro)).not.toContain(first);
    expect(harnessOwnDefaultModel(definition, offeredOn(answers.ultra))).toBe(first);
    expect(harnessOwnDefaultModel(definition, offeredOn(answers.pro))).toBe(next);
  });

  it("is none for a list that offers no default, or no list", () => {
    expect(harnessOwnDefaultModel(definition, ["gemini-3.8-flash", "gpt-oss-120b-medium"])).toBeUndefined();
    expect(harnessOwnDefaultModel(definition, [])).toBeUndefined();
    expect(harnessOwnDefaultModel(HARNESSES.claude, offeredOn(answers.ultra))).toBeUndefined();
  });

  it("runs at the platform's resting effort for coding agents, one agy takes", () => {
    // High, as Codex's: the level the platform rests autonomous coding work at.
    expect(definition.effort.default).toBe("high");
    expect(definition.effort.levels).toContain(definition.effort.default);
  });

  // Each default shows as its catalogue row, whose Google API account bills per use; the chat still stores only
  // agy's own ref, which no provider of Arc's serves, so the row never makes the model a per-use one.
  it("shows each default as a per-use Google API row, for display only", () => {
    for (const value of defaults) {
      const row = harnessOwnModelOf(definition, value)?.catalogue;
      expect(row, value).toBeDefined();
      expect(currentRefs.has(row!), row).toBe(true);
      const [provider, id] = row!.split("/");
      expect(curatedProviderBilling(provider)).toMatchObject({ perToken: true, plan: false });
      const ref = harnessOwnModelRef(definition, value);
      expect(ref).toBe(`antigravity/${value}`);
      expect(harnessOwnModelCatalogue(definition, ref)).toBe(row);
      expect(isCuratedModel("antigravity", value)).toBe(false);
      // The row's own ref names no model of agy's, and agy's names no row.
      expect(harnessOwnModelValue(definition, row!)).toBeUndefined();
      expect(isCuratedModel(provider, id)).toBe(true);
    }
  });
});

describe("harnessOwnModelDefaultEffort", () => {
  const definition = ANTIGRAVITY_HARNESS;
  const rowDefault = (level: string | undefined) => () => level;

  it("is the catalogue row's default where the model takes it", () => {
    expect(harnessOwnModelDefaultEffort(definition, "gemini-4-carbon", rowDefault("medium"))).toBe("medium");
    expect(harnessOwnModelDefaultEffort(definition, "gemini-4-neon", rowDefault("xhigh"))).toBe("xhigh");
  });

  it("is agy's own high where the row names none or one the model does not take", () => {
    expect(harnessOwnModelDefaultEffort(definition, "gemini-4-neon", rowDefault(undefined))).toBe("high");
    expect(harnessOwnModelDefaultEffort(definition, "claude-opus-5-5", rowDefault("xhigh"))).toBe("high");
  });

  it("is agy's own for a model it does not know, and none for one that takes no level or a harness with no own list", () => {
    expect(harnessOwnModelDefaultEffort(definition, "gemini-9-later", rowDefault("low"))).toBe("high");
    expect(harnessOwnModelDefaultEffort(definition, "gemini-pro-orchestrator", rowDefault("high"))).toBeUndefined();
    expect(harnessOwnModelDefaultEffort(HARNESSES.codex, "gpt-6", rowDefault("high"))).toBeUndefined();
  });
});
