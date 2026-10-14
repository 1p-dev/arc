import { describe, expect, it } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import { normalizeGoogleModelId, normalizeXaiModelId } from "./model-id-normalization.js";

// The spellings live in the catalogue (a row's otherIds). These pin that the
// two named normalisers answer from it: rows are found by what they are, never
// by id.
const normalisers = { google: normalizeGoogleModelId, xai: normalizeXaiModelId } as const;

describe.each(Object.entries(normalisers))("normalise %s model ids from the catalogue", (provider, normalise) => {
  it("answers a row's id as itself and each of its other ids, in any case, as the row id", () => {
    const handles = realCatalogue.all().filter((handle) => handle.provider === provider);
    expect(handles.length).toBeGreaterThan(0);
    for (const handle of handles) {
      expect(normalise(handle.id)).toBe(handle.id);
      for (const otherId of handle.row.otherIds ?? []) {
        expect(normalise(otherId)).toBe(handle.id);
        expect(normalise(otherId.toUpperCase())).toBe(handle.id);
      }
    }
  });

  it("leaves a superseded id and an unknown id as written", () => {
    const superseded = realCatalogue.superseded(provider);
    expect(normalise(superseded.id)).toBe(superseded.id);
    expect(normalise("player-one-unlisted-model")).toBe("player-one-unlisted-model");
  });
});
