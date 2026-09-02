import type { EasyConfig } from "../config/config.js";
import type { TtsMode } from "../config/types.tts.js";
export { normalizeTtsAutoMode } from "./tts-auto-mode.js";

export function resolveConfiguredTtsMode(cfg: EasyConfig): TtsMode {
  return cfg.messages?.tts?.mode ?? "final";
}
