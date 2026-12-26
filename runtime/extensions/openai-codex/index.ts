import { definePluginEntry } from "player-one/plugin-sdk/plugin-entry";
import { buildOpenAICodexImageGenerationProvider } from "./codex-image-generation-provider.js";
import { codexLimitResets } from "./limit-resets.js";
import { openaiCodexMediaUnderstandingProvider } from "./media-understanding-provider.js";
import { buildOpenAICodexProviderPlugin } from "./openai-codex-provider.js";

export default definePluginEntry({
  id: "openai-codex",
  name: "OpenAI Codex Provider",
  description: "Bundled OpenAI Codex (ChatGPT OAuth) provider plugin",
  register(api) {
    api.registerProvider({ ...buildOpenAICodexProviderPlugin(), limitResets: codexLimitResets });
    api.registerMediaUnderstandingProvider(openaiCodexMediaUnderstandingProvider);
    api.registerImageGenerationProvider(buildOpenAICodexImageGenerationProvider());
  },
});
