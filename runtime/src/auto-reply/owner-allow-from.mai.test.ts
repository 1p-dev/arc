/**
 * The PR #208 r2 review's proof (review/pr208-proofs-r2 @ d19126769b, Lyra 09:29): mai's real channel set (Telegram, WhatsApp, email) with Ops' owner entry
 * `telegram:555000123`. Frank's Telegram id is the owner there and nowhere else; an unprefixed entry names nobody once
 * more than one channel is on.
 */
import { describe, expect, it } from "vitest";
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

describe("PR #208 r2 proof: mai's owner entry", () => {
  const configured = configuredMessagingChannels(MAI);

  it("sees all three channels", () => {
    expect([...configured].toSorted()).toEqual(["email", "telegram", "whatsapp"]);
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

  it("an unprefixed 555000123 names nobody with three channels on (why Ops must prefix it)", () => {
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
