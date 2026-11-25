/**
 * The PR #208 r2 review's proof (review/pr208-proofs-r2 @ d19126769b, Lyra 09:29): mai's real channel set (Telegram, WhatsApp, email) with Ops' owner entry
 * `telegram:555000123`. Frank's Telegram id is the owner there and nowhere else; an unprefixed entry names nobody once
 * more than one channel is on.
 *
 * The channel count comes from the resolver that decides which channel plugins load
 * (`listPotentialConfiguredChannelIds`; Bram's ruling on PR #208), so env-configured channels count and the
 * `email: { enabled: true }` stub does not. Each
 * case passes its env, with WhatsApp auth state pointed at an empty directory, so the runner's own env and home never
 * add a channel.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveEntryOrigin, turnIsInside } from "../sessions/message-origin.js";
import { configuredMessagingChannels, ownerEntriesForChannel } from "./owner-allow-from.js";

const MAI = {
  channels: {
    telegram: { enabled: true, dmPolicy: "allowlist", allowFrom: ["555000123", "111"] },
    whatsapp: { enabled: true, dmPolicy: "allowlist", allowFrom: ["+356000000"] },
    email: { enabled: true },
  },
  commands: { ownerAllowFrom: ["telegram:555000123"] },
} as unknown as PlayerOneConfig;

const emptyOAuthDir = fs.mkdtempSync(path.join(os.tmpdir(), "owner-mai-oauth-"));
afterAll(() => fs.rmSync(emptyOAuthDir, { recursive: true, force: true }));
/** An env that configures no channel, plus `extra`. */
const envWith = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  PLAYER_ONE_OAUTH_DIR: emptyOAuthDir,
  ...extra,
});

describe("PR #208 r2 proof: mai's owner entry", () => {
  const configured = configuredMessagingChannels(MAI, envWith());

  it("sees Telegram and WhatsApp; the email stub holding only enabled loads no plugin and does not count", () => {
    expect([...configured].toSorted()).toEqual(["telegram", "whatsapp"]);
  });

  it("telegram:555000123 names Frank on Telegram", () => {
    expect(
      ownerEntriesForChannel({
        raw: MAI.commands?.ownerAllowFrom,
        providerId: "telegram",
        configuredChannels: configured,
      }),
    ).toEqual(["555000123"]);
  });

  for (const provider of ["whatsapp", "email", "discord", "signal"]) {
    it(`and nobody on ${provider}`, () => {
      expect(
        ownerEntriesForChannel({
          raw: MAI.commands?.ownerAllowFrom,
          providerId: provider,
          configuredChannels: configured,
        }),
      ).toEqual([]);
    });
  }

  it("an unprefixed 555000123 names nobody with two channels on (why Ops must prefix it)", () => {
    for (const provider of ["telegram", "whatsapp", "email"]) {
      expect(
        ownerEntriesForChannel({ raw: ["555000123"], providerId: provider, configuredChannels: configured }),
      ).toEqual([]);
    }
  });

  it('"*" and "telegram:*" name nobody', () => {
    expect(
      ownerEntriesForChannel({ raw: ["*", "telegram:*"], providerId: "telegram", configuredChannels: configured }),
    ).toEqual([]);
  });

  it("Frank's owner verdict gives operator, inside; a non-owner on the same channel gives contact, outside", () => {
    const frank = resolveEntryOrigin({
      senderIsOwner: true,
      ownerAuthoritySource: "connection",
      externalChannel: true,
    });
    expect(frank).toBe("operator");
    expect(turnIsInside({ origin: frank, passedOn: false })).toBe(true);
    const other = resolveEntryOrigin({ senderIsOwner: false, ownerAuthoritySource: "none", externalChannel: true });
    expect(other).toBe("contact");
    expect(turnIsInside({ origin: other, passedOn: false })).toBe(false);
  });
});

describe("the channel count is the plugin loader's, env-configured channels included", () => {
  const whatsappOnly = {
    channels: { whatsapp: { enabled: true, dmPolicy: "allowlist", allowFrom: ["+356000000"] } },
  } as unknown as PlayerOneConfig;

  it("a channel set up only by env counts: whatsapp in config plus TELEGRAM_BOT_TOKEN is two channels", () => {
    const configured = configuredMessagingChannels(whatsappOnly, envWith({ TELEGRAM_BOT_TOKEN: "x" }));
    expect([...configured].toSorted()).toEqual(["telegram", "whatsapp"]);
    for (const provider of ["telegram", "whatsapp"]) {
      expect(
        ownerEntriesForChannel({ raw: ["555000123"], providerId: provider, configuredChannels: configured }),
      ).toEqual([]);
    }
  });

  it("with one channel configured and an empty env, an unprefixed entry names the operator there only", () => {
    const configured = configuredMessagingChannels(whatsappOnly, envWith());
    expect(configured).toEqual(["whatsapp"]);
    expect(
      ownerEntriesForChannel({ raw: ["+356000000"], providerId: "whatsapp", configuredChannels: configured }),
    ).toEqual(["+356000000"]);
    for (const provider of ["telegram", "discord"]) {
      expect(
        ownerEntriesForChannel({ raw: ["+356000000"], providerId: provider, configuredChannels: configured }),
      ).toEqual([]);
    }
  });

  it("one channel named by config and by env, under two spellings, is one channel", () => {
    const telegramCfg = { channels: { Telegram: { botToken: "t" } } } as unknown as PlayerOneConfig;
    expect(configuredMessagingChannels(telegramCfg, envWith({ TELEGRAM_BOT_TOKEN: "x" }))).toEqual(["telegram"]);
  });

  it("telegram:555000123 names Frank on Telegram, and nobody elsewhere, whatever the env adds", () => {
    const raw = MAI.commands?.ownerAllowFrom;
    const extras: Array<Record<string, string>> = [
      {},
      { TELEGRAM_BOT_TOKEN: "x" },
      { DISCORD_BOT_TOKEN: "d", SIGNAL_ACCOUNT: "+1" },
    ];
    for (const extra of extras) {
      const configuredChannels = configuredMessagingChannels(MAI, envWith(extra));
      expect(ownerEntriesForChannel({ raw, providerId: "telegram", configuredChannels })).toEqual(["555000123"]);
      for (const provider of ["whatsapp", "discord", "signal"]) {
        expect(ownerEntriesForChannel({ raw, providerId: provider, configuredChannels })).toEqual([]);
      }
    }
  });
});
