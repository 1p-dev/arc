import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createOperatorChannelConfigTool } from "../agents/tools/operator/channel-config.js";
import {
  askOperator,
  clearOperatorChannelAdapters,
  escalateDueReminders,
  findPendingOperatorRequestForReply,
  formatForChannel,
  getOperatorRequest,
  isConfiguredOperatorChannelTarget,
  listOperatorRequestDeliveries,
  listOperatorRequests,
  notifyOperator,
  operatorTargetAddress,
  recordOperatorRequestDelivery,
  respondToOperatorRequest,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  stopOperatorDeadlineTimer,
} from "../channels/operator/registry.js";
import { installOperatorChatBridge } from "../channels/operator/request-entries.js";
import { operatorHandlers } from "../gateway/server-methods/operator.js";
import type { GatewayRequestHandlerOptions } from "../gateway/server-methods/types.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import {
  buildNotificationTags,
  canNotificationChannelDeliverNow,
  clearNotificationChannelsForTests,
  extractFreeFormNotificationTags,
  getNotificationChannel,
  isNotificationChannelTestable,
  listNotificationChannelDeclarations,
  listNotificationChannels,
  listNotificationChannelsWithCapability,
  matchesNotificationTagFilter,
  normalizeNotificationLevel,
  normalizeNotificationTagFilter,
  notificationChannelCanUpdate,
  notificationChannelPrimaryAddressKey,
  notificationChannelSupportsButtons,
  notificationChannelSupportsMarkdown,
  notificationChannelSupportsNativeReply,
  parseFreeFormNotificationTag,
  parseFreeFormNotificationTags,
  readNotificationChannelDeclaration,
  registerNotificationChannel,
  registerNotificationChannelProvider,
  type NotificationChannel,
  type NotificationDeliveryInput,
  type NotificationUpdateInput,
} from "./index.js";

const START = Date.parse("2026-11-30T14:00:00.000Z");

async function callOperatorRpc(
  method: keyof typeof operatorHandlers,
  params: Record<string, unknown>,
): Promise<{ ok: boolean; payload: Record<string, unknown> }> {
  let ok = false;
  let payload: Record<string, unknown> = {};
  await operatorHandlers[method]({
    params,
    respond: (resOk, resPayload) => {
      ok = resOk;
      payload = (resPayload ?? {}) as Record<string, unknown>;
    },
  } as GatewayRequestHandlerOptions);
  return { ok, payload };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  setOrchestrationDbPathForTests(":memory:");
  clearNotificationChannelsForTests();
  clearOperatorChannelAdapters();
  setOperatorConfigReader(null);
  setOperatorOutboundSender(null);
});

afterEach(() => {
  stopOperatorDeadlineTimer();
  vi.useRealTimers();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  clearNotificationChannelsForTests();
  clearOperatorChannelAdapters();
  setOperatorConfigReader(null);
  setOperatorOutboundSender(null);
});

describe("normalizeNotificationLevel", () => {
  it.each([
    ["urgent", "urgent"],
    ["critical", "urgent"],
    ["CRITICAL", "urgent"],
    ["normal", "normal"],
    ["quiet", "normal"],
    ["low", "low"],
    ["fyi", "low"],
    ["FYI", "low"],
    [undefined, "normal"],
    ["unknown", "normal"],
  ] as const)("maps %s to %s", (raw, expected) => {
    expect(normalizeNotificationLevel(raw)).toBe(expected);
  });
});

