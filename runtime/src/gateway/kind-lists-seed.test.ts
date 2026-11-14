import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fixtureModel, installFixtureCatalogue } from "../../test/helpers/models.js";
import { closeRoutingStore, readKindLists, setRoutingDbPathForTests, writeKindLists } from "../agents/routing/store.js";
import { curatedDispatchModelId } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { seedKindListsFromConfig } from "./kind-lists-seed.js";

const cfg = (picks: { judgementModel?: string; searchProvider?: string }): PlayerOneConfig =>
  ({
    agents: { defaults: { judgementModel: picks.judgementModel } },
    tools: { web: { search: { provider: picks.searchProvider } } },
  }) as unknown as PlayerOneConfig;

describe("the old one-pick settings read into the kinds' lists", () => {
  beforeEach(() => {
    setRoutingDbPathForTests(":memory:");
  });
  afterEach(() => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
  });

  it("puts each pick first in its kind's routable list and names the setting it carried", async () => {
    const carried = await seedKindListsFromConfig(
      cfg({ judgementModel: "openai/gpt-6-luna", searchProvider: "Brave" }),
    );
    expect(readKindLists("judgement")).toEqual({ routable: ["openai/gpt-6-luna"], notRoutable: [] });
    expect(readKindLists("web-search")).toEqual({ routable: ["brave"], notRoutable: [] });
    expect(carried).toEqual([
      { purpose: "judgement", setting: "agents.defaults.judgementModel" },
      { purpose: "web-search", setting: "tools.web.search.provider" },
    ]);
  });

  it("carries nothing, and reports nothing, for an instance that picked nothing", async () => {
    expect(await seedKindListsFromConfig(cfg({}))).toEqual([]);
    expect(readKindLists("judgement")).toEqual({ routable: [], notRoutable: [] });
  });

  it("run twice, carries a value once: a later boot reports nothing and puts nothing back first", async () => {
    const config = cfg({ judgementModel: "openai/gpt-6-luna" });
    await seedKindListsFromConfig(config);
    // The operator then puts another row first.
    await writeKindLists("judgement", { routable: ["typesafe/jev-1.13.0", "openai/gpt-6-luna"], notRoutable: [] });
    expect(await seedKindListsFromConfig(config)).toEqual([]);
    expect(readKindLists("judgement").routable).toEqual(["typesafe/jev-1.13.0", "openai/gpt-6-luna"]);
  });

  it("keeps the pick ahead of what the operator had already placed, and takes it out of the lower list", async () => {
    await writeKindLists("web-search", { routable: ["tavily"], notRoutable: ["exa", "brave"] });
    await seedKindListsFromConfig(cfg({ searchProvider: "brave" }));
    expect(readKindLists("web-search")).toEqual({ routable: ["brave", "tavily"], notRoutable: ["exa"] });
  });

  it("carries a different value an older writer stored later, at the next boot", async () => {
    await seedKindListsFromConfig(cfg({ searchProvider: "brave" }));
    const carried = await seedKindListsFromConfig(cfg({ searchProvider: "tavily" }));
    expect(carried).toEqual([{ purpose: "web-search", setting: "tools.web.search.provider" }]);
    expect(readKindLists("web-search").routable).toEqual(["tavily", "brave"]);
  });

  it("reads a superseded decision model as its successor, as the judge always did", async () => {
    const restore = installFixtureCatalogue();
    try {
      const judge = fixtureModel("media-judge");
      await seedKindListsFromConfig(cfg({ judgementModel: `${judge.provider}/fixture-judge-legacy` }));
      expect(readKindLists("judgement").routable).toEqual([`${judge.provider}/${judge.id}`]);
    } finally {
      restore();
    }
  });

  it("carries nothing for a decision model named without its provider", async () => {
    expect(await seedKindListsFromConfig(cfg({ judgementModel: "nonsense" }))).toEqual([]);
    expect(readKindLists("judgement")).toEqual({ routable: [], notRoutable: [] });
  });

  describe("images and media (phase 5)", () => {
    const media = (cfg: unknown) => cfg as PlayerOneConfig;

    it("reads the image generation pick and its fallbacks into the rows, first row first, once", async () => {
      const config = media({
        agents: {
          defaults: {
            imageGenerationModel: { primary: "OpenAI/gpt-image-1", fallbacks: ["google/gemini-3-pro-image"] },
          },
        },
      });
      const carried = await seedKindListsFromConfig(config);
      // A superseded id is read as its successor, as every reader always did.
      expect(readKindLists("image-generation").routable).toEqual([
        `openai/${curatedDispatchModelId("openai", "gpt-image-1")}`,
        `google/${curatedDispatchModelId("google", "gemini-3-pro-image")}`,
      ]);
      expect(carried).toEqual([{ purpose: "image-generation", setting: "agents.defaults.imageGenerationModel" }]);
      // The operator moves another row first; a later boot with the same value puts nothing back and reports nothing.
      const [openai, google] = readKindLists("image-generation").routable;
      await writeKindLists("image-generation", { routable: [google, openai], notRoutable: [] });
      expect(await seedKindListsFromConfig(config)).toEqual([]);
      expect(readKindLists("image-generation").routable[0]).toBe(google);
    });

    it("reads both image description settings, the provider entries ahead of the model setting", async () => {
      const carried = await seedKindListsFromConfig(
        media({
          agents: { defaults: { imageModel: { primary: "openai/gpt-5-mini" } } },
          tools: { media: { image: { models: [{ provider: "google", model: "gemini-3-flash-preview" }] } } },
        }),
      );
      expect(readKindLists("image-description").routable).toEqual([
        "google/gemini-3-flash-preview",
        "openai/gpt-5-mini",
      ]);
      expect(carried.map((setting) => setting.setting).toSorted()).toEqual([
        "agents.defaults.imageModel",
        "tools.media.image.models",
      ]);
    });

    it("reads video and audio provider entries, a command-line entry as nothing, and an entry with no model as the provider's default", async () => {
      await seedKindListsFromConfig(
        media({
          tools: {
            media: {
              video: { models: [{ provider: "google", model: "gemini-3-flash-preview" }] },
              audio: {
                models: [
                  { type: "cli", command: "whisper" },
                  { provider: "openai" },
                  { provider: "groq", model: "m", language: "en" },
                ],
              },
            },
          },
        }),
      );
      expect(readKindLists("video-description").routable).toEqual(["google/gemini-3-flash-preview"]);
      const audio = readKindLists("transcription").routable;
      expect(audio).toHaveLength(2);
      expect(audio[0]).toMatch(/^openai\/.+/);
      // An entry with settings of its own is a row as well: the recording chain has no settings to carry.
      expect(audio[1]).toBe("groq/m");
    });

    it("reports each setting it carried by name, and nothing for an instance that picked none of them", async () => {
      expect(await seedKindListsFromConfig(media({}))).toEqual([]);
      const carried = await seedKindListsFromConfig(
        media({
          agents: { defaults: { imageGenerationModel: "openai/gpt-image-1" } },
          tools: {
            media: {
              video: { models: [{ provider: "google", model: "v" }] },
              audio: { models: [{ provider: "openai", model: "m" }] },
            },
          },
        }),
      );
      expect(carried.map((setting) => `${setting.purpose}:${setting.setting}`).toSorted()).toEqual([
        "image-generation:agents.defaults.imageGenerationModel",
        "transcription:tools.media.audio.models",
        "video-description:tools.media.video.models",
      ]);
    });
  });
});
