import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { realCatalogue } from "../../../test/helpers/models.js";
import { harnessModelIdFor } from "../../catalog/curated-models.js";
import { ANTIGRAVITY_HARNESS, HARNESSES, HARNESS_IDS } from "./index.js";
import { harnessOwnModelCatalogue, harnessOwnModelRef, harnessOwnModelValue } from "./own-models.js";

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
      expect(names.get(entry.value), entry.value).toBe(entry.name);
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
