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
 * answer, captured on a Google AI Pro sign-in on 26 Nov 2026.
 */

type Option = { id: string; category?: string; currentValue?: string; options: { value: string; name: string }[] };
type Answer = { models: { availableModels: { modelId: string }[] }; configOptions: Option[] };

const here = path.dirname(fileURLToPath(import.meta.url));
const live = JSON.parse(
  fs.readFileSync(path.join(here, "../../../test/fixtures/antigravity/session-new-1.5.18-2026-11-26.json"), "utf8"),
) as Answer;
const option = (category: string) => live.configOptions.find((entry) => entry.category === category)!;
const definition = ANTIGRAVITY_HARNESS;
const known = definition.models.own.known;
const currentRefs = new Set(realCatalogue.all().map((row) => row.ref));
const currentIds = new Set(realCatalogue.all().map((row) => row.id));

describe("Antigravity CLI's models, matched to the catalogue", () => {
  it("knows every model agy offers, by its model option's values and names, and none it does not", () => {
    expect(known.map((model) => [model.value, model.name])).toEqual(
      option("model").options.map((entry) => [entry.value, entry.name]),
    );
  });

  it("gives each model the levels agy's older model list names it with, and none for a model it lists bare", () => {
    const ids = live.models.availableModels.map((model) => model.modelId);
    for (const model of known) {
      const levels = ids.filter((id) => id.startsWith(`${model.value}-`)).map((id) => id.slice(model.value.length + 1));
      expect([...model.levels].toSorted(), model.value).toEqual(levels.toSorted());
    }
  });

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
    const ref = harnessOwnModelRef(definition, "gemini-4-neon");
    expect(ref).toBe("antigravity/gemini-4-neon");
    expect(harnessOwnModelValue(definition, ref)).toBe("gemini-4-neon");
    expect(harnessModelIdFor("antigravity", ref)).toBe("gemini-4-neon");
    expect(harnessModelIdFor("antigravity", "gemini-4-neon")).toBe("gemini-4-neon");
  });

  it("takes agy's thinking level by its real option id, in Arc's own effort names", () => {
    const thought = option("thought_level");
    expect(definition.effort).toMatchObject({ via: "acp-option", id: thought.id });
    expect(definition.effort.levels).toEqual(thought.options.map((entry) => entry.value));
  });

  it("is the only harness with a list of its own, so no other harness's names change", () => {
    expect(HARNESS_IDS.filter((id) => HARNESSES[id].models.own)).toEqual(["antigravity"]);
    expect(harnessOwnModelValue(HARNESSES.claude, "antigravity/gemini-4-neon")).toBeUndefined();
  });
});
