import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveCommandAuthorization } from "./command-auth.js";
import type { MsgContext } from "./templating.js";
import { installDiscordRegistryHooks } from "./test-helpers/command-auth-registry-fixture.js";

installDiscordRegistryHooks();

// Each config sets Discord up with a key besides `enabled`: the channel count an unprefixed owner entry reads is the
// channel resolver's, which does not count a stub block (`owner-allow-from.ts`).

describe("senderIsOwner only reflects explicit owner authorization", () => {
  it("does not treat direct-message senders as owners when no ownerAllowFrom is configured", () => {
    const cfg = {
      channels: { discord: { name: "Discord" } },
    } as PlayerOneConfig;

    const ctx = {
      Provider: "discord",
      Surface: "discord",
      ChatType: "direct",
      From: "discord:123",
      SenderId: "123",
    } as MsgContext;

    const auth = resolveCommandAuthorization({
      ctx,
      cfg,
      commandAuthorized: true,
    });

    expect(auth.senderIsOwner).toBe(false);
    expect(auth.isAuthorizedSender).toBe(true);
  });

  it("does not treat group-chat senders as owners when no ownerAllowFrom is configured", () => {
    const cfg = {
      channels: { discord: { name: "Discord" } },
    } as PlayerOneConfig;

    const ctx = {
      Provider: "discord",
      Surface: "discord",
      ChatType: "group",
      From: "discord:123",
      SenderId: "123",
    } as MsgContext;

    const auth = resolveCommandAuthorization({
      ctx,
      cfg,
      commandAuthorized: true,
    });

    expect(auth.senderIsOwner).toBe(false);
    expect(auth.isAuthorizedSender).toBe(true);
  });

  it("senderIsOwner is false when ownerAllowFrom is configured and sender does not match", () => {
    const cfg = {
      channels: { discord: { name: "Discord" } },
      commands: { ownerAllowFrom: ["456"] },
    } as PlayerOneConfig;

    const ctx = {
      Provider: "discord",
      Surface: "discord",
      From: "discord:789",
      SenderId: "789",
    } as MsgContext;

    const auth = resolveCommandAuthorization({
      ctx,
      cfg,
      commandAuthorized: true,
    });

    expect(auth.senderIsOwner).toBe(false);
  });

  it("senderIsOwner is true when ownerAllowFrom matches sender", () => {
    const cfg = {
      channels: { discord: { name: "Discord" } },
      commands: { ownerAllowFrom: ["456"] },
    } as PlayerOneConfig;

    const ctx = {
      Provider: "discord",
      Surface: "discord",
      From: "discord:456",
      SenderId: "456",
    } as MsgContext;

    const auth = resolveCommandAuthorization({
      ctx,
      cfg,
      commandAuthorized: true,
    });

    expect(auth.senderIsOwner).toBe(true);
  });

  // T-inside-rule, item 21: "*" names nobody (the setting's help has always said it is ignored).
  it("senderIsOwner is false when ownerAllowFrom is wildcard (*)", () => {
    const cfg = {
      channels: { discord: { name: "Discord" } },
      commands: { ownerAllowFrom: ["*"] },
    } as PlayerOneConfig;

    const ctx = {
      Provider: "discord",
      Surface: "discord",
      From: "discord:anyone",
      SenderId: "anyone",
    } as MsgContext;

    const auth = resolveCommandAuthorization({
      ctx,
      cfg,
      commandAuthorized: true,
    });

    expect(auth.senderIsOwner).toBe(false);
  });

  it("senderIsOwner is true for internal operator.admin sessions", () => {
    const cfg = {} as PlayerOneConfig;

    const ctx = {
      Provider: "webchat",
      Surface: "webchat",
      GatewayClientScopes: ["operator.admin"],
    } as MsgContext;

    const auth = resolveCommandAuthorization({
      ctx,
      cfg,
      commandAuthorized: true,
    });

    expect(auth.senderIsOwner).toBe(true);
  });

  it("senderIsOwner is true for a trusted owner cron run", () => {
    const cfg = {} as PlayerOneConfig;
    const ctx = {
      Provider: "cron-event",
      TrustedRunAuthority: "owner",
    } as MsgContext;

    const auth = resolveCommandAuthorization({
      ctx,
      cfg,
      commandAuthorized: true,
    });

    expect(auth.senderIsOwner).toBe(true);
  });

  it("does not apply trusted cron authority to another run class", () => {
    const cfg = {} as PlayerOneConfig;
    const ctx = {
      Provider: "heartbeat",
      TrustedRunAuthority: "owner",
    } as MsgContext;

    const auth = resolveCommandAuthorization({
      ctx,
      cfg,
      commandAuthorized: true,
    });

    expect(auth.senderIsOwner).toBe(false);
  });
});

