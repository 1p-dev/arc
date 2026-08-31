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
import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../easyclaw/src/easy-db/orchestration-store.js";
import {
  askOperator,
  cancelOperatorRequest,
  cancelOperatorRequestByDedupeKey,
  clearOperatorChannelAdapters,
  getOperatorChannelAdapter,
  isConfiguredOperatorChannelTarget,
  listOperatorChannelAdapters,
  normaliseChannelTargets,
  registerOperatorChannelAdapter,
  registerOperatorSourceCallback,
  respondToOperatorRequest,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  timeoutPastDeadline,
  type OperatorChannelTargets,
  type OperatorRequest,
} from "../../easyclaw/src/channels/operator/registry.js";
import { inAppAdapter } from "../../easyclaw/src/channels/operator/adapters/in-app.js";
import type { OperatorChannelReturnAdapter } from "../../easyclaw/src/channels/operator/adapters/contract.js";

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
    await expect(
      respondToOperatorRequest({ requestId, answer: "yes", via: "in-app" }),
    ).resolves.toMatchObject({ ok: true });

    expect(seen).toHaveLength(1);
    expect(seen[0].reason).toBe("answered");
  });

  it("skips a disabled adapter", async () => {
    const seen: Recorded[] = [];
    registerOperatorChannelAdapter(
      recordingAdapter("telegram", { enabled: false, onCancel: (r) => seen.push(r) }),
    );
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
      telegram: [{ chat_id: "12345", label: "n" }, { chat_id: "2", muted: "false" }],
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
      expect(
        isConfiguredOperatorChannelTarget({ channel: "telegram", conversationId: "target-1" }),
      ).toBe(true);
    }
  });

  it("refuses an unconfigured channel and an unknown conversation", () => {
    configure({ telegram: [{ chat_id: "1" }] });
    expect(isConfiguredOperatorChannelTarget({ channel: "slack", conversationId: "1" })).toBe(false);
    expect(isConfiguredOperatorChannelTarget({ channel: "telegram", conversationId: "2" })).toBe(
      false,
    );
  });

  it("refuses a channel configured with an empty target list", () => {
    configure({ telegram: [] });
    expect(isConfiguredOperatorChannelTarget({ channel: "telegram", conversationId: "1" })).toBe(
      false,
    );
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
    expect(isConfiguredOperatorChannelTarget({ channel: "telegram", conversationId: "1" })).toBe(
      true,
    );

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
    await expect(
      cancelOperatorRequestByDedupeKey({ dedupeKey: "never-seen", reason: "x" }),
    ).resolves.toEqual({ ok: false, error: "not_found" });

    const { requestId } = await askOperator({
      question: "vault?",
      source: { kind: "agent", agentId: "a" },
      dedupeKey: "vault:access:7",
    });
    await cancelOperatorRequest({ requestId, reason: "first" });
    await expect(
      cancelOperatorRequestByDedupeKey({ dedupeKey: "vault:access:7", reason: "second" }),
    ).resolves.toEqual({ ok: false, error: "not_found" });
  });
});

describe("operator-channel: delivery recording is gated on expectReply (E6)", () => {
  it("records a delivery for an ask and records nothing for a one-way notify", async () => {
    configure({ telegram: [{ chat_id: "1" }] }, { normal: ["telegram"] });

    await askOperator({
      question: "reply please",
      source: { kind: "agent", agentId: "a" },
    });
    const afterAsk = getDb()
      .prepare("SELECT * FROM operator_request_deliveries")
      .all() as unknown[];
    // Control: the same fixture DOES write a delivery row, so the zero below
    // is the `expectReply` gate rather than a sender that never succeeded.
    expect(afterAsk).toHaveLength(1);

    await askOperator({
      question: "just telling you",
      source: { kind: "agent", agentId: "a" },
      expectReply: false,
    });
    expect(getDb().prepare("SELECT * FROM operator_request_deliveries").all()).toHaveLength(1);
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
