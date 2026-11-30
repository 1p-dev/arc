import { afterEach, describe, expect, it } from "vitest";
import {
  buildContactCardChannelRows,
  clearNotificationChannelsForTests,
  contactRowToNotificationTarget,
  extractNotificationTargetFields,
  isAvailableNotificationChannel,
  isSelfRegisteredCardRowId,
  listAvailableNotificationChannelDeclarations,
  parseSelfRegisteredCardRowId,
  registerNotificationChannel,
  SELF_REGISTERED_CHANNEL_ADDRESS,
  selfRegisteredRowId,
  type NotificationChannel,
  type NotificationChannelDeclaration,
} from "./index.js";

afterEach(() => {
  clearNotificationChannelsForTests();
});

function makeConfiguredDecl(
  id: string,
  fields: Array<{ key: string; label: string; optional?: boolean }>,
): NotificationChannelDeclaration {
  return {
    id,
    label: id,
    addressing: { kind: "configured", fields, multiple: true },
    payload: { content: "full", markdown: true },
    answering: { modes: ["text-reply"] },
    canUpdate: false,
    navigation: { openItem: false, openChat: false, openFreshChat: false },
    testable: true,
    availability: { ok: true },
  };
}

function makeSelfRegisteredDecl(
  id: string,
  unit: "browser" | "device",
  ok: boolean,
  hidden = false,
): NotificationChannelDeclaration {
  return {
    id,
    label: id,
    ...(hidden ? { hidden: true } : {}),
    addressing: { kind: "self-registered", unit },
    payload: { content: "pointer-only", markdown: false },
    answering: { modes: ["open-item"] },
    canUpdate: false,
    navigation: { openItem: true, openChat: true, openFreshChat: unit === "browser" },
    testable: true,
    availability: ok ? { ok: true } : { ok: false, reason: "offline" },
  };
}