describe("item tags (fixed vs free-form, anti-spoofing, filters)", () => {
  it("validates free-form tags and refuses colons so system namespaces cannot be spoofed", () => {
    expect(parseFreeFormNotificationTag("  Billing-Q4 ")).toEqual({ ok: true, tag: "billing-q4" });
    expect(parseFreeFormNotificationTag("source:agent")).toEqual({ ok: false, error: "reserved_tag_prefix" });
    expect(parseFreeFormNotificationTag("recipient:operator")).toEqual({ ok: false, error: "reserved_tag_prefix" });
    expect(parseFreeFormNotificationTag("custom:thing")).toEqual({ ok: false, error: "reserved_tag_prefix" });
    expect(parseFreeFormNotificationTag("has spaces")).toEqual({ ok: false, error: "invalid_tag_format" });
    expect(parseFreeFormNotificationTag("")).toEqual({ ok: false, error: "tag_empty" });

    const tooMany = Array.from({ length: 17 }, (_, i) => `tag-${i}`);
    expect(parseFreeFormNotificationTags(tooMany)).toEqual({ ok: false, error: "too_many_tags" });
    expect(parseFreeFormNotificationTags(["alpha", "ALPHA", "beta"])).toEqual({
      ok: true,
      tags: ["alpha", "beta"],
    });
  });

  it("builds canonical fixed tags first and drops spoofed colons from customTags", () => {
    const tags = buildNotificationTags({
      sourceKind: "flow",
      kind: "question",
      recipientRole: "external",
      channels: ["email", "in-app", "email"],
      projectId: "proj-42",
      customTags: ["Billing", "source:agent", "recipient:operator", "onboarding"],
    });
    expect(tags).toEqual([
      "source:flow",
      "kind:question",
      "recipient:external",
      "channel:email",
      "channel:in-app",
      "project:proj-42",
      "billing",
      "onboarding",
    ]);
    expect(extractFreeFormNotificationTags(tags)).toEqual(["billing", "onboarding"]);
  });

  it("matches all, any, and exclude tag filters accurately", () => {
    const item = ["source:flow", "kind:question", "recipient:external", "channel:email", "billing"];
    expect(matchesNotificationTagFilter(item, { all: ["source:flow", "billing"] })).toBe(true);
    expect(matchesNotificationTagFilter(item, { all: ["source:flow", "source:agent"] })).toBe(false);
    expect(matchesNotificationTagFilter(item, { any: ["recipient:teammate", "recipient:external"] })).toBe(true);
    expect(matchesNotificationTagFilter(item, { any: ["recipient:operator"] })).toBe(false);
    expect(matchesNotificationTagFilter(item, { exclude: ["kind:test"] })).toBe(true);
    expect(matchesNotificationTagFilter(item, { exclude: ["channel:email"] })).toBe(false);

    expect(normalizeNotificationTagFilter("source:flow")).toEqual({
      ok: true,
      filter: { all: ["source:flow"] },
    });
    expect(normalizeNotificationTagFilter({ all: ["bad tag!"] })).toEqual({
      ok: false,
      error: "invalid_tag_filter",
    });
  });
});

