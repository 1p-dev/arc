/**
 * Characterisation pins for the parts of the operator-channel registry that
 * `operator-channel.test.ts` does not reach (plugin-migration chunk 16,
 * sections E9, E13-E16 and F1 of the chunk's TESTS.md).
 *
 * These are the adapter registry, the terminal-state adapter callbacks, the
 * config normalisation the whole reply-matching path rests on, and the
 * dedupe-key cancel that Vault uses to take a settled decision out of the bell.
 * None of them had a direct test; several are the kind that fail silently -- a
 * `runCancelAdapters` that stops at the first throwing adapter leaves the rest
 * of the operator's channels holding a stale prompt with nothing in the log.
 *
 * Written against the plugin implementation before the move.
 */

import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OperatorChannelReturnAdapter } from "../../runtime/src/channels/operator/adapters/contract.js";
import { inAppAdapter } from "../../runtime/src/channels/operator/adapters/in-app.js";
import {
  askOperator,
  cancelOperatorRequest,
  cancelOperatorRequestByDedupeKey,
  clearOperatorChannelAdapters,
  getOperatorChannelAdapter,
  isConfiguredOperatorChannelTarget,
  listOperatorChannelAdapters,
  normaliseChannelTargets,
  operatorTargetAddress,
  registerOperatorChannelAdapter,
  registerOperatorSourceCallback,
  respondToOperatorRequest,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  findOperatorRequestForNativeReply,
  findSolePendingForChannelTarget,
  OPERATOR_NOTICE_REPLY_WINDOW_MS,
  timeoutPastDeadline,
  type OperatorChannelTargets,
  type OperatorRequest,
} from "../../runtime/src/channels/operator/registry.js";
import { installOperatorChatBridge } from "../../runtime/src/channels/operator/request-entries.js";
import {
  clearNotificationChannelsForTests,
  registerMessagingNotificationChannels,
} from "../../runtime/src/notifications/index.js";
import {
  closeOrchestrationDb as closeDb,
  getOrchestrationDb as getDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";

let tmpDb: string;

beforeEach(() => {
  const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "operator-registry-"));
  tmpDb = nodePath.join(dir, "test.db");
  setDbPathForTests(tmpDb);
  clearOperatorChannelAdapters();
  setOperatorOutboundSender(async () => ({ ok: true, messageId: "m-1", conversationId: "c-1" }));
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  setOperatorConfigReader(null);
  setOperatorOutboundSender(null);
  clearOperatorChannelAdapters();
  try {
    nodeFs.rmSync(nodePath.dirname(tmpDb), { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

function configure(channels: OperatorChannelTargets, routing: Record<string, string[]> = {}): void {
  setOperatorConfigReader(() => ({ channels, routing }));
}

type Recorded = { request: OperatorRequest; reason: string };

function recordingAdapter(
  id: string,
  opts: { enabled?: boolean; onCancel?: (r: Recorded) => void; throwOnCancel?: boolean } = {},
): OperatorChannelReturnAdapter {
  return {
    id,
    enabled: () => opts.enabled !== false,
    async onInbound() {
      return { matched: false };
    },
    async onCancel(params) {
      if (opts.throwOnCancel) throw new Error(`${id} exploded`);
      opts.onCancel?.({ request: params.request, reason: params.reason });
    },
  };
}

describe("operator-channel: the adapter registry (E13)", () => {
  it("registers by id, replaces on a second registration, and lists what is held", () => {
    const first = recordingAdapter("telegram");
    const second = recordingAdapter("telegram");
    registerOperatorChannelAdapter(first);
    expect(getOperatorChannelAdapter("telegram")).toBe(first);

    registerOperatorChannelAdapter(second);
    expect(getOperatorChannelAdapter("telegram")).toBe(second);
    expect(listOperatorChannelAdapters()).toEqual([second]);
  });

  it("answers null for a channel with no adapter", () => {
    expect(getOperatorChannelAdapter("signal")).toBeNull();
  });

  it("clearOperatorChannelAdapters empties the registry", () => {
    registerOperatorChannelAdapter(recordingAdapter("telegram"));
    registerOperatorChannelAdapter(recordingAdapter("slack"));
    expect(listOperatorChannelAdapters()).toHaveLength(2);

    clearOperatorChannelAdapters();
    expect(listOperatorChannelAdapters()).toEqual([]);
  });
});

describe("operator-channel: the in-app adapter (F1)", () => {
  it("is always enabled, never matches an inbound, and no-ops the rest", async () => {
    expect(inAppAdapter.id).toBe("in-app");
    expect(inAppAdapter.enabled()).toBe(true);
    await expect(inAppAdapter.onInbound({ channel: "in-app", content: "hi" })).resolves.toEqual({
      matched: false,
    });
    await expect(
      inAppAdapter.onOutbound?.({
        request: {} as OperatorRequest,
        target: {},
      }),
    ).resolves.toBeUndefined();
    await expect(
      inAppAdapter.onCancel?.({ request: {} as OperatorRequest, reason: "cancelled" }),
    ).resolves.toBeUndefined();
  });
});

describe("operator-channel: terminal-state adapter callbacks (E14)", () => {
  it("runs onCancel on every notified channel when a request is answered", async () => {
    const seen: Recorded[] = [];
    registerOperatorChannelAdapter(recordingAdapter("telegram", { onCancel: (r) => seen.push(r) }));
    registerOperatorChannelAdapter(recordingAdapter("slack", { onCancel: (r) => seen.push(r) }));
    configure({ telegram: [{ chat_id: "1" }], slack: [{ user_id: "u" }] }, { normal: ["telegram", "slack"] });

    const { requestId } = await askOperator({
      question: "ok?",
      source: { kind: "agent", agentId: "a" },
    });
    await respondToOperatorRequest({ requestId, answer: "yes", via: "in-app" });

    expect(seen.map((r) => r.reason)).toEqual(["telegram", "slack"].map(() => "answered"));
    expect(seen.map((r) => r.request.id)).toEqual([requestId, requestId]);
  });

  it("reports `cancelled` on an explicit cancel and `timed_out` on the sweep", async () => {
    const seen: Recorded[] = [];
    registerOperatorChannelAdapter(recordingAdapter("telegram", { onCancel: (r) => seen.push(r) }));
    configure({ telegram: [{ chat_id: "1" }] }, { normal: ["telegram"] });

    const cancelled = await askOperator({
      question: "a?",
      source: { kind: "agent", agentId: "a" },
    });
    await cancelOperatorRequest({ requestId: cancelled.requestId, reason: "by_hand" });

    const expiring = await askOperator({
      question: "b?",
      source: { kind: "agent", agentId: "a" },
      timeoutMs: 1,
    });
    getDb()
      .prepare("UPDATE operator_requests SET deadline = ? WHERE id = ?")
      .run(new Date(Date.now() - 1000).toISOString(), expiring.requestId);
    await expect(timeoutPastDeadline()).resolves.toEqual({ timedOut: 1 });

    expect(seen.map((r) => r.reason)).toEqual(["cancelled", "timed_out"]);
  });

  it("isolates a throwing adapter so the others still clean up", async () => {
    const seen: Recorded[] = [];
    registerOperatorChannelAdapter(recordingAdapter("telegram", { throwOnCancel: true }));
    registerOperatorChannelAdapter(recordingAdapter("slack", { onCancel: (r) => seen.push(r) }));
    configure({ telegram: [{ chat_id: "1" }], slack: [{ user_id: "u" }] }, { normal: ["telegram", "slack"] });

    const { requestId } = await askOperator({
      question: "ok?",
      source: { kind: "agent", agentId: "a" },
    });
    await expect(respondToOperatorRequest({ requestId, answer: "yes", via: "in-app" })).resolves.toMatchObject({
      ok: true,
    });

    expect(seen).toHaveLength(1);
    expect(seen[0].reason).toBe("answered");
  });

  it("skips a disabled adapter", async () => {
    const seen: Recorded[] = [];
    registerOperatorChannelAdapter(recordingAdapter("telegram", { enabled: false, onCancel: (r) => seen.push(r) }));
    configure({ telegram: [{ chat_id: "1" }] }, { normal: ["telegram"] });

    const { requestId } = await askOperator({
      question: "ok?",
      source: { kind: "agent", agentId: "a" },
    });
    await respondToOperatorRequest({ requestId, answer: "yes", via: "in-app" });
    expect(seen).toEqual([]);

    // Control: the identical adapter, enabled, DOES record -- so the empty
    // result above is the `enabled()` gate and not a broken fixture.
    clearOperatorChannelAdapters();
    registerOperatorChannelAdapter(recordingAdapter("telegram", { onCancel: (r) => seen.push(r) }));
    const second = await askOperator({
      question: "ok?",
      source: { kind: "agent", agentId: "a" },
    });
    await respondToOperatorRequest({ requestId: second.requestId, answer: "yes", via: "in-app" });
    expect(seen).toHaveLength(1);
  });
});

describe("operator-channel: normaliseChannelTargets (E15)", () => {
  it("wraps a legacy single-object channel into a one-element array", () => {
    expect(normaliseChannelTargets({ telegram: { chat_id: "1", label: "personal" } })).toEqual({
      telegram: [{ chat_id: "1", label: "personal" }],
    });
  });

  it("keeps an array and stringifies non-string values, dropping nulls", () => {
    expect(
      normaliseChannelTargets({
        telegram: [{ chat_id: 12345, label: "n" }, null, { chat_id: "2", muted: false }],
      }),
    ).toEqual({
      telegram: [
        { chat_id: "12345", label: "n" },
        { chat_id: "2", muted: "false" },
      ],
    });
  });

  it("drops nullish values inside a target rather than stringifying them", () => {
    expect(normaliseChannelTargets({ telegram: [{ chat_id: "1", label: null }] })).toEqual({
      telegram: [{ chat_id: "1" }],
    });
  });

  it("ignores a channel whose value is neither an object nor an array, and a non-object document", () => {
    expect(normaliseChannelTargets({ telegram: "1", slack: null, discord: 7 })).toEqual({});
    expect(normaliseChannelTargets(null)).toEqual({});
    expect(normaliseChannelTargets("nope")).toEqual({});
    expect(normaliseChannelTargets(undefined)).toEqual({});
  });
});

describe("operator-channel: isConfiguredOperatorChannelTarget (E16)", () => {
  it("matches any of the six address fields", () => {
    for (const field of ["chat_id", "user_id", "address", "jid", "phone", "to"]) {
      configure({ telegram: [{ [field]: "target-1" }] });
      expect(isConfiguredOperatorChannelTarget({ channel: "telegram", conversationId: "target-1" })).toBe(true);
    }
  });

  it("refuses an unconfigured channel and an unknown conversation", () => {
    configure({ telegram: [{ chat_id: "1" }] });
    expect(isConfiguredOperatorChannelTarget({ channel: "slack", conversationId: "1" })).toBe(false);
    expect(isConfiguredOperatorChannelTarget({ channel: "telegram", conversationId: "2" })).toBe(false);
  });

  it("refuses a channel configured with an empty target list", () => {
    configure({ telegram: [] });
    expect(isConfiguredOperatorChannelTarget({ channel: "telegram", conversationId: "1" })).toBe(false);
  });

  it("compares the account case-insensitively and lets either side be absent", () => {
    configure({ telegram: [{ chat_id: "1", account: "Acct-1" }] });
    expect(
      isConfiguredOperatorChannelTarget({
        channel: "telegram",
        conversationId: "1",
        accountId: " ACCT-1 ",
      }),
    ).toBe(true);
    expect(
      isConfiguredOperatorChannelTarget({
        channel: "telegram",
        conversationId: "1",
        accountId: "other",
      }),
    ).toBe(false);
    // No inbound account: a configured account does not exclude it.
    expect(isConfiguredOperatorChannelTarget({ channel: "telegram", conversationId: "1" })).toBe(true);

    // No configured account: any inbound account is accepted.
    configure({ telegram: [{ chat_id: "1" }] });
    expect(
      isConfiguredOperatorChannelTarget({
        channel: "telegram",
        conversationId: "1",
        accountId: "anything",
      }),
    ).toBe(true);
  });

  it("accepts `accountId` as the alternative spelling of `account`", () => {
    configure({ telegram: [{ chat_id: "1", accountId: "acct-1" }] });
    expect(
      isConfiguredOperatorChannelTarget({
        channel: "telegram",
        conversationId: "1",
        accountId: "acct-2",
      }),
    ).toBe(false);
  });
});

// A Discord id does not say whether it names a person or a channel, and the
// Discord plugin reads a bare one as a channel: an alert to the operator's bare
// user id went to a channel that does not exist. Their Discord DM is named
// `user:<id>`, both to send to and in what their messages there arrive as.
describe("operator-channel: the address a target is reached at", () => {
  let unregisterChannels: (() => void) | null = null;

  beforeEach(() => {
    unregisterChannels = registerMessagingNotificationChannels({
      getConfig: () => ({}) as never,
      listPlugins: () => [
        {
          id: "discord",
          meta: { id: "discord", label: "Discord" },
          capabilities: { chatTypes: ["direct", "channel"], reply: true },
          config: { listAccountIds: () => ["default"], resolveAccount: () => ({}) },
          outbound: { deliveryMode: "direct", sendText: async () => ({ channel: "discord", messageId: "m" }) },
          messaging: {
            resolveNotificationTarget: (target: Record<string, string>) => {
              if (target.chat_id) {
                return target.chat_id;
              }
              const userId = target.user_id?.trim();
              if (userId) {
                return /^\d+$/.test(userId) ? `user:${userId}` : userId;
              }
              return undefined;
            },
          },
        } as never,
      ],
      send: async () => ({ ok: true }),
    });
  });

  afterEach(() => {
    unregisterChannels?.();
    unregisterChannels = null;
    clearNotificationChannelsForTests();
  });

  it("is the first address field, as before, on every channel but Discord's user ids", () => {
    expect(operatorTargetAddress("telegram", { chat_id: "5551212", label: "me" })).toBe("5551212");
    expect(operatorTargetAddress("slack", { user_id: "U0OPER" })).toBe("U0OPER");
    expect(operatorTargetAddress("line", { user_id: "Uabc123" })).toBe("Uabc123");
    expect(operatorTargetAddress("email", { address: "op@example.com" })).toBe("op@example.com");
    expect(operatorTargetAddress("fakechan", { label: "x", custom: "c-1" })).toBe("c-1");
    expect(operatorTargetAddress("telegram", { label: "x" })).toBeUndefined();
  });

  it("names a Discord user id as that user's direct message, and leaves anything else alone", () => {
    expect(operatorTargetAddress("discord", { user_id: "1100000000000000001" })).toBe("user:1100000000000000001");
    expect(operatorTargetAddress("discord", { user_id: " 1100000000000000001 " })).toBe("user:1100000000000000001");
    expect(operatorTargetAddress("discord", { user_id: "user:1100000000000000001" })).toBe("user:1100000000000000001");
    expect(operatorTargetAddress("discord", { to: "channel:222" })).toBe("channel:222");
    expect(operatorTargetAddress("discord", { chat_id: "333", user_id: "444" })).toBe("333");
  });

  it("takes a Discord DM's messages, named by their user, for the configured operator", () => {
    configure({ discord: [{ user_id: "1100000000000000001" }] });
    expect(isConfiguredOperatorChannelTarget({ channel: "discord", conversationId: "user:1100000000000000001" })).toBe(
      true,
    );
    expect(isConfiguredOperatorChannelTarget({ channel: "discord", conversationId: "user:1100000000000000999" })).toBe(
      false,
    );
    expect(
      isConfiguredOperatorChannelTarget({ channel: "discord", conversationId: "channel:1100000000000000001" }),
    ).toBe(false);
  });
});

describe("operator-channel: cancelOperatorRequestByDedupeKey (E9)", () => {
  it("cancels the pending row carrying the key and leaves the others alone", async () => {
    configure({}, {});
    const keyed = await askOperator({
      question: "vault?",
      source: { kind: "agent", agentId: "a" },
      dedupeKey: "vault:access:42",
    });
    const other = await askOperator({ question: "other?", source: { kind: "agent", agentId: "a" } });

    await expect(
      cancelOperatorRequestByDedupeKey({ dedupeKey: "vault:access:42", reason: "granted" }),
    ).resolves.toEqual({ ok: true });

    const rows = getDb()
      .prepare("SELECT id, status, cancelReason FROM operator_requests ORDER BY createdAt")
      .all() as Array<{ id: string; status: string; cancelReason: string | null }>;
    expect(rows.find((r) => r.id === keyed.requestId)).toMatchObject({
      status: "cancelled",
      cancelReason: "granted",
    });
    expect(rows.find((r) => r.id === other.requestId)).toMatchObject({ status: "pending" });
  });

  it("answers not_found for an unknown key and for one whose row is no longer pending", async () => {
    configure({}, {});
    await expect(cancelOperatorRequestByDedupeKey({ dedupeKey: "never-seen", reason: "x" })).resolves.toEqual({
      ok: false,
      error: "not_found",
    });

    const { requestId } = await askOperator({
      question: "vault?",
      source: { kind: "agent", agentId: "a" },
      dedupeKey: "vault:access:7",
    });
    await cancelOperatorRequest({ requestId, reason: "first" });
    await expect(cancelOperatorRequestByDedupeKey({ dedupeKey: "vault:access:7", reason: "second" })).resolves.toEqual({
      ok: false,
      error: "not_found",
    });
  });

  it("suppresses the chat withdrawal turn when notifyReplyTarget is false", async () => {
    configure({}, {});
    const deliverTurn = vi.fn(async () => {});
    const uninstall = installOperatorChatBridge({
      appendPassive: async () => {},
      deliverTurn,
      chatTitle: () => "Chat",
    });
    try {
      const keyed = await askOperator({
        question: "permission bell?",
        source: { kind: "agent", agentId: "main", sessionKey: "agent:main:aa:bell-test" },
        dedupeKey: "permission-request:silent-1",
        expectReply: false,
      });

      await expect(
        cancelOperatorRequestByDedupeKey({
          dedupeKey: "permission-request:silent-1",
          reason: "expired",
          notifyReplyTarget: false,
        }),
      ).resolves.toEqual({ ok: true });

      expect(deliverTurn).not.toHaveBeenCalled();
      const row = getDb()
        .prepare("SELECT status, cancelReason FROM operator_requests WHERE id = ?")
        .get(keyed.requestId) as { status: string; cancelReason: string | null };
      expect(row).toEqual({ status: "cancelled", cancelReason: "expired" });
    } finally {
      uninstall();
    }
  });
});

describe("operator-channel: every delivery is recorded, with a reply window (E6)", () => {
  // It used to be gated on expectReply: a notice recorded nothing, so a native
  // reply to one could not be traced back to where it came from (mai,
  // 2026-09-26). Now every send is recorded; what differs is how long.
  it("records a question until its deadline and a notice for the notice window", async () => {
    configure({ telegram: [{ chat_id: "1" }] }, { normal: ["telegram"] });
    setOperatorOutboundSender(async () => ({ ok: true, messageId: `m-${Math.random()}`, conversationId: "c-1" }));

    const ask = await askOperator({
      question: "reply please",
      source: { kind: "agent", agentId: "a" },
      timeoutMs: 60_000,
    });
    const notice = await askOperator({
      question: "just telling you",
      source: { kind: "agent", agentId: "a" },
      expectReply: false,
    });

    const rows = getDb()
      .prepare("SELECT requestId, expiresAt, createdAt FROM operator_request_deliveries")
      .all() as Array<{ requestId: string; expiresAt: string; createdAt: string }>;
    expect(rows).toHaveLength(2);
    const askRow = rows.find((row) => row.requestId === ask.requestId)!;
    const noticeRow = rows.find((row) => row.requestId === notice.requestId)!;
    const askDeadline = getDb().prepare("SELECT deadline FROM operator_requests WHERE id = ?").get(ask.requestId) as {
      deadline: string;
    };
    expect(askRow.expiresAt).toBe(askDeadline.deadline);
    expect(Date.parse(noticeRow.expiresAt) - Date.parse(noticeRow.createdAt)).toBeGreaterThanOrEqual(
      OPERATOR_NOTICE_REPLY_WINDOW_MS - 1_000,
    );
  });

  it("never lets a reply answer something that waits for nothing, even while it is pending", async () => {
    configure({ telegram: [{ chat_id: "c-1" }] }, { normal: ["telegram"] });
    let sends = 0;
    setOperatorOutboundSender(async () => ({ ok: true, messageId: `m-${++sends}`, conversationId: "c-1" }));
    // A bell that stays pending (a permission request's, say) has a delivery row now.
    await askOperator({
      question: "a bell",
      source: { kind: "agent", agentId: "a" },
      expectReply: false,
      dedupeKey: "bell:1",
    });
    expect(findSolePendingForChannelTarget({ channel: "telegram", conversationId: "c-1" })).toBeNull();
    expect(
      findOperatorRequestForNativeReply({ channel: "telegram", conversationId: "c-1", replyToMessageId: "m-1" }),
    ).toMatchObject({ answers: false });

    // Control: a real question in the same conversation IS the sole pending one.
    const ask = await askOperator({ question: "a question", source: { kind: "agent", agentId: "a" } });
    expect(findSolePendingForChannelTarget({ channel: "telegram", conversationId: "c-1" })?.id).toBe(ask.requestId);
    expect(
      findOperatorRequestForNativeReply({ channel: "telegram", conversationId: "c-1", replyToMessageId: "m-2" }),
    ).toMatchObject({ answers: true, request: { id: ask.requestId } });
  });
});

describe("operator-channel: the sweep prunes delivery records past their window", () => {
  it("drops expired records and closed legacy ones, and keeps a pending question's", async () => {
    configure({}, {});
    const pending = await askOperator({ question: "still open", source: { kind: "agent", agentId: "a" } });
    const closed = await askOperator({ question: "closed", source: { kind: "agent", agentId: "a" } });
    await cancelOperatorRequest({ requestId: closed.requestId, reason: "done" });
    const old = new Date(Date.now() - 2 * OPERATOR_NOTICE_REPLY_WINDOW_MS).toISOString();
    const insert = getDb().prepare(
      `INSERT INTO operator_request_deliveries
         (requestId, channel, accountId, conversationId, messageId, createdAt, sessionKey, expiresAt)
       VALUES (?, 'telegram', '', 'c-1', ?, ?, NULL, ?)`,
    );
    insert.run(pending.requestId, "live", new Date().toISOString(), new Date(Date.now() + 60_000).toISOString());
    insert.run(pending.requestId, "expired", new Date().toISOString(), new Date(Date.now() - 1_000).toISOString());
    insert.run(pending.requestId, "legacy-pending", old, null);
    insert.run(closed.requestId, "legacy-closed", old, null);

    expect(await timeoutPastDeadline()).toEqual({ timedOut: 0 });

    const left = getDb()
      .prepare("SELECT messageId FROM operator_request_deliveries ORDER BY messageId")
      .all() as Array<{
      messageId: string;
    }>;
    expect(left.map((row) => row.messageId)).toEqual(["legacy-pending", "live"]);
  });
});

describe("operator-channel: a source callback that throws (E7)", () => {
  it("still answers ok with the updated request and reports the failure", async () => {
    configure({}, {});
    registerOperatorSourceCallback("cron", async () => {
      throw new Error("engine down");
    });

    const { requestId } = await askOperator({
      question: "ok?",
      source: { kind: "cron", cronId: "c-1" },
    });
    const result = await respondToOperatorRequest({ requestId, answer: "yes", via: "in-app" });

    expect(result.ok).toBe(true);
    expect(result.sourceHandled).toBe(false);
    expect(result.error).toBe("callback_failed: engine down");
    expect(result.request).toMatchObject({ status: "answered", answer: "yes" });
  });
});

describe("operator-channel: the dedupe key is scoped to PENDING rows (E5)", () => {
  it("re-arms after the earlier copy settles, because the unique index is partial", async () => {
    configure({}, {});
    const first = await askOperator({
      question: "first",
      source: { kind: "agent", agentId: "a" },
      dedupeKey: "k-1",
    });
    const blocked = await askOperator({
      question: "second",
      source: { kind: "agent", agentId: "a" },
      dedupeKey: "k-1",
    });
    expect(blocked).toMatchObject({ requestId: first.requestId, deduplicated: true });

    await cancelOperatorRequest({ requestId: first.requestId, reason: "dismissed" });
    const rearmed = await askOperator({
      question: "third",
      source: { kind: "agent", agentId: "a" },
      dedupeKey: "k-1",
    });
    expect(rearmed.deduplicated).toBe(false);
    expect(rearmed.requestId).not.toBe(first.requestId);
  });
});
