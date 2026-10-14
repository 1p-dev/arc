import { requireExtensionDependency } from "player-one/plugin-sdk/infra-runtime";

type DiscordVoiceSdk = typeof import("@discordjs/voice");

let cachedDiscordVoiceSdk: DiscordVoiceSdk | null = null;

/**
 * @discordjs/voice, loaded on first use. It is only installed in this
 * extension's own node_modules, and the build moves this module into a chunk
 * at the dist root, where a require anchored on the module alone finds
 * nothing (#838).
 */
export function loadDiscordVoiceSdk(): DiscordVoiceSdk {
  cachedDiscordVoiceSdk ??= requireExtensionDependency(
    import.meta.url,
    "discord",
    "@discordjs/voice",
  ) as DiscordVoiceSdk;
  return cachedDiscordVoiceSdk;
}
