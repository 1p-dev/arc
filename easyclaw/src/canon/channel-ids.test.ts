import { describe, expect, it } from "vitest";
import {
  CHANNEL_ENV_PREFIXES,
  CHANNEL_IDS,
  CHAT_CHANNEL_ALIASES,
  CHAT_CHANNEL_ORDER,
  isReservedChannelConfigKey,
  KNOWN_STATIC_CHANNEL_IDS,
  RESERVED_CHANNEL_CONFIG_KEYS,
} from "./channel-ids.js";

// Each pin restates the exact pre-canon literal, so an edit to the vocabulary
// is a visible test diff, never a silent drift. The literals' history: the
// ordered id list from channels/ids.ts, the alias table from
// channels/registry.ts, the env-prefix pairs from channels/config-presence.ts,
// the reserved keys from config/validation.ts:444, config-presence.ts:7 and
// plugin-auto-enable.ts:250/:265 (all pre-canon, at b5273237b).
describe("canon channel-id vocabulary pins", () => {
  it("keeps the built-in chat channel list and its catalogue order", () => {
    expect([...CHAT_CHANNEL_ORDER]).toEqual([
      "telegram",
      "whatsapp",
      "discord",
      "irc",
      "googlechat",
      "slack",
      "signal",
      "imessage",
      "line",
    ]);
    expect([...CHANNEL_IDS]).toEqual([...CHAT_CHANNEL_ORDER]);
  });

  it("keeps the alias spellings", () => {
    expect(CHAT_CHANNEL_ALIASES).toEqual({
      imsg: "imessage",
      "internet-relay-chat": "irc",
      "google-chat": "googlechat",
      gchat: "googlechat",
    });
  });

  it("keeps the reserved channel-config keys", () => {
    expect([...RESERVED_CHANNEL_CONFIG_KEYS]).toEqual(["defaults", "modelByChannel"]);
    expect(isReservedChannelConfigKey("defaults")).toBe(true);
    expect(isReservedChannelConfigKey("modelByChannel")).toBe(true);
    expect(isReservedChannelConfigKey("telegram")).toBe(false);
  });

  it("keeps the env-prefix pairs, order included", () => {
    expect(CHANNEL_ENV_PREFIXES.map(([prefix, channelId]) => `${prefix}=${channelId}`)).toEqual([
      "BLUEBUBBLES_=bluebubbles",
      "DISCORD_=discord",
      "GOOGLECHAT_=googlechat",
      "IRC_=irc",
      "LINE_=line",
      "MATRIX_=matrix",
      "MSTEAMS_=msteams",
      "SIGNAL_=signal",
      "SLACK_=slack",
      "TELEGRAM_=telegram",
      "WHATSAPP_=whatsapp",
      "ZALOUSER_=zalouser",
      "ZALO_=zalo",
    ]);
  });

  it("keeps imessage env-inconfigurable and the extended ids extension-served", () => {
    const envIds = new Set<string>(CHANNEL_ENV_PREFIXES.map(([, channelId]) => channelId));
    expect(envIds.has("imessage")).toBe(false);
    const extended = [...envIds].filter(
      (channelId) => !(CHANNEL_IDS as readonly string[]).includes(channelId),
    );
    expect(extended.sort()).toEqual(["bluebubbles", "matrix", "msteams", "zalo", "zalouser"]);
  });
});

describe("canon channel-id vocabulary invariants", () => {
  it("aliases map non-canonical spellings onto built-in ids only", () => {
    for (const [alias, target] of Object.entries(CHAT_CHANNEL_ALIASES)) {
      expect((CHANNEL_IDS as readonly string[]).includes(alias)).toBe(false);
      expect((CHANNEL_IDS as readonly string[]).includes(target)).toBe(true);
    }
  });

  it("keeps ids lowercase and prefixes uppercase with a trailing underscore, both unique", () => {
    const ids = CHANNEL_ENV_PREFIXES.map(([, channelId]) => channelId);
    const prefixes = CHANNEL_ENV_PREFIXES.map(([prefix]) => prefix);
    expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(prefixes).size).toBe(prefixes.length);
    for (const channelId of [...CHANNEL_IDS, ...ids]) {
      expect(channelId).toBe(channelId.toLowerCase());
      expect(channelId.length).toBeGreaterThan(0);
    }
    for (const prefix of prefixes) {
      expect(prefix).toBe(prefix.toUpperCase());
      expect(prefix.endsWith("_")).toBe(true);
    }
  });

  it("keeps reserved keys disjoint from every known channel id", () => {
    for (const key of RESERVED_CHANNEL_CONFIG_KEYS) {
      expect(KNOWN_STATIC_CHANNEL_IDS.includes(key)).toBe(false);
    }
  });

  it("derives the known-static set as built-ins plus env-known ids", () => {
    expect([...KNOWN_STATIC_CHANNEL_IDS].sort()).toEqual(
      [
        ...new Set([...CHANNEL_IDS, ...CHANNEL_ENV_PREFIXES.map(([, channelId]) => channelId)]),
      ].sort(),
    );
  });
});