/**
 * The chat.send half of the 0.3.208 flip (planning/oc-cron-owner-only-flip.md,
 * mechanism B): chat.send never read the session's owner-authority stamp, so an
 * owner's own dashboard chat lost `oc_cron` the moment a turn arrived on a
 * connection without the admin scope. It now supplies the stamp and the
 * external-sender declaration, and the one resolver decides.
 */
describe("owner authority is a property of the session", () => {
  const internalCtx = (extra: Partial<MsgContext>): MsgContext =>
    ({
      Provider: "webchat",
      Surface: "webchat",
      ...extra,
    }) as MsgContext;

  it("keeps a stamped session an owner session on a write-scoped connection", () => {
    const auth = resolveCommandAuthorization({
      ctx: internalCtx({ GatewayClientScopes: ["operator.write"], SessionOwnerAuthority: true }),
      cfg: {} as PlayerOneConfig,
      commandAuthorized: true,
    });

    expect(auth.senderIsOwner).toBe(true);
    expect(auth.ownerAuthoritySource).toBe("session-stamp");
  });

  it("refuses a session that never ran as owner on the same connection", () => {
    const auth = resolveCommandAuthorization({
      ctx: internalCtx({ GatewayClientScopes: ["operator.write"] }),
      cfg: {} as PlayerOneConfig,
      commandAuthorized: true,
    });

    expect(auth.senderIsOwner).toBe(false);
    expect(auth.ownerAuthoritySource).toBe("none");
  });

  it("names the connection as the source when the caller carries the admin scope", () => {
    const auth = resolveCommandAuthorization({
      ctx: internalCtx({ GatewayClientScopes: ["operator.admin"], SessionOwnerAuthority: true }),
      cfg: {} as PlayerOneConfig,
      commandAuthorized: true,
    });

    expect(auth.ownerAuthoritySource).toBe("connection");
  });

  it("does not read the stamp for a turn the ingress declares external", () => {
    const auth = resolveCommandAuthorization({
      ctx: internalCtx({
        GatewayClientScopes: ["operator.write"],
        SessionOwnerAuthority: true,
        SenderIsExternalUser: true,
      }),
      cfg: {} as PlayerOneConfig,
      commandAuthorized: true,
    });

    expect(auth.senderIsOwner).toBe(false);
    expect(auth.ownerAuthoritySource).toBe("none");
  });

  it("never reads a stamp on a channel turn: scopes are the internal channel's alone", () => {
    // A Telegram message is not the owner's because the gateway connection
    // relaying it happens to be admin-scoped, and a shared room's session has
    // no single owner to inherit from.
    const auth = resolveCommandAuthorization({
      ctx: {
        Provider: "telegram",
        Surface: "telegram",
        ChatType: "group",
        From: "telegram:789",
        SenderId: "789",
        GatewayClientScopes: ["operator.admin"],
      } as MsgContext,
      cfg: { channels: { telegram: {} }, commands: { ownerAllowFrom: ["456"] } } as PlayerOneConfig,
      commandAuthorized: true,
    });

    expect(auth.senderIsOwner).toBe(false);
    expect(auth.ownerAuthoritySource).toBe("none");
  });
});

