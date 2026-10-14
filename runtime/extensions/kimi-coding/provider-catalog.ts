import {
  curatedDefaultModelRef,
  curatedModelDefinitionsForProvider,
  type ModelProviderConfig,
} from "player-one/plugin-sdk/provider-models";

// The curated catalogue is Kimi Code's only model source: there is no list in
// code and no fallback id. Older names for a row (kimi-code, k2p5) are that
// row's otherIds. Every read below is made when it is asked, never at import,
// so a refreshed catalogue reaches the next call.

export const KIMI_BASE_URL = "https://api.kimi.com/coding/";
const KIMI_CODING_USER_AGENT = "claude-code/0.1.0";

/** `kimi/<id>` of Kimi Code's recommended catalogue row, or undefined when the catalogue has none (onboarding then seeds no model). */
export function kimiCodingDefaultModelRef(): string | undefined {
  return curatedDefaultModelRef("kimi");
}

/** The catalogue's dispatchable Kimi Code rows on the coding endpoint. */
export function buildKimiCodingProvider(): ModelProviderConfig {
  return {
    baseUrl: KIMI_BASE_URL,
    api: "anthropic-messages",
    headers: {
      "User-Agent": KIMI_CODING_USER_AGENT,
    },
    models: curatedModelDefinitionsForProvider("kimi"),
  };
}

export const KIMI_CODING_BASE_URL = KIMI_BASE_URL;
export const buildKimiProvider = buildKimiCodingProvider;
