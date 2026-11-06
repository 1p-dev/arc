/**
 * Canon: the channel-id vocabulary (single-source-of-truth seed 5, fact F2).
 *
 * One module answers: which chat channel ids are built in and in what order,
 * which spellings alias to them, which keys under `channels.*` are reserved
 * non-channel keys, and which environment prefix marks each statically known
 * channel as configured. Before this module those answers lived as
 * independent literals in four files (channels/ids.ts, the alias table in
 * channels/registry.ts, the env-prefix pairs in channels/config-presence.ts,
 * and the reserved keys spelled out in validation, config-presence and
 * plugin-auto-enable), and the env-prefix list already knew five channel ids
 * the built-in list did not.
 *
 * Two seams are deliberately NOT owned here:
 * - Plugin-declared channels. Manifests widen the vocabulary at runtime
 *   (config/validation.ts, plugins/manifest-registry.ts); that widening is
 *   process-relative today (it inherits the discovery ownership guard) and is
 *   tracked as defects on the plugin-loading map, not solved by this table.
 * - Channel catalogue metadata (labels, docs, systemImage) stays in
 *   channels/registry.ts; it describes channels, it does not define them.
 *
 * This module must stay a leaf (no imports), so shared config/sandbox code
 * can use it without pulling channel or plugin runtime state -- the same
 * promise channels/ids.ts made, which now re-exports from here.
 *
 * Background: private-repo/1p/plans/single-source-of-truth/details/plugin-loading-map.md (F2),
 * canon.md ruling 16.
 */

/** Built-in chat channels, in catalogue order. */
export const CHAT_CHANNEL_ORDER = [
  "telegram",
  "whatsapp",
  "discord",
  "irc",
  "googlechat",
  "slack",
  "signal",
  "imessage",
  "line",
] as const;

export type ChatChannelId = (typeof CHAT_CHANNEL_ORDER)[number];

export const CHANNEL_IDS = [...CHAT_CHANNEL_ORDER] as const;

/** Accepted alternate spellings for built-in chat channel ids. */
export const CHAT_CHANNEL_ALIASES: Record<string, ChatChannelId> = {
  imsg: "imessage",
  "internet-relay-chat": "irc",
  "google-chat": "googlechat",
  gchat: "googlechat",
};

/** Keys under `channels.*` that are configuration, not channel ids. */
export const RESERVED_CHANNEL_CONFIG_KEYS = ["defaults", "modelByChannel"] as const;

export type ReservedChannelConfigKey = (typeof RESERVED_CHANNEL_CONFIG_KEYS)[number];

export function isReservedChannelConfigKey(key: string): key is ReservedChannelConfigKey {
  return (RESERVED_CHANNEL_CONFIG_KEYS as readonly string[]).includes(key);
}

/**
 * Environment-variable prefix -> channel id, for "is this channel configured
 * by env". Wider than the built-in list: bluebubbles, matrix, msteams,
 * zalouser and zalo are extension-served channels the platform still knows
 * statically. imessage is deliberately absent -- it has no env-configured
 * form. The TELEGRAM_BOT_TOKEN exact-name special case stays with the
 * consumer (channels/config-presence.ts).
 */
export const CHANNEL_ENV_PREFIXES = [
  ["BLUEBUBBLES_", "bluebubbles"],
  ["DISCORD_", "discord"],
  ["GOOGLECHAT_", "googlechat"],
  ["IRC_", "irc"],
  ["LINE_", "line"],
  ["MATRIX_", "matrix"],
  ["MSTEAMS_", "msteams"],
  ["SIGNAL_", "signal"],
  ["SLACK_", "slack"],
  ["TELEGRAM_", "telegram"],
  ["WHATSAPP_", "whatsapp"],
  ["ZALOUSER_", "zalouser"],
  ["ZALO_", "zalo"],
] as const satisfies ReadonlyArray<readonly [string, string]>;

/** Every channel id the platform knows statically (built-in or env-known). */
export const KNOWN_STATIC_CHANNEL_IDS: readonly string[] = [
  ...new Set<string>([...CHANNEL_IDS, ...CHANNEL_ENV_PREFIXES.map(([, channelId]) => channelId)]),
];

/**
 * The coding-harness channel (private-repo/1p/plans/easy-mcp/PLAN.md): one id for four
 * readings of the same fact. It is the bundled `mcp` extension's channel, an
 * agent's `message` tool sends to a harness on it, a harness is a contact on it
 * (its address is its API key's id), and a harness's own turns carry it as
 * their `sourceChannel`. An agent's chat with a harness is
 * `agent:<agent>:mcp:default:direct:<key id>`.
 *
 * Deliberately NOT in the built-in list above: the channel is extension-served,
 * outbound only, and has nothing to configure. The extension cannot import
 * `src/` and spells it out; `mcp-channel.extension-parity.test.ts` pins that copy.
 */
export const MCP_CHANNEL_ID = "mcp";
