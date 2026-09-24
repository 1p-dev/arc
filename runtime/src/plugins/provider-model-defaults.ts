import { curatedImageModelIdsForProvider, recommendedModelForProvider } from "../catalog/curated-models.js";
import type { EasyConfig } from "../config/config.js";
import { ensureModelAllowlistEntry } from "./provider-model-allowlist.js";
import { applyAgentDefaultPrimaryModel } from "./provider-model-primary.js";

// The chat, Codex, image and Gemini defaults are catalogue reads made when they
// are needed, never values captured at import: a hosted catalogue can move a
// provider's recommended row at any time, and a reader must see the move. Each
// answers undefined when the catalogue in hand has no such row, and the
// caller then seeds nothing rather than a model written here.

/** `openai/<id>` of the OpenAI API's recommended row, read from the catalogue in hand. */
export function openaiDefaultModelRef(): string | undefined {
  const id = recommendedModelForProvider("openai");
  return id ? `openai/${id}` : undefined;
}

/** `openai-codex/<id>` of the ChatGPT (Codex) surface's recommended row. */
export function openaiCodexDefaultModelRef(): string | undefined {
  const id = recommendedModelForProvider("codex");
  return id ? `openai-codex/${id}` : undefined;
}

/** The OpenAI API's image-generation model: its first `image: "native"` row, in catalogue order. */
export function openaiDefaultImageModel(): string | undefined {
  return curatedImageModelIdsForProvider("openai")[0];
}

/** `google/<id>` of Google's recommended row. */
export function googleDefaultModelRef(): string | undefined {
  const id = recommendedModelForProvider("google");
  return id ? `google/${id}` : undefined;
}

export const OPENAI_DEFAULT_TTS_MODEL = "gpt-4o-mini-tts";
export const OPENAI_DEFAULT_TTS_VOICE = "alloy";
export const OPENAI_DEFAULT_AUDIO_TRANSCRIPTION_MODEL = "gpt-4o-mini-transcribe";
export const OPENAI_DEFAULT_EMBEDDING_MODEL = "text-embedding-3-small";
export const OPENCODE_GO_DEFAULT_MODEL_REF = "opencode-go/kimi-k2.5";
export const OPENCODE_ZEN_DEFAULT_MODEL = "opencode/claude-opus-4-6";

const LEGACY_OPENCODE_ZEN_DEFAULT_MODELS = new Set(["opencode/claude-opus-4-5", "opencode-zen/claude-opus-4-5"]);

export function applyGoogleGeminiModelDefault(cfg: EasyConfig): {
  next: EasyConfig;
  changed: boolean;
} {
  const model = googleDefaultModelRef();
  return model ? applyAgentDefaultPrimaryModel({ cfg, model }) : { next: cfg, changed: false };
}

export function applyOpenAIProviderConfig(cfg: EasyConfig): EasyConfig {
  const modelRef = openaiDefaultModelRef();
  if (!modelRef) {
    return cfg;
  }
  const next = ensureModelAllowlistEntry({
    cfg,
    modelRef,
  });
  const models = { ...next.agents?.defaults?.models };
  models[modelRef] = {
    ...models[modelRef],
    alias: models[modelRef]?.alias ?? "GPT",
  };

  return {
    ...next,
    agents: {
      ...next.agents,
      defaults: {
        ...next.agents?.defaults,
        models,
      },
    },
  };
}

export function applyOpenAIConfig(cfg: EasyConfig): EasyConfig {
  const modelRef = openaiDefaultModelRef();
  if (!modelRef) {
    return cfg;
  }
  const next = applyOpenAIProviderConfig(cfg);
  return {
    ...next,
    agents: {
      ...next.agents,
      defaults: {
        ...next.agents?.defaults,
        model:
          next.agents?.defaults?.model && typeof next.agents.defaults.model === "object"
            ? {
                ...next.agents.defaults.model,
                primary: modelRef,
              }
            : { primary: modelRef },
      },
    },
  };
}

export function applyOpencodeGoModelDefault(cfg: EasyConfig): {
  next: EasyConfig;
  changed: boolean;
} {
  return applyAgentDefaultPrimaryModel({ cfg, model: OPENCODE_GO_DEFAULT_MODEL_REF });
}

export function applyOpencodeZenModelDefault(cfg: EasyConfig): {
  next: EasyConfig;
  changed: boolean;
} {
  return applyAgentDefaultPrimaryModel({
    cfg,
    model: OPENCODE_ZEN_DEFAULT_MODEL,
    legacyModels: LEGACY_OPENCODE_ZEN_DEFAULT_MODELS,
  });
}