describe("contact card channel rows (N-05)", () => {
  it("builds and parses deterministic self:<channelId> row ids", () => {
    expect(selfRegisteredRowId("In-App")).toBe("self:in-app");
    expect(isSelfRegisteredCardRowId("self:push")).toBe(true);
    expect(isSelfRegisteredCardRowId("self:")).toBe(false);
    expect(isSelfRegisteredCardRowId("cch_123")).toBe(false);
    expect(parseSelfRegisteredCardRowId("self:PUSH")).toBe("push");
    expect(parseSelfRegisteredCardRowId("cch_123")).toBeNull();
  });

  it("reconstructs NotificationTarget from a row using declaration primary key and targetMetadata", () => {
    const discordDecl = makeConfiguredDecl("discord", [
      { key: "user_id", label: "User ID" },
      { key: "guild_id", label: "Server ID", optional: true },
    ]);

    expect(
      contactRowToNotificationTarget(
        {
          address: "user:42",
          account: "main",
          label: "personal",
          targetMetadata: { guild_id: "g99" },
        },
        discordDecl,
      ),
    ).toEqual({
      guild_id: "g99",
      user_id: "user:42",
      account: "main",
      label: "personal",
    });

    // Falls back to "address" when no declaration is loaded.
    expect(
      contactRowToNotificationTarget({
        address: "100000001",
        account: null,
        label: null,
      }),
    ).toEqual({
      address: "100000001",
    });
  });

  it("extracts canonical address, account, label, and extra targetMetadata via channel hooks", () => {
    const customChannel: NotificationChannel = {
      id: "acme-chat",
      declare: () => ({
        id: "acme-chat",
        label: "Acme Chat",
        addressing: {
          kind: "configured",
          fields: [
            { key: "handle", label: "Handle" },
            { key: "room", label: "Room", optional: true },
          ],
          multiple: true,
        },
        payload: { content: "full", markdown: false },
        answering: { modes: ["text-reply"] },
        canUpdate: false,
        navigation: { openItem: false, openChat: false, openFreshChat: false },
        testable: true,
      }),
      canDeliverNow: () => ({ ok: true }),
      deliver: async () => ({ ok: true }),
      resolveTargetAddress: (target) => (target.handle ? `acme:${target.handle.trim()}` : undefined),
      normalizeAddress: (address) => address.trim().toLowerCase(),
    };
    registerNotificationChannel(customChannel);

    const extracted = extractNotificationTargetFields(
      "acme-chat",
      { handle: "Alice", room: "ops", account: "bot-a", label: "work" },
      customChannel.declare(),
    );
    expect(extracted).toEqual({
      address: "acme:alice",
      account: "bot-a",
      label: "work",
      targetMetadata: { room: "ops" },
    });
  });

  it("synthesises self-registered rows on the operator card only, respecting browser/device availability and hidden flag", () => {
    const declarations = [
      makeConfiguredDecl("telegram", [{ key: "chat_id", label: "Chat ID" }]),
      makeSelfRegisteredDecl("in-app", "browser", false),
      makeSelfRegisteredDecl("push", "device", false),
      makeSelfRegisteredDecl("watch", "device", true),
      makeSelfRegisteredDecl("secret-self", "browser", true, true),
    ];

    const persisted = [
      {
        id: "cch_tg",
        contactId: "frank",
        channel: "telegram",
        account: "main",
        address: "100000001",
        label: null,
        targetMetadata: null,
        position: 0,
        verified: true,
        verifiedBy: "operator",
      },
    ];

    const operatorRows = buildContactCardChannelRows({
      contactId: "frank",
      isOperatorCard: true,
      persistedRows: persisted,
      declarations,
    });
    // in-app always appears (even offline); watch appears (available); push omitted (offline, no marker); hidden omitted.
    expect(
      operatorRows.map((r) => ({ id: r.id, channel: r.channel, self: r.selfRegistered, pos: r.position })),
    ).toEqual([
      { id: "cch_tg", channel: "telegram", self: false, pos: 0 },
      { id: "self:in-app", channel: "in-app", self: true, pos: 1 },
      { id: "self:watch", channel: "watch", self: true, pos: 2 },
    ]);
    expect(operatorRows[0]?.verifiedBy).toBe("operator");
    expect(operatorRows[1]?.capabilities?.availability).toEqual({ ok: false, reason: "offline" });

    // Non-operator contacts never receive virtual self-registered rows.
    const customerRows = buildContactCardChannelRows({
      contactId: "alice",
      isOperatorCard: false,
      persistedRows: [{ ...persisted[0], contactId: "alice" }],
      declarations,
    });
    expect(customerRows.map((r) => r.id)).toEqual(["cch_tg"]);
  });

  it("merges a persisted self-registered order marker row without duplicating it, even when offline", () => {
    const declarations = [
      makeSelfRegisteredDecl("in-app", "browser", true),
      makeSelfRegisteredDecl("push", "device", false),
    ];
    const rows = buildContactCardChannelRows({
      contactId: "frank",
      isOperatorCard: true,
      persistedRows: [
        {
          id: "cch_push_marker",
          contactId: "frank",
          channel: "push",
          account: null,
          address: SELF_REGISTERED_CHANNEL_ADDRESS,
          label: null,
          targetMetadata: null,
          position: 0,
          verified: true,
        },
      ],
      declarations,
    });

    expect(rows.map((r) => ({ id: r.id, channel: r.channel, pos: r.position, self: r.selfRegistered }))).toEqual([
      { id: "cch_push_marker", channel: "push", pos: 0, self: true },
      { id: "self:in-app", channel: "in-app", pos: 1, self: true },
    ]);
  });

  it("preserves stored/collected field keys (email `to`, WhatsApp `jid`) alongside declared keys in targetMetadata (P3-3)", () => {
    const emailDecl = makeConfiguredDecl("email", [{ key: "address", label: "Email" }]);
    const extractedEmail = extractNotificationTargetFields(
      "email",
      { to: "operator@example.com", label: "primary", account: "acct_mail" },
      emailDecl,
    );
    expect(extractedEmail).toEqual({
      address: "operator@example.com",
      account: "acct_mail",
      label: "primary",
      targetMetadata: { to: "operator@example.com" },
    });
    expect(contactRowToNotificationTarget(extractedEmail!, emailDecl)).toEqual({
      to: "operator@example.com",
      address: "operator@example.com",
      account: "acct_mail",
      label: "primary",
    });

    const whatsappDecl = makeConfiguredDecl("whatsapp", [{ key: "phone", label: "Phone" }]);
    const extractedWa = extractNotificationTargetFields(
      "whatsapp",
      { jid: "15550100001@s.whatsapp.net" },
      whatsappDecl,
    );
    expect(extractedWa).toEqual({
      address: "15550100001@s.whatsapp.net",
      account: null,
      label: null,
      targetMetadata: { jid: "15550100001@s.whatsapp.net" },
    });
    expect(contactRowToNotificationTarget(extractedWa!, whatsappDecl)).toEqual({
      jid: "15550100001@s.whatsapp.net",
      phone: "15550100001@s.whatsapp.net",
    });

    // When stored key matches declared primary key (e.g. Telegram chat_id), no duplicate metadata key is stored.
    const tgDecl = makeConfiguredDecl("telegram", [{ key: "chat_id", label: "Chat ID" }]);
    expect(extractNotificationTargetFields("telegram", { chat_id: "100000001" }, tgDecl)).toEqual({
      address: "100000001",
      account: null,
      label: null,
      targetMetadata: null,
    });
  });

  it("filters unconfigured/disabled messaging plugins from available card channel declarations while keeping browser and configured rows (P3-6)", () => {
    const enabledMessaging: NotificationChannel = {
      id: "telegram",
      declare: () => makeConfiguredDecl("telegram", [{ key: "chat_id", label: "Chat ID" }]),
      canDeliverNow: () => ({ ok: true }),
      deliver: async () => ({ ok: true }),
    };
    const disabledMessaging: NotificationChannel = {
      id: "slack",
      declare: () => makeConfiguredDecl("slack", [{ key: "user_id", label: "User ID" }]),
      canDeliverNow: () => ({ ok: false, reason: "account_disabled" }),
      deliver: async () => ({ ok: false, error: "account_disabled" }),
    };
    const offlineBrowser: NotificationChannel = {
      id: "in-app",
      declare: () => makeSelfRegisteredDecl("in-app", "browser", false),
      canDeliverNow: () => ({ ok: false, reason: "no_browser_connected" }),
      deliver: async () => ({ ok: true }),
    };
    const offlinePhone: NotificationChannel = {
      id: "push",
      declare: () => makeSelfRegisteredDecl("push", "device", false),
      canDeliverNow: () => ({ ok: false, reason: "no_phone_registered" }),
      deliver: async () => ({ ok: false, error: "no_phone_registered" }),
    };

    registerNotificationChannel(enabledMessaging);
    registerNotificationChannel(disabledMessaging);
    registerNotificationChannel(offlineBrowser);
    registerNotificationChannel(offlinePhone);

    const available = listAvailableNotificationChannelDeclarations();
    expect(available.map((d) => d.id)).toEqual(["telegram", "in-app"]);
    expect(isAvailableNotificationChannel(makeSelfRegisteredDecl("push", "device", false))).toBe(false);
    expect(isAvailableNotificationChannel(makeSelfRegisteredDecl("push", "device", true))).toBe(true);
  });
});
