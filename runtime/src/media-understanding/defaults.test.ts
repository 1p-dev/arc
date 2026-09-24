import { describe, expect, it } from "vitest";
import { fixtureModel, realCatalogue, useFixtureCatalogue } from "../../test/helpers/models.js";
import {
  AUTO_AUDIO_KEY_PROVIDERS,
  AUTO_IMAGE_KEY_PROVIDERS,
  AUTO_VIDEO_KEY_PROVIDERS,
  defaultAudioModelFor,
  defaultImageModelFor,
} from "./defaults.js";

describe("defaultAudioModelFor, on the real catalogue", () => {
  it("answers each audio provider's transcription default", () => {
    for (const provider of ["openai", "groq", "deepgram", "mistral"]) {
      expect(defaultAudioModelFor(provider), provider).toBe(
        realCatalogue.kindDefault("transcription", provider, "transcription").id,
      );
    }
  });

  it("falls back to a chat row's audio-description default, where a provider transcribes with a chat model", () => {
    const describer = realCatalogue.where(
      "a row marked as its provider's audio-description default",
      (row) => row.defaultFor?.includes("audio-description") === true,
    );
    expect(realCatalogue.kindRows("transcription", describer.provider)).toEqual([]);
    expect(defaultAudioModelFor(describer.provider)).toBe(describer.id);
  });

  it("names no model for a provider the catalogue names none for", () => {
    expect(defaultAudioModelFor("not-a-curated-provider")).toBeUndefined();
  });
});

describe("AUTO_AUDIO_KEY_PROVIDERS", () => {
  it("includes mistral auto key resolution", () => {
    expect(AUTO_AUDIO_KEY_PROVIDERS).toContain("mistral");
  });
});

describe("AUTO_VIDEO_KEY_PROVIDERS", () => {
  it("includes moonshot auto key resolution", () => {
    expect(AUTO_VIDEO_KEY_PROVIDERS).toContain("moonshot");
  });
});

describe("AUTO_IMAGE_KEY_PROVIDERS", () => {
  it("includes minimax-portal auto key resolution", () => {
    expect(AUTO_IMAGE_KEY_PROVIDERS).toContain("minimax-portal");
  });
});

describe("defaultImageModelFor, on the real catalogue", () => {
  it("answers the row a provider marks as its image-description default", () => {
    const marked = realCatalogue.where(
      "a row marked as its provider's image-description default",
      (row) => row.defaultFor?.includes("image-description") === true,
    );
    expect(defaultImageModelFor(marked.provider)).toBe(marked.id);
  });

  it("falls back to a provider's recommended row when that takes images", () => {
    const recommended = realCatalogue.where(
      "a recommended row that takes images, on a provider with no image-description default",
      (row) =>
        row.recommended === true &&
        row.input.includes("image") &&
        !realCatalogue
          .all()
          .some((other) => other.provider === row.provider && other.row.defaultFor?.includes("image-description")),
    );
    expect(defaultImageModelFor(recommended.provider)).toBe(recommended.id);
  });

  it("names no model for a provider the catalogue does not curate", () => {
    expect(defaultImageModelFor("not-a-curated-provider")).toBeUndefined();
  });
});

describe("defaultImageModelFor, on the fixture", () => {
  useFixtureCatalogue();

  it("prefers the marked row over the recommended one", () => {
    const describer = fixtureModel("l2-describer");
    expect(fixtureModel("l2-flagship").row.recommended).toBe(true);
    expect(defaultImageModelFor(describer.provider)).toBe(describer.id);
  });

  it("reads the catalogue in hand, not one captured at import", () => {
    // The fixture's api provider has no marked row: its recommended row takes images.
    const flagship = fixtureModel("api-flagship");
    expect(defaultImageModelFor(flagship.provider)).toBe(flagship.id);
  });
});
