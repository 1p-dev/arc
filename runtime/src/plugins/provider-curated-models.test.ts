import { describe, expect, it } from "vitest";
import {
  fixtureCatalogue,
  fixtureModel,
  installFixtureCatalogue,
  useFixtureCatalogue,
} from "../../test/helpers/models.js";
import { curatedDefaultModelRef, curatedModelDefinitionsForProvider } from "./provider-curated-models.js";

describe("a provider's curated rows, projected for its extension", () => {
  useFixtureCatalogue();

  it("projects every dispatchable row, in catalogue order, with its facts", () => {
    const flagship = fixtureModel("api-flagship");
    const rows = fixtureCatalogue().providers.find((entry) => entry.id === flagship.provider)?.models ?? [];

    const definitions = curatedModelDefinitionsForProvider(flagship.provider);

    expect(definitions.map((definition) => definition.id)).toEqual(rows.map((row) => row.id));
    const projected = definitions.find((definition) => definition.id === flagship.id);
    expect(projected).toMatchObject({
      api: flagship.row.api,
      reasoning: flagship.row.reasoning,
      cost: flagship.row.cost,
      contextWindow: flagship.row.contextWindow,
      maxTokens: flagship.row.maxTokens,
      recommended: true,
    });
  });

  it("leaves out a row that cannot dispatch instead of filling it in", () => {
    const displayOnly = fixtureModel("media-image");

    expect(displayOnly.row.api).toBeUndefined();
    expect(curatedModelDefinitionsForProvider(displayOnly.provider).map((definition) => definition.id)).not.toContain(
      displayOnly.id,
    );
  });

  it("names the provider's recommended row as its default", () => {
    const flagship = fixtureModel("api-flagship");

    expect(curatedDefaultModelRef(flagship.provider)).toBe(flagship.ref);
  });

  it("answers nothing for a provider the catalogue does not carry", () => {
    const unknown = `${fixtureModel("api-flagship").provider}-absent`;

    expect(curatedModelDefinitionsForProvider(unknown)).toEqual([]);
    expect(curatedDefaultModelRef(unknown)).toBeUndefined();
  });
});

describe("the projection reads the catalogue in hand on every call", () => {
  it("follows a catalogue swap without a reload", () => {
    const flagship = fixtureModel("api-flagship");

    const restore = installFixtureCatalogue();
    let underFixture: string | undefined;
    try {
      underFixture = curatedDefaultModelRef(flagship.provider);
    } finally {
      restore();
    }

    expect(underFixture).toBe(flagship.ref);
    expect(curatedDefaultModelRef(flagship.provider)).toBeUndefined();
    expect(curatedModelDefinitionsForProvider(flagship.provider)).toEqual([]);
  });
});