describe("a sender the ingress could not verify", () => {
  const cfg = {
    channels: { discord: { name: "Discord" } },
    commands: { ownerAllowFrom: ["456"] },
  } as PlayerOneConfig;
  const ownerCtx = (extra: Partial<MsgContext> = {}) =>
    ({
      Provider: "discord",
      Surface: "discord",
      ChatType: "direct",
      From: "discord:456",
      SenderId: "456",
      ...extra,
    }) as MsgContext;

  it("does not borrow the owner's identity", () => {
    expect(resolveCommandAuthorization({ ctx: ownerCtx(), cfg, commandAuthorized: true }).senderIsOwner).toBe(true);
    const unverified = resolveCommandAuthorization({
      ctx: ownerCtx({ SenderIdentityUnverified: true }),
      cfg,
      commandAuthorized: true,
    });
    expect(unverified.senderIsOwner).toBe(false);
  });

  it("does not inherit the session's owner stamp", () => {
    const stranger = { From: "discord:789", SenderId: "789", SessionOwnerAuthority: true };
    expect(resolveCommandAuthorization({ ctx: ownerCtx(stranger), cfg, commandAuthorized: true }).senderIsOwner).toBe(
      true,
    );
    const unverified = resolveCommandAuthorization({
      ctx: ownerCtx({ ...stranger, SenderIdentityUnverified: true }),
      cfg,
      commandAuthorized: true,
    });
    expect(unverified.senderIsOwner).toBe(false);
  });
});

describe("commands.allowFrom and a sender the ingress could not verify", () => {
  it("does not authorise commands by a matching identity it could not verify", () => {
    const cfg = {
      channels: { discord: { name: "Discord" } },
      commands: { allowFrom: { discord: ["456"] } },
    } as unknown as PlayerOneConfig;
    const ctx = (extra: Partial<MsgContext> = {}) =>
      ({ Provider: "discord", Surface: "discord", From: "discord:456", SenderId: "456", ...extra }) as MsgContext;
    expect(resolveCommandAuthorization({ ctx: ctx(), cfg, commandAuthorized: true }).isAuthorizedSender).toBe(true);
    expect(
      resolveCommandAuthorization({ ctx: ctx({ SenderIdentityUnverified: true }), cfg, commandAuthorized: true })
        .isAuthorizedSender,
    ).toBe(false);
  });
});

describe("commands.allowFrom and card presses", () => {
  it("honours a card press not-authorised flag even when commands.allowFrom is set", () => {
    const cfg = {
      commands: { allowFrom: { "*": ["*"] } },
    } as unknown as PlayerOneConfig;
    const baseCtx: MsgContext = {
      Provider: "webchat",
      Surface: "webchat",
      ChatType: "direct",
      SenderId: "operator-1",
    };
    expect(resolveCommandAuthorization({ ctx: baseCtx, cfg, commandAuthorized: true }).isAuthorizedSender).toBe(true);
    expect(
      resolveCommandAuthorization({
        ctx: {
          ...baseCtx,
          UiResponse: { uiId: "ui-1", round: 1, revision: 1, action: "submit" },
        },
        cfg,
        commandAuthorized: false,
      }).isAuthorizedSender,
    ).toBe(false);
    // Even if a caller omits `commandAuthorized: false`, a card press never authorises commands.
    expect(
      resolveCommandAuthorization({
        ctx: {
          ...baseCtx,
          UiResponse: { uiId: "ui-1", round: 1, revision: 1, action: "submit" },
        },
        cfg,
        commandAuthorized: true,
      }).isAuthorizedSender,
    ).toBe(false);
    // On internal webchat, an explicit commandAuthorized: false from ingress stays binding.
    expect(resolveCommandAuthorization({ ctx: baseCtx, cfg, commandAuthorized: false }).isAuthorizedSender).toBe(false);
  });
});
