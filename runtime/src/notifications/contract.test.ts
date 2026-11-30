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
import { addChannel } from "../flowdown/runtime/contacts.js";
import { ensureOperatorCard } from "../flowdown/runtime/operator-card.js";
import { operatorHandlers } from "../gateway/server-methods/operator.js";
import type { GatewayRequestHandlerOptions } from "../gateway/server-methods/types.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { createProject, DEFAULT_PROJECT_ID, setSessionProjectId } from "../projects/store.js";
import {
  buildNotificationTags,
  canonicalizeOperatorRouting,
  canNotificationChannelDeliverNow,
  clearNotificationChannelsForTests,
  createContactMode,
  createWebUiNotificationChannel,
  extractFreeFormNotificationTags,
  extractNotificationKindFromTags,
  formatTextWithUrgentReason,
  getNotificationChannel,
  isAcceptedNotificationLevel,
  isNotificationChannelTestable,
  listNotificationChannelDeclarations,
  listNotificationChannels,
  listNotificationChannelsWithCapability,
  matchesNotificationTagFilter,
  MAX_NOTIFICATION_TAG_FILTER_TERMS,
  mergeOperatorRouting,
  MAX_URGENT_REASON_LENGTH,
  normalizeNotificationLevel,
  normalizeNotificationTagFilter,
  normalizeUrgentReason,
  notificationChannelCanUpdate,
  notificationChannelPrimaryAddressKey,
  notificationChannelSupportsButtons,
  notificationChannelSupportsMarkdown,
  notificationChannelSupportsNativeReply,
  parseFreeFormNotificationTag,
  parseFreeFormNotificationTags,
  readNotificationChannelDeclaration,
  readOperatorRoutingForLevel,
  registerNotificationChannel,
  registerNotificationChannelProvider,
  switchContactMode,
  validateUrgentReason,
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
  setPlayerOneDbPathForTests(":memory:");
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
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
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

    // Delivered to via askOperator with tags, normalized level, and Urgent reason.
    const asked = await askOperator({
      question: "Deploy 4.0.45?",
      context: "All checks green.",
      source: { kind: "agent", agentId: "main", sessionKey: "agent:main:aa:chat-1" },
      urgency: "critical",
      reason: "Release window closes in 15 minutes.",
      channels: ["pager"],
      options: ["Yes", "No"],
      tags: ["release-4-0-45"],
    });
    expect(asked.notifiedChannels).toEqual(["pager"]);
    expect(asked.failedChannels).toEqual([]);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({
      itemId: asked.requestId,
      kind: "question",
      level: "urgent",
      reason: "Release window closes in 15 minutes.",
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
      `project:${DEFAULT_PROJECT_ID}`,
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
      expect(asked.notifiedChannels).toEqual(["pigeon"]);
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
    registerNotificationChannel(
      createWebUiNotificationChannel({
        hasConnectedBrowser: () => true,
        emitAlert: () => undefined,
      }),
    );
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
    const op = ensureOperatorCard();
    const { mode } = createContactMode({
      contactId: op.id,
      name: "Pager Escalate",
      routing: {
        urgent: { channels: ["pager", "in-app"], strategy: "all-at-once" },
        normal: { channels: ["in-app", "pager"], strategy: "one-after-another", stepWaitMs: 60_000 },
        low: { channels: ["in-app"], strategy: "all-at-once" },
      },
    });
    switchContactMode({ contactId: op.id, modeId: mode.id });

    const flowAsk = await askOperator({
      question: "Confirm invoice?",
      source: { kind: "flow", runId: "r-1", dispatchId: "d-1", stepName: "ask-customer" },
      tags: ["billing"],
    });
    const agentQuiet = await askOperator({
      question: "Pick a colour?",
      source: { kind: "agent", agentId: "main", sessionKey: "agent:main:aa:chat-1" },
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

    // One-after-another escalation updates `channel:*` tags while preserving free-form `design` tag.
    vi.setSystemTime(START + 65_000);
    const escalated = await escalateDueReminders();
    expect(escalated.escalated).toBe(2);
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

  it("validates sourceKind and channel ids in tags, caps filter sizes, and survives malformed tags JSON", async () => {
    // Unknown source kinds and invalid channel ids are omitted rather than polluting fixed tags.
    const built = buildNotificationTags({
      sourceKind: "teammate recipient",
      kind: "question",
      channels: ["telegram", "bad channel", "evil:colon", "in-app"],
    });
    expect(built).toEqual(["kind:question", "recipient:operator", "channel:telegram", "channel:in-app"]);
    expect(extractNotificationKindFromTags(built)).toBe("question");

    // Filter size cap rejects huge filters cleanly before hitting SQLite variable limits.
    const tooMany = Array.from({ length: MAX_NOTIFICATION_TAG_FILTER_TERMS + 1 }, (_, i) => `t-${i}`);
    expect(normalizeNotificationTagFilter({ any: tooMany })).toEqual({ ok: false, error: "tag_filter_too_large" });
    expect(
      normalizeNotificationTagFilter({
        all: tooMany.slice(0, 32),
        any: tooMany.slice(32, 64),
        exclude: ["extra"],
      }),
    ).toEqual({ ok: false, error: "tag_filter_too_large" });
    expect(() => listOperatorRequests({ tags: { any: tooMany } })).toThrow(RangeError);

    const rpcTooBig = await callOperatorRpc("operator.listRequests", { tags: { any: tooMany } });
    expect(rpcTooBig.ok).toBe(false);
    expect(rpcTooBig.payload.error).toBe("invalid_tags");

    // One malformed tags JSON row must not break filtered lists (all, any, or exclude).
    const good = await askOperator({
      question: "Good row",
      source: { kind: "flow", runId: "r-ok", dispatchId: "d-ok", stepName: "s-ok" },
      tags: ["billing"],
    });
    const bad = await askOperator({
      question: "Corrupt row",
      source: { kind: "flow", runId: "r-bad", dispatchId: "d-bad", stepName: "s-bad" },
    });
    getOrchestrationDb().prepare("UPDATE operator_requests SET tags = '{not-json' WHERE id = ?").run(bad.requestId);

    expect(listOperatorRequests({ tags: { all: ["source:flow"] } }).map((r) => r.id)).toEqual([good.requestId]);
    expect(listOperatorRequests({ tags: { any: ["billing"] } }).map((r) => r.id)).toEqual([good.requestId]);
    expect(listOperatorRequests({ tags: { exclude: ["kind:notice"] } }).map((r) => r.id)).toEqual([good.requestId]);
  });

  it("handles registered-channel failedTargets, all-failed ok:true, escalation kind preservation, and session project tags", async () => {
    const delivered: NotificationDeliveryInput[] = [];
    let deliverMode: "all-failed-ok-true" | "partial" | "ok" = "all-failed-ok-true";

    registerNotificationChannel({
      id: "pigeon",
      declare: () => ({
        id: "pigeon",
        label: "Pigeon",
        addressing: { kind: "configured", fields: [{ key: "coop", label: "Coop" }], multiple: true },
        payload: { content: "full", markdown: false },
        answering: { modes: ["text-reply"] },
        canUpdate: false,
        navigation: { openItem: false, openChat: false, openFreshChat: false },
        testable: true,
      }),
      canDeliverNow: () => ({ ok: true }),
      deliver: async (input) => {
        delivered.push(input);
        if (deliverMode === "all-failed-ok-true") {
          return {
            ok: true,
            deliveries: [],
            failedTargets: [
              { target: "ops", error: "blocked" },
              { target: "pigeon[backup]", error: "timeout" },
            ],
          };
        }
        if (deliverMode === "partial") {
          return {
            ok: true,
            deliveries: [{ conversationId: "coop:ops", messageId: "m-1" }],
            failedTargets: [{ target: "backup", error: "timeout" }],
          };
        }
        return { ok: true, deliveries: [{ conversationId: "coop:ops", messageId: "m-2" }] };
      },
    });
    setOperatorConfigReader(() => ({
      channels: {
        pigeon: [
          { coop: "ops", label: "ops" },
          { coop: "backup", label: "backup" },
        ],
      },
      routing: { normal: ["pigeon"] },
    }));

    // ok: true with every target failed must NOT count as notified and reports under channel[target].
    const allFailed = await askOperator({
      question: "All failed?",
      source: { kind: "agent", agentId: "main" },
      channels: ["pigeon"],
    });
    expect(allFailed.notifiedChannels).toEqual([]);
    expect(allFailed.failedChannels).toEqual([
      { channel: "pigeon[ops]", error: "blocked" },
      { channel: "pigeon[backup]", error: "timeout" },
    ]);

    // Partial success counts channel as notified and reports only the failed target under channel[target].
    deliverMode = "partial";
    const partial = await askOperator({
      question: "Partial?",
      source: { kind: "agent", agentId: "main" },
      channels: ["pigeon"],
    });
    expect(partial.notifiedChannels).toEqual(["pigeon"]);
    expect(partial.failedChannels).toEqual([{ channel: "pigeon[backup]", error: "timeout" }]);

    // Escalation preserves the item's own kind ("approval") and derives project:* via projectIdForOperatorRequest.
    deliverMode = "ok";
    registerNotificationChannel(
      createWebUiNotificationChannel({
        hasConnectedBrowser: () => true,
        emitAlert: () => undefined,
      }),
    );
    setOperatorConfigReader(null);
    const op = ensureOperatorCard();
    addChannel({
      contactId: op.id,
      channel: "pigeon",
      address: "ops",
      label: "ops",
      targetMetadata: { coop: "ops" },
      verified: true,
      verifiedBy: "operator",
    });
    const { mode } = createContactMode({
      contactId: op.id,
      name: "Pigeon Escalate",
      routing: {
        urgent: { channels: ["pigeon", "in-app"], strategy: "all-at-once" },
        normal: { channels: ["in-app", "pigeon"], strategy: "one-after-another", stepWaitMs: 60_000 },
        low: { channels: ["in-app"], strategy: "all-at-once" },
      },
    });
    switchContactMode({ contactId: op.id, modeId: mode.id });

    const project = createProject({ name: "Billing Ops" });
    const sessionKey = "agent:main:aa:billing-chat-1";
    setSessionProjectId(sessionKey, project.id);

    const approval = await askOperator({
      question: "Approve refund?",
      source: { kind: "agent", agentId: "main", sessionKey },
      kind: "approval",
      tags: ["refunds"],
    });
    const beforeEsc = getOperatorRequest(approval.requestId);
    expect(beforeEsc?.tags).toEqual(
      expect.arrayContaining(["source:agent", "kind:approval", `project:${project.id}`, "refunds"]),
    );
    expect(
      listOperatorRequests({ tags: { all: [`project:${project.id}`, "kind:approval"] } }).map((r) => r.id),
    ).toEqual([approval.requestId]);

    delivered.length = 0;
    vi.setSystemTime(START + 65_000);
    expect(await escalateDueReminders()).toEqual({ escalated: 1 });
    const afterEsc = getOperatorRequest(approval.requestId);
    expect(afterEsc?.tags).toEqual(
      expect.arrayContaining(["kind:approval", "channel:pigeon", `project:${project.id}`, "refunds"]),
    );
    expect(afterEsc?.tags).not.toContain("kind:question");
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({ itemId: approval.requestId, kind: "approval" });
  });
});

describe("N-08: three notification levels and required Urgent reason", () => {
  it("recognizes canonical levels and legacy aliases while rejecting unknown strings", () => {
    for (const value of ["urgent", "normal", "low", "critical", "quiet", "fyi", " URGENT ", "Critical"]) {
      expect(isAcceptedNotificationLevel(value)).toBe(true);
    }
    for (const bad of ["", "high", "whenever", null, undefined, 42]) {
      expect(isAcceptedNotificationLevel(bad)).toBe(false);
    }
  });

  it("normalizes and validates the one-line Urgent reason", () => {
    expect(normalizeUrgentReason("  Line one\n\tline two\\nline three  ")).toBe("Line one line two line three");
    expect(normalizeUrgentReason("   \n\t ")).toBeUndefined();

    const missing = validateUrgentReason("urgent", "   ");
    expect(missing).toMatchObject({ ok: false, error: "urgent_reason_required" });
    if (!missing.ok) {
      expect(missing.message).toContain("reason");
    }

    const tooLong = validateUrgentReason("urgent", "a".repeat(MAX_URGENT_REASON_LENGTH + 1));
    expect(tooLong).toMatchObject({ ok: false, error: "urgent_reason_too_long" });

    expect(validateUrgentReason("urgent", "Disk at 99%\nBackups failing")).toEqual({
      ok: true,
      reason: "Disk at 99% Backups failing",
    });
    expect(validateUrgentReason("normal", undefined)).toEqual({ ok: true });
    expect(validateUrgentReason("low", "Optional note")).toEqual({ ok: true });
    expect(formatTextWithUrgentReason("Approve?", "urgent", "Release cutoff in 5m.")).toBe(
      "Urgent: Release cutoff in 5m.\n\nApprove?",
    );
    expect(formatTextWithUrgentReason("Approve?", "normal", "Ignored for non-urgent")).toBe("Approve?");
  });

  it("refuses direct askOperator calls at urgent or critical without a reason (N-08 S1)", async () => {
    setOperatorConfigReader(() => ({ channels: {}, routing: {} }));
    await expect(
      askOperator({
        question: "Emergency failover?",
        source: { kind: "agent", agentId: "ops" },
        urgency: "critical",
      }),
    ).rejects.toThrow(/urgent_reason_required/);

    await expect(
      askOperator({
        question: "Emergency failover?",
        source: { kind: "agent", agentId: "ops" },
        urgency: "urgent",
        reason: "   ",
      }),
    ).rejects.toThrow(/urgent_reason_required/);

    // Stray reason below urgent is dropped rather than stored on the row.
    const normalAsked = await askOperator({
      question: "Routine check?",
      source: { kind: "agent", agentId: "ops" },
      urgency: "normal",
      reason: "Stray reason",
    });
    expect(getOperatorRequest(normalAsked.requestId)?.reason).toBeUndefined();
  });

  it("reads legacy DB rows (critical, fyi, quiet) as canonical levels and routes canonical and legacy config keys", async () => {
    const db = getOrchestrationDb();
    const nowIso = new Date(START).toISOString();
    for (const [id, legacyUrgency] of [
      ["op_legacy_crit", "critical"],
      ["op_legacy_fyi", "fyi"],
      ["op_legacy_quiet", "quiet"],
    ] as const) {
      db.prepare(
        `INSERT INTO operator_requests (id, token, question, source, urgency, channels, status, createdAt)
         VALUES (?, ?, ?, ?, ?, '["in-app"]', 'pending', ?)`,
      ).run(
        id,
        `tok_${id}`,
        `Question ${id}`,
        JSON.stringify({ kind: "agent", agentId: "main" }),
        legacyUrgency,
        nowIso,
      );
    }

    expect(getOperatorRequest("op_legacy_crit")?.urgency).toBe("urgent");
    expect(getOperatorRequest("op_legacy_fyi")?.urgency).toBe("low");
    expect(getOperatorRequest("op_legacy_quiet")?.urgency).toBe("normal");

    const sent: Array<{ channel: string; text: string }> = [];
    setOperatorOutboundSender(async ({ channel, text }) => {
      sent.push({ channel, text });
      return { ok: true, messageId: `msg_${sent.length}` };
    });
    setOperatorConfigReader(() => ({
      channels: { telegram: [{ chat_id: "1" }], slack: [{ user_id: "u1" }] },
      routing: { urgent: ["telegram"], fyi: ["slack"] },
    }));

    const urgentAsked = await askOperator({
      question: "Approve emergency rollback?",
      source: { kind: "agent", agentId: "main" },
      urgency: "critical",
      reason: "Error rate exceeded 20% after deploy.",
    });
    expect(getOperatorRequest(urgentAsked.requestId)).toMatchObject({
      urgency: "urgent",
      reason: "Error rate exceeded 20% after deploy.",
    });
    expect(sent[0]).toEqual({
      channel: "telegram",
      text: "Urgent: Error rate exceeded 20% after deploy.\n\nApprove emergency rollback?",
    });

    await notifyOperator({
      message: "Daily digest ready.",
      source: { kind: "agent", agentId: "main" },
      urgency: "low",
    });
    expect(sent[1]).toEqual({ channel: "slack", text: "Daily digest ready." });
  });

  it("canonicalizes routing keys on write while falling back to legacy keys on read (N-08 P2-2)", () => {
    expect(readOperatorRoutingForLevel({ critical: ["telegram"], fyi: ["slack"] }, "urgent")).toEqual(["telegram"]);
    expect(readOperatorRoutingForLevel({ critical: ["telegram"], fyi: ["slack"] }, "low")).toEqual(["slack"]);
    // An explicit empty canonical array overrides a stale legacy key so runtime and UI agree.
    expect(readOperatorRoutingForLevel({ urgent: [], critical: ["telegram"] }, "urgent")).toEqual([]);

    expect(canonicalizeOperatorRouting({ critical: ["telegram"], fyi: ["in-app"], normal: ["telegram"] })).toEqual({
      urgent: ["telegram"],
      low: ["in-app"],
      normal: ["telegram"],
    });

    expect(
      mergeOperatorRouting({ critical: ["telegram"], fyi: ["in-app"], default: [] }, { urgent: ["telegram", "slack"] }),
    ).toEqual({
      urgent: ["telegram", "slack"],
      low: ["in-app"],
      default: [],
    });
  });
});
