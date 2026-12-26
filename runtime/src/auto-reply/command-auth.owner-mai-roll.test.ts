/**
 * mai's roll entry end to end, through the real `resolveCommandAuthorization` and the default test channel registry:
 * `commands.ownerAllowFrom: ["telegram:555000123"]` with mai's channels makes Frank's Telegram direct message the
 * owner's, and so an operator turn, and nobody else's. The channel count behind an unprefixed entry is read from this
 * process's env, as the channel plugins that load are (`owner-allow-from.ts`; Bram's ruling on PR #208), so an env
 * variable that sets up one more channel narrows an unprefixed entry here too.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveEntryOrigin, turnIsInside } from "../sessions/message-origin.js";
import { resolveCommandAuthorization } from "./command-auth.js";
import type { MsgContext } from "./templating.js";

const FRANK = "555000123";

const MAI = {
  channels: {
    telegram: { enabled: true, dmPolicy: "allowlist", allowFrom: [FRANK, "111"] },
    whatsapp: { enabled: true, dmPolicy: "allowlist", allowFrom: ["+356000000"] },
    email: { enabled: true },
  },
  commands: { ownerAllowFrom: [`telegram:${FRANK}`] },
} as unknown as PlayerOneConfig;

function directMessage(channel: "telegram" | "whatsapp", senderId: string): MsgContext {
  return {
    Provider: channel,
    Surface: channel,
    From: `${channel}:${senderId}`,
    SenderId: senderId,
    ChatType: "direct",
  } as MsgContext;
}

function auth(cfg: PlayerOneConfig, ctx: MsgContext) {
  return resolveCommandAuthorization({ ctx, cfg, commandAuthorized: true });
}

function origin(result: ReturnType<typeof auth>) {
  return resolveEntryOrigin({
    senderIsOwner: result.senderIsOwner,
    ownerAuthoritySource: result.ownerAuthoritySource,
    externalChannel: true,
  });
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("mai's roll entry telegram:555000123, end to end", () => {
  it("Frank's Telegram direct message is the owner's, and an operator turn, inside", () => {
    const result = auth(MAI, directMessage("telegram", FRANK));
    expect(result.providerId).toBe("telegram");
    expect(result.senderIsOwner).toBe(true);
    expect(result.ownerAuthoritySource).not.toBe("none");
    expect(origin(result)).toBe("operator");
    expect(turnIsInside({ origin: origin(result), passedOn: false })).toBe(true);
  });

  it("another Telegram sender on the channel's allowFrom is not the owner: a contact, outside", () => {
    const result = auth(MAI, directMessage("telegram", "111"));
    expect(result.senderIsOwner).toBe(false);
    expect(origin(result)).toBe("contact");
    expect(turnIsInside({ origin: origin(result), passedOn: false })).toBe(false);
  });

  it("Frank's Telegram id arriving on WhatsApp is not the owner", () => {
    const result = auth(MAI, directMessage("whatsapp", FRANK));
    expect(result.senderIsOwner).toBe(false);
    expect(origin(result)).toBe("contact");
  });

  it("stays Frank's on Telegram when env sets up more channels", () => {
    vi.stubEnv("DISCORD_BOT_TOKEN", "d");
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "x");
    expect(auth(MAI, directMessage("telegram", FRANK)).senderIsOwner).toBe(true);
    expect(auth(MAI, directMessage("telegram", "111")).senderIsOwner).toBe(false);
  });
});

describe("an unprefixed entry, end to end, counts env-configured channels", () => {
  const telegramOnly = {
    channels: { telegram: { dmPolicy: "allowlist", allowFrom: [FRANK] } },
    commands: { ownerAllowFrom: [FRANK] },
  } as unknown as PlayerOneConfig;

  it("names the operator when the config's one channel is the only one configured", () => {
    expect(auth(telegramOnly, directMessage("telegram", FRANK)).senderIsOwner).toBe(true);
  });

  it("names nobody once env sets up a second channel (DISCORD_BOT_TOKEN), as the plugin loader counts it", () => {
    vi.stubEnv("DISCORD_BOT_TOKEN", "d");
    expect(auth(telegramOnly, directMessage("telegram", FRANK)).senderIsOwner).toBe(false);
  });
});

// The #208 second look, item 14: who is the owner is per channel, but any owner list gates owner-only commands on
// every channel. On a channel the list has no entry for, its open senders never fall back to running them.
describe("the owner list gates commands on every channel, one it names nobody on too", () => {
  const OPEN = (allowFrom: string[] | undefined) =>
    ({
      channels: {
        telegram: { enabled: true, ...(allowFrom ? { allowFrom } : {}) },
        whatsapp: { enabled: true, ...(allowFrom ? { allowFrom } : {}) },
      },
      commands: { ownerAllowFrom: [`telegram:${FRANK}`] },
    }) as unknown as PlayerOneConfig;

  for (const [label, allowFrom] of [
    ['allowFrom ["*"]', ["*"]],
    ["no allowFrom", undefined],
  ] as const) {
    it(`${label}: a WhatsApp sender is not the owner (owner-only commands refuse them; chat-local commands stay open)`, () => {
      const result = auth(OPEN(allowFrom ? [...allowFrom] : undefined), directMessage("whatsapp", "+356111111"));
      expect(result.providerId).toBe("whatsapp");
      expect(result.senderIsOwner).toBe(false);
      expect(result.isAuthorizedSender).toBe(true);
    });

    it(`${label}: Frank on Telegram is still the owner and may run them`, () => {
      const result = auth(OPEN(allowFrom ? [...allowFrom] : undefined), directMessage("telegram", FRANK));
      expect(result.senderIsOwner).toBe(true);
      expect(result.isAuthorizedSender).toBe(true);
    });
  }

  it("mai's own config: an allowed WhatsApp sender is not the owner while staying authorized for chat-local commands", () => {
    const result = auth(MAI, directMessage("whatsapp", "+356000000"));
    expect(result.senderIsOwner).toBe(false);
    expect(result.isAuthorizedSender).toBe(true);
  });

  it("control: with no owner list at all, an open channel's sender still runs them, as before", () => {
    const none = { channels: { whatsapp: { enabled: true, allowFrom: ["*"] } } } as unknown as PlayerOneConfig;
    expect(auth(none, directMessage("whatsapp", "+356111111")).isAuthorizedSender).toBe(true);
  });
});
