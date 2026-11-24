/**
 * Who is the operator on a channel: only an explicit entry in `commands.ownerAllowFrom`, for that channel
 * (T-inside-rule, item 21; the trust manager, 24 Nov 2026). Owner authority is what makes a channel turn inside,
 * so nothing widens it by default:
 *
 * - a "*" is no owner at all;
 * - an entry with no channel prefix is an owner only when one messaging channel is configured, so a numeric id on one
 *   channel never matches a different person with the same id on another;
 * - an empty owner list never falls back to the channel's allowFrom, or a channel's own users list, for OWNER
 *   authority. Those still decide who may send and run commands, as before.
 */
import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveEntryOrigin, turnIsInside } from "../sessions/message-origin.js";
import { resolveCommandAuthorization } from "./command-auth.js";
import { configuredMessagingChannels, ownerEntriesForChannel } from "./owner-allow-from.js";
import type { MsgContext } from "./templating.js";
import { installDiscordRegistryHooks } from "./test-helpers/command-auth-registry-fixture.js";

installDiscordRegistryHooks();

const OWNER_ID = "1000001";

function auth(cfg: Record<string, unknown>, ctx: Partial<MsgContext>) {
  return resolveCommandAuthorization({
    ctx: { Surface: ctx.Provider, ...ctx } as MsgContext,
    cfg: cfg as PlayerOneConfig,
    commandAuthorized: true,
  });
}

const discordSender = (id: string): Partial<MsgContext> => ({
  Provider: "discord",
  From: `discord:${id}`,
  SenderId: id,
  ChatType: "direct",
});

describe("a wildcard is nobody's owner list", () => {
  it('"*" makes no sender the owner', () => {
    const result = auth({ channels: { discord: {} }, commands: { ownerAllowFrom: ["*"] } }, discordSender("anyone"));
    expect(result.senderIsOwner).toBe(false);
  });

  it('"*" beside a real entry keeps only the real entry', () => {
    const cfg = { channels: { discord: {} }, commands: { ownerAllowFrom: ["*", `discord:${OWNER_ID}`] } };
    expect(auth(cfg, discordSender(OWNER_ID)).senderIsOwner).toBe(true);
    expect(auth(cfg, discordSender("2000002")).senderIsOwner).toBe(false);
  });
});

describe("an entry with no channel prefix", () => {
  it("is the owner on the one messaging channel configured", () => {
    const cfg = { channels: { discord: {} }, commands: { ownerAllowFrom: [OWNER_ID] } };
    expect(auth(cfg, discordSender(OWNER_ID)).senderIsOwner).toBe(true);
  });

  it("is nobody's owner when several messaging channels are configured: the same id elsewhere is somebody else", () => {
    const cfg = { channels: { discord: {}, whatsapp: {} }, commands: { ownerAllowFrom: [OWNER_ID] } };
    expect(auth(cfg, discordSender(OWNER_ID)).senderIsOwner).toBe(false);
  });

  it("a prefixed entry matches its own channel only, however many are configured", () => {
    const cfg = { channels: { discord: {}, whatsapp: {} }, commands: { ownerAllowFrom: [`discord:${OWNER_ID}`] } };
    expect(auth(cfg, discordSender(OWNER_ID)).senderIsOwner).toBe(true);
    expect(
      auth(cfg, { Provider: "whatsapp", From: `whatsapp:${OWNER_ID}`, SenderId: OWNER_ID, ChatType: "direct" })
        .senderIsOwner,
    ).toBe(false);
  });

  it("a channel switched off does not count as configured", () => {
    const cfg = { channels: { discord: {}, whatsapp: { enabled: false } }, commands: { ownerAllowFrom: [OWNER_ID] } };
    expect(auth(cfg, discordSender(OWNER_ID)).senderIsOwner).toBe(true);
  });
});

describe("an empty owner list falls back to nothing for owner authority", () => {
  it("the channel's allowFrom lets a sender in, but does not make them the owner", () => {
    const result = auth({ channels: { discord: { allowFrom: [OWNER_ID] } } }, discordSender(OWNER_ID));
    expect(result.senderIsOwner).toBe(false);
    expect(result.isAuthorizedSender).toBe(true);
  });

  it("two senders on the channel's allowFrom: neither is the owner, both are contacts, and neither drives", () => {
    const cfg = { channels: { discord: { allowFrom: [OWNER_ID, "2000002"] } } };
    for (const id of [OWNER_ID, "2000002"]) {
      const result = auth(cfg, discordSender(id));
      expect(result.senderIsOwner).toBe(false);
      expect(result.isAuthorizedSender).toBe(true);
      const origin = resolveEntryOrigin({
        provenanceKind: "external_user",
        senderIsOwner: result.senderIsOwner,
        ownerAuthoritySource: result.ownerAuthoritySource,
        externalChannel: true,
      });
      expect(origin).toBe("contact");
      // The turn half of insideTurnDrives, which it asks first: refused.
      expect(turnIsInside({ origin, passedOn: false })).toBe(false);
    }
  });

  it("a channel's own users list (the context owner list) does not make them the owner either", () => {
    const result = auth({ channels: { discord: {} } }, { ...discordSender(OWNER_ID), OwnerAllowFrom: [OWNER_ID] });
    expect(result.senderIsOwner).toBe(false);
  });
});

describe("the pure readers", () => {
  // A key no loaded plugin names still counts: more channels only ever narrows an unprefixed entry.
  it("lists the messaging channels configured and switched on", () => {
    expect(
      configuredMessagingChannels({
        channels: { defaults: {}, modelByChannel: {}, discord: {}, whatsapp: { enabled: false }, telegram: {} },
      } as unknown as PlayerOneConfig).toSorted(),
    ).toEqual(["discord", "telegram"]);
  });

  it("keeps an owner entry for its own channel, and an unprefixed one only with one channel configured", () => {
    const raw = ["*", `whatsapp:${OWNER_ID}`, "discord:9", OWNER_ID];
    expect(ownerEntriesForChannel({ raw, providerId: "whatsapp", configuredChannels: ["whatsapp"] })).toEqual([
      OWNER_ID,
      OWNER_ID,
    ]);
    expect(
      ownerEntriesForChannel({ raw, providerId: "whatsapp", configuredChannels: ["whatsapp", "discord"] }),
    ).toEqual([OWNER_ID]);
    // No channel named (an internal surface): prefixed entries are kept as before, for the prompt's owner line.
    expect(ownerEntriesForChannel({ raw, providerId: undefined, configuredChannels: ["whatsapp"] })).toEqual([
      OWNER_ID,
      "9",
      OWNER_ID,
    ]);
  });
});
