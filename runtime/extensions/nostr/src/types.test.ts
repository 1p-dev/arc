import { describe, expect, it } from "vitest";
import { TEST_HEX_PRIVATE_KEY, createConfiguredNostrCfg } from "./test-fixtures.js";
import {
  describeNostrConfigRefusals,
  listNostrAccountIds,
  resolveDefaultNostrAccountId,
  resolveNostrAccount,
} from "./types.js";

describe("listNostrAccountIds", () => {
  it("returns empty array when not configured", () => {
    const cfg = { channels: {} };
    expect(listNostrAccountIds(cfg)).toEqual([]);
  });

  it("returns empty array when nostr section exists but no privateKey", () => {
    const cfg = { channels: { nostr: { enabled: true } } };
    expect(listNostrAccountIds(cfg)).toEqual([]);
  });

  it("returns default when privateKey is configured", () => {
    const cfg = createConfiguredNostrCfg();
    expect(listNostrAccountIds(cfg)).toEqual(["default"]);
  });

  it("returns configured defaultAccount when privateKey is configured", () => {
    const cfg = createConfiguredNostrCfg({ defaultAccount: "work" });
    expect(listNostrAccountIds(cfg)).toEqual(["work"]);
  });
});

describe("resolveDefaultNostrAccountId", () => {
  it("returns default when configured", () => {
    const cfg = createConfiguredNostrCfg();
    expect(resolveDefaultNostrAccountId(cfg)).toBe("default");
  });

  it("returns default when not configured", () => {
    const cfg = { channels: {} };
    expect(resolveDefaultNostrAccountId(cfg)).toBe("default");
  });

  it("prefers configured defaultAccount when present", () => {
    const cfg = createConfiguredNostrCfg({ defaultAccount: "work" });
    expect(resolveDefaultNostrAccountId(cfg)).toBe("work");
  });
});

describe("resolveNostrAccount", () => {
  it("resolves configured account", () => {
    const cfg = createConfiguredNostrCfg({
      name: "Test Bot",
      relays: ["wss://test.relay"],
      dmPolicy: "pairing" as const,
    });
    const account = resolveNostrAccount({ cfg });

    expect(account.accountId).toBe("default");
    expect(account.name).toBe("Test Bot");
    expect(account.enabled).toBe(true);
    expect(account.configured).toBe(true);
    expect(account.privateKey).toBe(TEST_HEX_PRIVATE_KEY);
    expect(account.publicKey).toMatch(/^[0-9a-f]{64}$/);
    expect(account.relays).toEqual(["wss://test.relay"]);
  });

  it("resolves unconfigured account with defaults", () => {
    const cfg = { channels: {} };
    const account = resolveNostrAccount({ cfg });

    expect(account.accountId).toBe("default");
    expect(account.enabled).toBe(true);
    expect(account.configured).toBe(false);
    expect(account.privateKey).toBe("");
    expect(account.publicKey).toBe("");
    expect(account.relays).toContain("wss://relay.damus.io");
    expect(account.relays).toContain("wss://nos.lol");
  });

  it("handles disabled channel", () => {
    const cfg = createConfiguredNostrCfg({ enabled: false });
    const account = resolveNostrAccount({ cfg });

    expect(account.enabled).toBe(false);
    expect(account.configured).toBe(true);
  });

  it("handles custom accountId parameter", () => {
    const cfg = createConfiguredNostrCfg();
    const account = resolveNostrAccount({ cfg, accountId: "custom" });

    expect(account.accountId).toBe("custom");
  });

  it("handles allowFrom config", () => {
    const cfg = createConfiguredNostrCfg({
      allowFrom: ["npub1test", "0123456789abcdef"],
    });
    const account = resolveNostrAccount({ cfg });

    expect(account.config.allowFrom).toEqual(["npub1test", "0123456789abcdef"]);
  });

  it("handles invalid private key gracefully", () => {
    const cfg = {
      channels: {
        nostr: {
          privateKey: "invalid-key",
        },
      },
    };
    const account = resolveNostrAccount({ cfg });

    expect(account.configured).toBe(true); // key is present
    expect(account.publicKey).toBe(""); // but can't derive pubkey
  });

  it("preserves all config options", () => {
    const cfg = createConfiguredNostrCfg({
      name: "Bot",
      enabled: true,
      relays: ["wss://relay1", "wss://relay2"],
      dmPolicy: "allowlist" as const,
      allowFrom: ["pubkey1", "pubkey2"],
    });
    const account = resolveNostrAccount({ cfg });

    expect(account.config).toEqual({
      privateKey: TEST_HEX_PRIVATE_KEY,
      name: "Bot",
      enabled: true,
      relays: ["wss://relay1", "wss://relay2"],
      dmPolicy: "allowlist",
      allowFrom: ["pubkey1", "pubkey2"],
    });
  });
});

