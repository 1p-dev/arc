import { afterEach, describe, expect, it } from "vitest";
import {
  buildContactCardChannelRows,
  clearNotificationChannelsForTests,
  contactRowToNotificationTarget,
  extractNotificationTargetFields,
  isSelfRegisteredCardRowId,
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
});
