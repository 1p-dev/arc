import type { DiscordSlashCommandConfig } from "player-one/plugin-sdk/config-runtime";

export function resolveDiscordSlashCommandConfig(raw?: DiscordSlashCommandConfig): Required<DiscordSlashCommandConfig> {
  return {
    ephemeral: raw?.ephemeral !== false,
  };
}