/**
 * A config field of the wrong type, which is what took `channels.status` down
 * on mai (task #91: `TypeError: a.trim is not a function`, unchanged through
 * 0.3.229-candidate 348e21b86).
 *
 * The config is the operator's; the runtime's job is to cope with it and say
 * which key is wrong. Every case below would have thrown before: each of these
 * fields reaches a `.trim()` -- `privateKey` and `name` in the resolver itself,
 * `defaultAccount` inside `normalizeOptionalAccountId`, `allowFrom` entries in
 * the pairing and DM-policy normalisers.
 */
describe("a config field of the wrong type", () => {
  it("refuses a non-string privateKey by name instead of throwing", () => {
    const cfg = { channels: { nostr: { privateKey: 12345 } } } as never;

    const account = resolveNostrAccount({ cfg });

    expect(account.configured).toBe(false);
    expect(account.privateKey).toBe("");
    expect(account.configRefusals).toHaveLength(1);
    expect(account.configRefusals[0].field).toBe("channels.nostr.privateKey");
    expect(account.configRefusals[0].message).toContain("must be text");
    expect(account.configRefusals[0].message).toContain("a number");
  });

  it("refuses a non-string name and still starts the channel", () => {
    const cfg = createConfiguredNostrCfg({ name: ["Bot"] });

    const account = resolveNostrAccount({ cfg });

    // A cosmetic field being wrong must not disable a channel whose key is fine.
    expect(account.configured).toBe(true);
    expect(account.name).toBeUndefined();
    expect(account.configRefusals[0].field).toBe("channels.nostr.name");
  });

  it("refuses a non-string defaultAccount before it reaches the account-id normaliser", () => {
    const cfg = createConfiguredNostrCfg({ defaultAccount: 7 });

    expect(() => listNostrAccountIds(cfg)).not.toThrow();
    expect(listNostrAccountIds(cfg)).toEqual(["default"]);
    expect(resolveDefaultNostrAccountId(cfg)).toBe("default");
    expect(resolveNostrAccount({ cfg }).configRefusals[0].field).toBe("channels.nostr.defaultAccount");
  });

  it("refuses a relays list that is not a list of text, and falls back to the defaults", () => {
    const account = resolveNostrAccount({ cfg: createConfiguredNostrCfg({ relays: "wss://relay.example.com" }) });

    expect(account.configRefusals[0].field).toBe("channels.nostr.relays");
    expect(account.relays.length).toBeGreaterThan(0);
    expect(account.relays).not.toContain("wss://relay.example.com");

    const withBadEntry = resolveNostrAccount({ cfg: createConfiguredNostrCfg({ relays: ["wss://ok", { url: 1 }] }) });
    expect(withBadEntry.configRefusals[0].field).toBe("channels.nostr.relays");
  });

  it("refuses an allow list whose entries are neither pubkeys nor numbers", () => {
    const account = resolveNostrAccount({ cfg: createConfiguredNostrCfg({ allowFrom: [{ pubkey: "npub1..." }] }) });

    expect(account.config.allowFrom).toBeUndefined();
    expect(account.configRefusals[0].field).toBe("channels.nostr.allowFrom");
  });

  it("keeps the numbers the allow list has always been allowed to carry", () => {
    const account = resolveNostrAccount({ cfg: createConfiguredNostrCfg({ allowFrom: ["npub1abc", 42] }) });

    expect(account.configRefusals).toEqual([]);
    expect(account.config.allowFrom).toEqual(["npub1abc", 42]);
  });

  it("refuses a dmPolicy word it does not know, rather than passing it to the security resolver", () => {
    const account = resolveNostrAccount({ cfg: createConfiguredNostrCfg({ dmPolicy: "everyone" }) });

    expect(account.config.dmPolicy).toBeUndefined();
    expect(account.configRefusals[0].field).toBe("channels.nostr.dmPolicy");
  });

  it("survives a channels.nostr that is not an object at all", () => {
    expect(() => resolveNostrAccount({ cfg: { channels: { nostr: "yes please" } } as never })).not.toThrow();
    expect(resolveNostrAccount({ cfg: { channels: { nostr: [] } } as never }).configured).toBe(false);
  });

  it("names every wrong field at once, in one sentence for the operator", () => {
    const account = resolveNostrAccount({
      cfg: { channels: { nostr: { privateKey: 1, name: 2, relays: 3 } } } as never,
    });

    expect(account.configRefusals.map((refusal) => refusal.field)).toEqual([
      "channels.nostr.name",
      "channels.nostr.privateKey",
      "channels.nostr.relays",
    ]);
    const sentence = describeNostrConfigRefusals(account.configRefusals);
    expect(sentence).toContain("channels.nostr.privateKey");
    expect(sentence).toContain("channels.nostr.relays");
    expect(describeNostrConfigRefusals([])).toBeUndefined();
  });
});
