import {
  curatedDefaultModelRef,
  curatedModelDefinitionsForProvider,
  type ModelProviderConfig,
} from "player-one/plugin-sdk/provider-models";

// The curated catalogue is Moonshot's only model source: there is no list in
// code and no fallback id. Every read below is made when it is asked, never at
// import, so a refreshed catalogue reaches the next call.

export const MOONSHOT_BASE_URL = "https://api.moonshot.ai/v1";

/** `moonshot/<id>` of Moonshot's recommended catalogue row, or undefined when the catalogue has none (onboarding then seeds no model). */
export function moonshotDefaultModelRef(): string | undefined {
  return curatedDefaultModelRef("moonshot");
}

/** The catalogue's dispatchable Moonshot rows on the Kimi Open Platform's global endpoint. */
export function buildMoonshotProvider(): ModelProviderConfig {
  return {
    baseUrl: MOONSHOT_BASE_URL,
    api: "openai-completions",
    models: curatedModelDefinitionsForProvider("moonshot"),
  };
}
