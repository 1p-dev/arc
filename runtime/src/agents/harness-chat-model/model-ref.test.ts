import { describe, expect, it } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../../test/helpers/models.js";
import { harnessModelRefOf } from "./model-ref.js";

/**
 * A harness's own name for a model reads as the catalogue ref the picker and a reply's footer speak: by what the
 * session's endpoint serves it first, then on the catalogue rows of the harness's providers, then as the ref it is.
 * The fixture's named rows carry Claude Code names (`harnessNames`), as the real Anthropic rows do.
 */

useFixtureCatalogue();

const named = () => fixtureModel("named-flagship");
const small = () => fixtureModel("named-small");

function servedOf(...models: Array<ReturnType<typeof fixtureModel>>) {
  return {
    provider: models[0].provider,
    served: models.map((model) => ({ id: model.id, names: { ...model.row.harnessNames } })),
  };
}

describe("a harness's model name, as a catalogue ref", () => {
  it("reads a served model by its id, its name in a harness's vocabulary, a variant of it, or its ref", () => {
    const model = named();
    const alias = model.row.harnessNames?.claude ?? "";
    for (const name of [alias, model.id, `${alias}[1m]`, model.ref]) {
      expect(harnessModelRefOf({ name, served: servedOf(model, small()), providers: [] }), name).toEqual({
        provider: model.provider,
        model: model.id,
      });
    }
  });

  it("reads a harness's name on the catalogue's rows of its providers when no endpoint serves it", () => {
    const model = small();
    for (const name of Object.values(model.row.harnessNames ?? {})) {
      expect(harnessModelRefOf({ name, providers: [model.provider] }), name).toEqual({
        provider: model.provider,
        model: model.id,
      });
    }
  });

  it("reads a qualified id behind a harness's settings provider by the catalogue provider in it", () => {
    const model = named();
    expect(harnessModelRefOf({ name: `arc/${model.ref}`, providers: [] })).toEqual({
      provider: model.provider,
      model: model.id,
    });
  });

  it("keeps a name nothing knows, on the harness's provider, so a reply still names it", () => {
    const provider = named().provider;
    expect(harnessModelRefOf({ name: "harness-own-model", providers: [provider] })).toEqual({
      provider,
      model: "harness-own-model",
    });
    expect(harnessModelRefOf({ name: "somebody/some-model", providers: [] })).toEqual({
      provider: "somebody",
      model: "some-model",
    });
  });

  it("is nothing for an empty name, or a bare one with no provider to put it on", () => {
    expect(harnessModelRefOf({ name: undefined, providers: [named().provider] })).toBeUndefined();
    expect(harnessModelRefOf({ name: "  ", providers: [named().provider] })).toBeUndefined();
    expect(harnessModelRefOf({ name: "mystery", providers: [] })).toBeUndefined();
  });
});
