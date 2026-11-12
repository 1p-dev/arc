import { describe, expect, it } from "vitest";
import { fixtureModel, realCatalogue, useFixtureCatalogue } from "../../test/helpers/models.js";
import { curatedDefaultsFor } from "../catalog/curated-models.js";
import {
  catalogueMediaProviders,
  defaultAudioModelFor,
  defaultImageModelFor,
  defaultVideoModelFor,
} from "./defaults.js";
import { buildMediaUnderstandingRegistry } from "./provider-registry.js";
import { autoMediaProviders } from "./runner.js";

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

describe("the catalogue's providers for each media job, held to the media adapter table", () => {
  // No provider list of media's own: "auto" walks the catalogue's providers for a
  // job (plan one-provider-connection, phase 5), so a catalogue file that offers a
  // job no adapter serves fails here.
  const adapters = buildMediaUnderstandingRegistry();

  it("has a transcriber for every provider the catalogue names a transcription or audio-description model for", () => {
    const providers = catalogueMediaProviders("audio");
    expect(providers).toEqual(expect.arrayContaining(["openai", "groq", "deepgram", "mistral", "google"]));
    for (const provider of providers) {
      expect(typeof adapters.get(provider)?.transcribeAudio, provider).toBe("function");
    }
  });

  it("can describe images for every provider whose file marks an image-description default", () => {
    const marked = [...new Set(curatedDefaultsFor("image-description").map((entry) => entry.provider))];
    expect(marked.length).toBeGreaterThan(0);
    for (const provider of marked) {
      expect(catalogueMediaProviders("image"), provider).toContain(provider);
      expect(typeof adapters.get(provider)?.describeImage, provider).toBe("function");
    }
  });

  it("can describe videos for every provider whose file marks a video-description default", () => {
    const providers = catalogueMediaProviders("video");
    expect(providers.length).toBeGreaterThan(0);
    for (const provider of providers) {
      expect(defaultVideoModelFor(provider), provider).toBeDefined();
      expect(typeof adapters.get(provider)?.describeVideo, provider).toBe("function");
    }
  });

  it("auto walks them in catalogue order, keeping those an adapter serves", () => {
    for (const capability of ["image", "audio", "video"] as const) {
      const auto = autoMediaProviders(capability, adapters);
      const order = catalogueMediaProviders(capability);
      expect(auto, capability).toEqual(order.filter((provider) => auto.includes(provider)));
      expect(auto.length, capability).toBeGreaterThan(0);
    }
    expect(autoMediaProviders("audio", adapters)).toEqual(catalogueMediaProviders("audio"));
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
