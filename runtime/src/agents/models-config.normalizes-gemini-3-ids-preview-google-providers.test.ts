import { describe, expect, it } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { ModelDefinitionConfig } from "../config/types.models.js";
import { installModelsConfigTestHooks, withModelsTempHome } from "./models-config.e2e-harness.js";
import { ensurePlayerOneModelsJson } from "./models-config.js";
import { readGeneratedModelsJson } from "./models-config.test-utils.js";

function createGoogleModelsConfig(models: ModelDefinitionConfig[]): PlayerOneConfig {
  return {
    models: {
      providers: {
        google: {
          baseUrl: "https://generativelanguage.googleapis.com/v1beta",
          apiKey: "GEMINI_KEY", // pragma: allowlist secret
          api: "google-generative-ai",
          models,
        },
      },
    },
  };
}

async function expectGeneratedGoogleModelIds(ids: string[]) {
  const parsed = await readGeneratedModelsJson<{
    providers: Record<string, { models: Array<{ id: string }> }>;
  }>();
  expect(parsed.providers.google?.models?.map((model) => model.id)).toEqual(ids);
}

describe("models-config", () => {
  installModelsConfigTestHooks();

  it("rewrites a Google row's other id to the row id, and leaves a superseded id for the boot check", async () => {
    // Found by what they are, never by id: a row with an other id, and a superseded id.
    const spelled = realCatalogue.where(
      "a google row with an other id",
      (row) => row.provider === "google" && (row.otherIds?.length ?? 0) > 0,
    );
    const superseded = realCatalogue.superseded("google");
    const definition = (id: string): ModelDefinitionConfig => ({
      id,
      name: id,
      api: "google-generative-ai",
      reasoning: true,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1048576,
      maxTokens: 65536,
    });
    await withModelsTempHome(async () => {
      const cfg = createGoogleModelsConfig([definition(spelled.row.otherIds?.[0] ?? ""), definition(superseded.id)]);

      await ensurePlayerOneModelsJson(cfg);
      await expectGeneratedGoogleModelIds([spelled.id, superseded.id]);
    });
  });

  it("normalizes the deprecated google flash preview id to the working preview id", async () => {
    await withModelsTempHome(async () => {
      const cfg = createGoogleModelsConfig([
        {
          id: "gemini-3.1-flash-preview",
          name: "Gemini 3.1 Flash Preview",
          api: "google-generative-ai",
          reasoning: false,
          input: ["text", "image"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 1048576,
          maxTokens: 65536,
        },
      ]);

      await ensurePlayerOneModelsJson(cfg);
      await expectGeneratedGoogleModelIds(["gemini-3-flash-preview"]);
    });
  });
});
