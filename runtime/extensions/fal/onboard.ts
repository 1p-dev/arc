import { curatedImageModelIdsForProvider } from "easy/plugin-sdk/curated-models";
import type { EasyConfig } from "easy/plugin-sdk/provider-onboard";

/** `fal/<id>` of the catalogue's first fal image row, read when asked; undefined when the catalogue has none. */
export function falDefaultImageModelRef(): string | undefined {
  const id = curatedImageModelIdsForProvider("fal")[0];
  return id ? `fal/${id}` : undefined;
}

/** Makes the catalogue's fal image row the image-generation default, unless one is already set. */
export function applyFalConfig(cfg: EasyConfig): EasyConfig {
  if (cfg.agents?.defaults?.imageGenerationModel) {
    return cfg;
  }
  const primary = falDefaultImageModelRef();
  if (!primary) {
    return cfg;
  }
  return {
    ...cfg,
    agents: {
      ...cfg.agents,
      defaults: {
        ...cfg.agents?.defaults,
        imageGenerationModel: { primary },
      },
    },
  };
}
