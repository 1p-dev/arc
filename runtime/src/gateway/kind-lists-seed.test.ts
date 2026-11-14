import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fixtureModel, installFixtureCatalogue } from "../../test/helpers/models.js";
import { closeRoutingStore, readKindLists, setRoutingDbPathForTests, writeKindLists } from "../agents/routing/store.js";
import { curatedDispatchModelId } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { defaultEmbeddingModelFor } from "../memory/embedding-catalogue.js";
import { retiredPicksAwaitingCarry, seedKindListsFromConfig } from "./kind-lists-seed.js";

const cfg = (picks: { judgementModel?: string; searchProvider?: string }): PlayerOneConfig =>
  ({
    agents: { defaults: { judgementModel: picks.judgementModel } },
    tools: { web: { search: { provider: picks.searchProvider } } },
  }) as unknown as PlayerOneConfig;

describe("the old one-pick settings read into the kinds' lists", () => {
  let prefsDir: string;
  let prefsPath: string;
  let prevPrefsEnv: string | undefined;
  beforeEach(() => {
    setRoutingDbPathForTests(":memory:");
    // The speech preferences file is read by the seed: a file of this test's own, never the machine's.
    prefsDir = fs.mkdtempSync(path.join(os.tmpdir(), "seed-tts-prefs-"));
    prefsPath = path.join(prefsDir, "tts.json");
    prevPrefsEnv = process.env.PLAYER_ONE_TTS_PREFS;
    process.env.PLAYER_ONE_TTS_PREFS = prefsPath;
  });
  afterEach(() => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    if (prevPrefsEnv === undefined) {
      delete process.env.PLAYER_ONE_TTS_PREFS;
    } else {
      process.env.PLAYER_ONE_TTS_PREFS = prevPrefsEnv;
    }
    fs.rmSync(prefsDir, { recursive: true, force: true });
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

  it("reads a retired setting from the config as stored, which the loaded config no longer holds (phase 8)", async () => {
    const stored = { agents: { defaults: { judgementModel: "openai/gpt-6-luna", pdfModel: "openai/gpt-5-mini" } } };
    const carried = await seedKindListsFromConfig({}, stored);
    expect(readKindLists("judgement").routable).toEqual(["openai/gpt-6-luna"]);
    expect(readKindLists("pdf-reading").routable[0]).toBe(`openai/${curatedDispatchModelId("openai", "gpt-5-mini")}`);
    expect(carried.map((entry) => entry.setting)).toEqual([
      "agents.defaults.judgementModel",
      "agents.defaults.pdfModel",
    ]);
    // The loaded config alone carries nothing: the retired keys are read only from the config as stored.
    closeRoutingStore();
    setRoutingDbPathForTests(":memory:");
    expect(await seedKindListsFromConfig({}, {})).toEqual([]);
  });

  it("holds the legacy migration's write while a retired setting's value is not carried yet, so it is never lost", async () => {
    const stored = { agents: { defaults: { judgementModel: "openai/gpt-6-luna" } } };
    // Before the seed (or after one that failed to write): the value is only in the config as stored.
    expect(retiredPicksAwaitingCarry({}, stored)).toBe(true);
    await seedKindListsFromConfig({}, stored);
    expect(retiredPicksAwaitingCarry({}, stored)).toBe(false);
    // Nothing retired to carry, or a value that names no row: nothing to hold.
    expect(retiredPicksAwaitingCarry({}, {})).toBe(false);
    expect(retiredPicksAwaitingCarry({}, { agents: { defaults: { judgementModel: "nonsense" } } })).toBe(false);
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
  describe("spoken replies (phase 6)", () => {
    const speech = (provider?: string) =>
      ({ messages: { tts: provider ? { provider } : {} } }) as unknown as PlayerOneConfig;

    it("reads messages.tts.provider into the first row, once, and reports it under speech", async () => {
      const carried = await seedKindListsFromConfig(speech("ElevenLabs"));
      expect(readKindLists("spoken-replies")).toEqual({ routable: ["elevenlabs"], notRoutable: [] });
      expect(carried).toEqual([{ purpose: "speech", setting: "messages.tts.provider" }]);
      // The operator moves another row first: a later boot with the same value puts nothing back and reports nothing.
      await writeKindLists("spoken-replies", { routable: ["openai", "elevenlabs"], notRoutable: [] });
      expect(await seedKindListsFromConfig(speech("ElevenLabs"))).toEqual([]);
      expect(readKindLists("spoken-replies").routable).toEqual(["openai", "elevenlabs"]);
    });

    it("reads the legacy edge id as the Microsoft row", async () => {
      await seedKindListsFromConfig(speech("edge"));
      expect(readKindLists("spoken-replies").routable).toEqual(["microsoft"]);
    });

    it("reads the provider /tts provider kept in the preferences file ahead of the config's, which it won over", async () => {
      fs.writeFileSync(prefsPath, JSON.stringify({ tts: { provider: "openai" } }));
      const carried = await seedKindListsFromConfig(speech("elevenlabs"));
      expect(readKindLists("spoken-replies").routable).toEqual(["openai", "elevenlabs"]);
      expect(carried.map((setting) => setting.purpose)).toEqual(["speech", "speech"]);
      expect(carried.map((setting) => setting.setting)).toEqual([
        "messages.tts.provider",
        "the speech provider chosen with /tts provider (the speech preferences file)",
      ]);
    });

    it("carries a different preferences value written later, at the next boot", async () => {
      fs.writeFileSync(prefsPath, JSON.stringify({ tts: { provider: "openai" } }));
      await seedKindListsFromConfig(speech());
      fs.writeFileSync(prefsPath, JSON.stringify({ tts: { provider: "microsoft" } }));
      expect((await seedKindListsFromConfig(speech())).map((setting) => setting.purpose)).toEqual(["speech"]);
      expect(readKindLists("spoken-replies").routable).toEqual(["microsoft", "openai"]);
    });

    it("carries nothing, and reports nothing, for an instance that chose no provider", async () => {
      expect(await seedKindListsFromConfig(speech())).toEqual([]);
      expect(readKindLists("spoken-replies")).toEqual({ routable: [], notRoutable: [] });
    });
  });
  describe("the embedding model (phase 7)", () => {
    const embedding = (memorySearch: Record<string, unknown>): PlayerOneConfig =>
      ({ agents: { defaults: { memorySearch } } }) as unknown as PlayerOneConfig;
    const openaiDefault = defaultEmbeddingModelFor("openai");
    const geminiDefault = defaultEmbeddingModelFor("gemini");

    it("carries the provider and the model into the first row, as memory's own name for the provider, and reports it", async () => {
      const carried = await seedKindListsFromConfig(
        embedding({ provider: "gemini", model: `models/${geminiDefault}`, outputDimensionality: 768 }),
      );
      expect(readKindLists("embedding")).toEqual({ routable: [`gemini/${geminiDefault}`], notRoutable: [] });
      expect(carried).toEqual([
        {
          purpose: "embedding",
          setting: "agents.defaults.memorySearch.provider and agents.defaults.memorySearch.model",
        },
      ]);
    });

    it("reads a provider with no model as the provider's catalogue default, which is the model its index was built on", async () => {
      await seedKindListsFromConfig(embedding({ provider: "openai" }));
      expect(readKindLists("embedding").routable).toEqual([`openai/${openaiDefault}`]);
    });

    it("carries a local model, Ollama and a custom connection as rows of their own, and nothing for auto or a model-less Ollama", async () => {
      await seedKindListsFromConfig(embedding({ provider: "local", local: { modelPath: "/models/embed.gguf" } }));
      expect(readKindLists("embedding").routable).toEqual(["local//models/embed.gguf"]);
      setRoutingDbPathForTests(":memory:");
      await seedKindListsFromConfig(embedding({ provider: "ollama", model: "nomic-embed-text" }));
      expect(readKindLists("embedding").routable).toEqual(["ollama/nomic-embed-text"]);
      setRoutingDbPathForTests(":memory:");
      await seedKindListsFromConfig(embedding({ provider: "my-embedder", model: "bge-m3" }));
      expect(readKindLists("embedding").routable).toEqual(["my-embedder/bge-m3"]);
      setRoutingDbPathForTests(":memory:");
      expect(await seedKindListsFromConfig(embedding({ provider: "auto" }))).toEqual([]);
      expect(await seedKindListsFromConfig(embedding({ provider: "ollama" }))).toEqual([]);
      expect(readKindLists("embedding")).toEqual({ routable: [], notRoutable: [] });
    });

    it("carries a value once: a row the operator moved first stays first at the next boot, and a new value is carried again", async () => {
      const config = embedding({ provider: "openai" });
      await seedKindListsFromConfig(config);
      await writeKindLists("embedding", {
        routable: [`gemini/${geminiDefault}`, `openai/${openaiDefault}`],
        notRoutable: [],
      });
      expect(await seedKindListsFromConfig(config)).toEqual([]);
      expect(readKindLists("embedding").routable[0]).toBe(`gemini/${geminiDefault}`);
      await seedKindListsFromConfig(embedding({ provider: "mistral" }));
      expect(readKindLists("embedding").routable[0]).toBe(`mistral/${defaultEmbeddingModelFor("mistral")}`);
    });
  });
});