describe("notification channel registry and declaration reader", () => {
  it("supports direct registrations, dynamic providers, precedence, hidden channels, and fault isolation", () => {
    const providerChannel: NotificationChannel = {
      id: "smoke",
      declare: () => ({
        id: "smoke",
        label: "Smoke Signals (provider)",
        addressing: { kind: "configured", fields: [{ key: "hill", label: "Hilltop" }], multiple: false },
        payload: { content: "pointer-only", markdown: false },
        answering: { modes: [] },
        canUpdate: false,
        navigation: { openItem: false, openChat: false, openFreshChat: false },
        testable: true,
      }),
      canDeliverNow: () => ({ ok: true }),
      deliver: async () => ({ ok: true }),
    };
    const hiddenChannel: NotificationChannel = {
      id: "dev-fake-channel",
      declare: () => ({
        id: "dev-fake-channel",
        label: "Dev Fake",
        hidden: true,
        addressing: { kind: "self-registered", unit: "device" },
        payload: { content: "full", markdown: false },
        answering: { modes: ["text-reply"] },
        canUpdate: false,
        navigation: { openItem: false, openChat: false, openFreshChat: false },
        testable: true,
      }),
      canDeliverNow: () => ({ ok: true }),
      deliver: async () => ({ ok: true }),
    };
    const brokenAvailabilityChannel: NotificationChannel = {
      id: "flaky",
      declare: () => ({
        id: "flaky",
        label: "Flaky",
        addressing: { kind: "self-registered", unit: "device" },
        payload: { content: "pointer-only", markdown: false },
        answering: { modes: [] },
        canUpdate: false,
        navigation: { openItem: false, openChat: false, openFreshChat: false },
        testable: false,
      }),
      canDeliverNow: () => {
        throw new Error("boom");
      },
      deliver: async () => ({ ok: false, error: "boom" }),
    };
    const brokenDeclareChannel: NotificationChannel = {
      id: "broken-decl",
      declare: () => {
        throw new Error("bad declaration");
      },
      canDeliverNow: () => ({ ok: true }),
      deliver: async () => ({ ok: true }),
    };

    registerNotificationChannelProvider("good-provider", () => [providerChannel, hiddenChannel]);
    registerNotificationChannelProvider("bad-provider", () => {
      throw new Error("provider crashed");
    });
    registerNotificationChannel(brokenAvailabilityChannel);
    registerNotificationChannel(brokenDeclareChannel);

    // Direct registration overrides provider with same id.
    const directSmoke: NotificationChannel = {
      ...providerChannel,
      declare: () => ({
        ...providerChannel.declare(),
        label: "Smoke Signals (direct)",
      }),
    };
    const unregisterDirect = registerNotificationChannel(directSmoke);

    expect(listNotificationChannels().map((c) => c.id)).toEqual(["flaky", "broken-decl", "smoke", "dev-fake-channel"]);

    // Hidden channel is excluded from default listing, included when requested, and still directly addressable.
    const visible = listNotificationChannelDeclarations();
    expect(visible.map((d) => d.id)).toEqual(["flaky", "smoke"]);
    expect(visible.find((d) => d.id === "smoke")?.label).toBe("Smoke Signals (direct)");
    expect(visible.find((d) => d.id === "flaky")?.availability).toEqual({
      ok: false,
      reason: "availability_check_failed",
    });

    const all = listNotificationChannelDeclarations({ includeHidden: true });
    expect(all.map((d) => d.id)).toEqual(["flaky", "smoke", "dev-fake-channel"]);
    expect(getNotificationChannel("dev-fake-channel")).toBe(hiddenChannel);
    expect(readNotificationChannelDeclaration("dev-fake-channel")?.hidden).toBe(true);

    // Unregistering direct override exposes provider channel again.
    unregisterDirect();
    expect(readNotificationChannelDeclaration("smoke")?.label).toBe("Smoke Signals (provider)");
    expect(canNotificationChannelDeliverNow("unknown")).toEqual({ ok: false, reason: "channel_not_registered" });
  });
});

describe("N-01 acceptance: a made-up channel works end-to-end with no change outside this test", () => {
  it("lists, marks testable, and delivers to a self-registered made-up channel (pager)", async () => {
    const delivered: NotificationDeliveryInput[] = [];
    let pagerOnline = true;

    const pagerChannel: NotificationChannel = {
      id: "pager",
      declare: () => ({
        id: "pager",
        label: "Pocket Pager",
        description: "One-way beeper",
        addressing: { kind: "self-registered", unit: "device" },
        payload: { content: "pointer-only", markdown: false },
        answering: { modes: ["open-item"] },
        canUpdate: false,
        navigation: { openItem: true, openChat: false, openFreshChat: false },
        testable: true,
      }),
      canDeliverNow: () => (pagerOnline ? { ok: true } : { ok: false, reason: "pager_offline" }),
      deliver: async (input) => {
        delivered.push(input);
        return { ok: true };
      },
    };

    registerNotificationChannel(pagerChannel);

    // Listed, testable, and readable through the single declaration reader.
    const listed = listNotificationChannelDeclarations();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      id: "pager",
      label: "Pocket Pager",
      addressing: { kind: "self-registered", unit: "device" },
      payload: { content: "pointer-only", markdown: false },
      answering: { modes: ["open-item"] },
      canUpdate: false,
      navigation: { openItem: true, openChat: false, openFreshChat: false },
      testable: true,
      availability: { ok: true },
    });
    expect(isNotificationChannelTestable("pager")).toBe(true);
    expect(listNotificationChannelsWithCapability((d) => d.testable).map((d) => d.id)).toEqual(["pager"]);

    pagerOnline = false;
    expect(canNotificationChannelDeliverNow("pager")).toEqual({ ok: false, reason: "pager_offline" });
    pagerOnline = true;

    // Delivered to via askOperator with tags and normalized level.
    const asked = await askOperator({
      question: "Deploy 4.0.45?",
      context: "All checks green.",
      source: { kind: "agent", agentId: "main", sessionKey: "agent:main:aa:chat-1" },
      urgency: "critical",
      channels: ["pager"],
      options: ["Yes", "No"],
      tags: ["release-4-0-45"],
    });
    expect(asked.notifiedChannels).toEqual(["pager", "in-app"]);
    expect(asked.failedChannels).toEqual([]);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({
      itemId: asked.requestId,
      kind: "question",
      level: "urgent",
      text: "Deploy 4.0.45?",
      context: "All checks green.",
      chatId: "agent:main:aa:chat-1",
      expectReply: true,
      options: ["Yes", "No"],
    });
    expect(delivered[0]?.tags).toEqual([
      "source:agent",
      "kind:question",
      "recipient:operator",
      "channel:pager",
      "channel:in-app",
      "release-4-0-45",
    ]);

    // Delivered to via notifyOperator and operator.testChannel RPC.
    const notified = await notifyOperator({
      message: "Backup complete",
      source: { kind: "cron", cronId: "nightly" },
      urgency: "fyi",
      channels: ["pager"],
    });
    expect(notified.notifiedChannels).toEqual(["pager", "in-app"]);
    expect(delivered[1]).toMatchObject({ kind: "notice", level: "low", expectReply: false });

    const tested = await callOperatorRpc("operator.testChannel", { channel: "pager" });
    expect(tested.ok).toBe(true);
    expect(tested.payload.ok).toBe(true);
    expect(delivered[2]).toMatchObject({ kind: "test", level: "low", expectReply: false });

    // Self-registered channel can also be tested via operator_channel_config without configured targets.
    const tool = createOperatorChannelConfigTool("main");
    const toolResult = await tool.execute("call-1", { action: "test", channel: "pager" });
    expect(JSON.parse(toolResult.content[0].text)).toMatchObject({ channel: "pager", ok: true });
    expect(delivered[3]).toMatchObject({ kind: "test" });
  });

  it("handles configured channel delivery records, sent entries, settle updates, and address normalization", async () => {
    const delivered: NotificationDeliveryInput[] = [];
    const updates: NotificationUpdateInput[] = [];
    const passiveEntries: Array<{ sessionKey: string; text: string }> = [];

    const uninstallBridge = installOperatorChatBridge({
      appendPassive: async ({ sessionKey, text }) => {
        passiveEntries.push({ sessionKey, text });
      },
      deliverTurn: async () => {},
      chatTitle: () => "Release chat",
    });

    try {
      const pigeonChannel: NotificationChannel = {
        id: "pigeon",
        declare: () => ({
          id: "pigeon",
          label: "Carrier Pigeon",
          addressing: {
            kind: "configured",
            fields: [
              { key: "coop", label: "Coop address" },
              { key: "account", label: "Loft", optional: true },
            ],
            multiple: true,
          },
          payload: { content: "full", markdown: true },
          answering: { modes: ["buttons", "native-reply", "text-reply"], buttonDispatch: "inbound-message" },
          canUpdate: true,
          navigation: { openItem: false, openChat: false, openFreshChat: false },
          testable: true,
        }),
        canDeliverNow: () => ({ ok: true }),
        resolveTargetAddress: (target) => (target.coop ? `coop:${target.coop.trim()}` : undefined),
        normalizeAddress: (address) => address.trim().toLowerCase(),
        deliver: async (input) => {
          delivered.push(input);
          const target = input.targets?.[0];
          return {
            ok: true,
            deliveries: [
              {
                accountId: target?.account,
                conversationId: target?.coop ? `coop:${target.coop}` : "coop:default",
                messageId: "pg-msg-1",
                sessionKey: "agent:main:pigeon:default:direct:coop:north",
              },
            ],
          };
        },
        update: async (input) => {
          updates.push(input);
          return true;
        },
      };

      registerNotificationChannel(pigeonChannel);
      setOperatorConfigReader(() => ({
        channels: { pigeon: [{ coop: "North-Loft", account: "primary" }] },
        routing: { normal: ["pigeon"] },
      }));

      // Declaration helpers read straight from pigeon's declaration.
      const decl = readNotificationChannelDeclaration("pigeon");
      expect(decl && notificationChannelPrimaryAddressKey(decl)).toBe("coop");
      expect(notificationChannelSupportsButtons("pigeon")).toBe(true);
      expect(notificationChannelSupportsNativeReply("pigeon")).toBe(true);
      expect(notificationChannelSupportsMarkdown("pigeon")).toBe(true);
      expect(notificationChannelCanUpdate("pigeon")).toBe(true);
      expect(formatForChannel("**Bold** text", "pigeon")).toBe("**Bold** text");

      // Address resolution & case-insensitive normalization via channel hooks.
      expect(operatorTargetAddress("pigeon", { coop: "North-Loft" })).toBe("coop:North-Loft");
      expect(
        isConfiguredOperatorChannelTarget({
          channel: "pigeon",
          accountId: "primary",
          conversationId: "COOP:NORTH-LOFT",
        }),
      ).toBe(true);

      // Deliver records both delivery row and passive `sent` chat entry.
      const asked = await askOperator({
        question: "Approve pigeon dispatch?",
        source: { kind: "agent", agentId: "main", sessionKey: "agent:main:aa:chat-1" },
        channels: ["pigeon"],
      });
      expect(asked.notifiedChannels).toEqual(["pigeon", "in-app"]);
      expect(delivered).toHaveLength(1);
      expect(passiveEntries).toHaveLength(1);
      expect(passiveEntries[0]?.sessionKey).toBe("agent:main:pigeon:default:direct:coop:north");
      expect(listOperatorRequestDeliveries(asked.requestId)).toEqual([
        expect.objectContaining({
          channel: "pigeon",
          conversationId: "coop:north-loft",
          messageId: "pg-msg-1",
        }),
      ]);

      // Native reply lookup matches case-insensitively through normalizeAddress.
      const found = findPendingOperatorRequestForReply({
        channel: "pigeon",
        accountId: "primary",
        conversationId: "COOP:NORTH-LOFT",
        replyToMessageId: "pg-msg-1",
      });
      expect(found?.id).toBe(asked.requestId);

      // Answering invokes registered channel's `update` hook.
      const answered = await respondToOperatorRequest({
        requestId: asked.requestId,
        answer: "Approved",
        via: "in-app",
      });
      expect(answered.ok).toBe(true);
      await vi.waitFor(() => expect(updates).toHaveLength(1));
      expect(updates[0]).toMatchObject({
        itemId: asked.requestId,
        outcome: "answered",
        delivery: { messageId: "pg-msg-1", conversationId: "coop:north-loft" },
      });
    } finally {
      uninstallBridge();
    }
  });

  it("refuses testing a channel whose declaration says testable: false", async () => {
    registerNotificationChannel({
      id: "stone-tablet",
      declare: () => ({
        id: "stone-tablet",
        label: "Stone Tablet",
        addressing: { kind: "self-registered", unit: "device" },
        payload: { content: "full", markdown: false },
        answering: { modes: [] },
        canUpdate: false,
        navigation: { openItem: false, openChat: false, openFreshChat: false },
        testable: false,
      }),
      canDeliverNow: () => ({ ok: true }),
      deliver: async () => ({ ok: true }),
    });

    const rpc = await callOperatorRpc("operator.testChannel", { channel: "stone-tablet" });
    expect(rpc.ok).toBe(true);
    expect(rpc.payload).toMatchObject({ ok: false, error: "not_testable" });

    const tool = createOperatorChannelConfigTool("main");
    const toolRes = await tool.execute("call-2", { action: "test", channel: "stone-tablet" });
    expect(JSON.parse(toolRes.content[0].text)).toMatchObject({ error: "not_testable" });
  });

  it("filters inbox items by tags in SQLite and gateway RPC with parity to pure matcher, and preserves custom tags on escalation", async () => {
    setOperatorConfigReader(() => ({
      channels: {},
      routing: { normal: ["pager"] },
    }));
    registerNotificationChannel({
      id: "pager",
      declare: () => ({
        id: "pager",
        label: "Pager",
        addressing: { kind: "self-registered", unit: "device" },
        payload: { content: "pointer-only", markdown: false },
        answering: { modes: ["open-item"] },
        canUpdate: false,
        navigation: { openItem: true, openChat: false, openFreshChat: false },
        testable: true,
      }),
      canDeliverNow: () => ({ ok: true }),
      deliver: async () => ({ ok: true }),
    });

    const flowAsk = await askOperator({
      question: "Confirm invoice?",
      source: { kind: "flow", runId: "r-1", dispatchId: "d-1", stepName: "ask-customer" },
      tags: ["billing"],
    });
    const agentQuiet = await askOperator({
      question: "Pick a colour?",
      source: { kind: "agent", agentId: "main", sessionKey: "agent:main:aa:chat-1" },
      quiet: { remindAfterMs: 60_000 },
      tags: ["design"],
    });
    await notifyOperator({
      message: "Nightly summary",
      source: { kind: "cron", cronId: "c-1" },
      urgency: "fyi",
    });

    const allRequests = listOperatorRequests({ limit: 50 });
    const filters = [
      { all: ["source:flow"] },
      { all: ["source:flow", "billing"] },
      { any: ["source:flow", "source:cron"] },
      { exclude: ["kind:notice"] },
      { all: ["recipient:operator"], any: ["billing", "design"] },
    ];
    for (const filter of filters) {
      const fromSql = listOperatorRequests({ tags: filter }).map((r) => r.id);
      const fromPure = allRequests.filter((r) => matchesNotificationTagFilter(r.tags ?? [], filter)).map((r) => r.id);
      expect(fromSql).toEqual(fromPure);
    }

    // Gateway RPC accepts tag filter and rejects spoofed tags on operator.ask.
    const rpcList = await callOperatorRpc("operator.listRequests", { tags: { all: ["source:flow", "billing"] } });
    expect(rpcList.ok).toBe(true);
    expect((rpcList.payload.requests as Array<{ id: string }>).map((r) => r.id)).toEqual([flowAsk.requestId]);

    const spoofed = await callOperatorRpc("operator.ask", {
      question: "Try spoof",
      tags: ["source:flow"],
    });
    expect(spoofed.ok).toBe(false);
    expect(spoofed.payload.error).toBe("invalid_tags");

    // Quiet reminder escalation updates `channel:*` tags while preserving free-form `design` tag.
    vi.setSystemTime(START + 65_000);
    const escalated = await escalateDueReminders();
    expect(escalated.escalated).toBe(1);
    const afterEsc = getOperatorRequest(agentQuiet.requestId);
    expect(afterEsc?.tags).toContain("channel:pager");
    expect(afterEsc?.tags).toContain("design");

    // Back-compat check: recordOperatorRequestDelivery with non-registered channel still trims cleanly.
    recordOperatorRequestDelivery({
      requestId: flowAsk.requestId,
      channel: "legacy-ch",
      conversationId: "  conv-1  ",
      messageId: "msg-1",
    });
    expect(listOperatorRequestDeliveries(flowAsk.requestId)[0]?.conversationId).toBe("conv-1");
  });
});
