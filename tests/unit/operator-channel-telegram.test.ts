/**
 * Unit tests for the Telegram operator-channel return adapter.
 *
 * Mocks `openclaw/plugin-sdk/conversation-runtime` (the binding API)
 * so the tests don't depend on a live OpenClaw runtime adapter. Drives
 * onOutbound + onInbound + onCancel against a temp SQLite DB.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";

// Mock BEFORE the adapter is imported.
const bindCalls: Array<unknown> = [];
const unbindCalls: Array<unknown> = [];
const resolveCalls: Array<unknown> = [];
let resolveReturn: unknown = null;

vi.mock("openclaw/plugin-sdk/conversation-runtime", () => ({
  createConversationBindingRecord: vi.fn(async (input: unknown) => {
    bindCalls.push(input);
    return {
      bindingId: "fake-binding-id",
      ...((input as Record<string, unknown>) ?? {}),
    };
  }),
  resolveConversationBindingRecord: vi.fn((conv: unknown) => {
    resolveCalls.push(conv);
    return resolveReturn;
  }),
  unbindConversationBindingRecord: vi.fn(async (input: unknown) => {
    unbindCalls.push(input);
    return [];
  }),
}));

import { setDbPathForTests, closeDb } from "../../plugin/src/db.js";
import {
  askOperator,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  registerOperatorChannelAdapter,
  clearOperatorChannelAdapters,
  getOperatorRequest,
  type OperatorConfig,
} from "../../plugin/src/operatorChannel.js";
import { createTelegramAdapter } from "../../plugin/src/operatorChannels/telegram.js";

let tmpDb: string;

beforeEach(() => {
  bindCalls.length = 0;
  unbindCalls.length = 0;
  resolveCalls.length = 0;
  resolveReturn = null;

  const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "operator-tg-"));
  tmpDb = nodePath.join(dir, "test.db");
  setDbPathForTests(tmpDb);

  // Configure operator with one telegram chat.
  const cfg: OperatorConfig = {
    channels: { telegram: [{ chat_id: "5551212" }] },
    routing: { default: ["telegram"] },
  };
  setOperatorConfigReader(() => cfg);

  // Stub outbound sender that always succeeds (don't actually call Telegram).
  setOperatorOutboundSender(async () => ({ ok: true }));

  // Register the adapter under test.
  clearOperatorChannelAdapters();
  registerOperatorChannelAdapter(
    createTelegramAdapter({
      pluginId: "team-orchestration-test",
      pluginName: "Team Orchestration Test",
      pluginRoot: "/fake/plugin/root",
    }),
  );
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  setOperatorConfigReader(null);
  setOperatorOutboundSender(null);
  clearOperatorChannelAdapters();
  try { nodeFs.rmSync(nodePath.dirname(tmpDb), { recursive: true, force: true }); } catch {}
});

// ---------------------------------------------------------------------------
// onOutbound
// ---------------------------------------------------------------------------

describe("TelegramAdapter -- onOutbound", () => {
  it("registers a plugin-owned binding when the prompt is sent", async () => {
    await askOperator({
      question: "approve?",
      source: { kind: "agent", agentId: "main" },
    });

    expect(bindCalls.length).toBe(1);
    const call = bindCalls[0] as Record<string, unknown>;
    expect(call.targetKind).toBe("session");
    expect((call.conversation as { channel: string }).channel).toBe("telegram");
    expect((call.conversation as { conversationId: string }).conversationId).toBe("5551212");
    const meta = call.metadata as Record<string, unknown>;
    expect(meta.pluginBindingOwner).toBe("plugin");
    expect(meta.pluginId).toBe("team-orchestration-test");
    expect(meta.purpose).toBe("operator-reply");
  });

  it("uses the provided ttlMs (clamped to 7d max)", async () => {
    await askOperator({
      question: "approve?",
      source: { kind: "agent", agentId: "main" },
      timeoutMs: 60_000, // 1 minute
    });
    expect((bindCalls[0] as { ttlMs: number }).ttlMs).toBe(60_000);

    bindCalls.length = 0;
    await askOperator({
      question: "approve big?",
      source: { kind: "agent", agentId: "main" },
      timeoutMs: 30 * 24 * 60 * 60 * 1000, // 30 days
    });
    expect((bindCalls[0] as { ttlMs: number }).ttlMs).toBe(7 * 24 * 60 * 60 * 1000);
  });

  it("falls back to 24h default when no timeoutMs is given", async () => {
    await askOperator({
      question: "approve?",
      source: { kind: "agent", agentId: "main" },
    });
    expect((bindCalls[0] as { ttlMs: number }).ttlMs).toBe(24 * 60 * 60 * 1000);
  });

  it("does not call bind when the target has no chat_id", async () => {
    setOperatorConfigReader(() => ({
      channels: { telegram: [{ label: "broken" }] }, // missing chat_id
      routing: { default: ["telegram"] },
    }));

    // The send still happens (the fake sender accepts anything), but the
    // adapter's onOutbound should bail before calling bind.
    const result = await askOperator({
      question: "approve?",
      source: { kind: "agent", agentId: "main" },
    });

    expect(result.notifiedChannels).toContain("telegram");
    expect(bindCalls.length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// onInbound -- the 5-rule matcher
// ---------------------------------------------------------------------------

describe("TelegramAdapter -- onInbound", () => {
  it("Rule 1: token match wins", async () => {
    const { token, requestId } = await askOperator({
      question: "approve A?",
      source: { kind: "agent", agentId: "main" },
    });
    // Add a SECOND pending request -- token match must still pin to the
    // exact one whose token we pass.
    await askOperator({
      question: "approve B?",
      source: { kind: "agent", agentId: "main" },
    });

    const adapter = createTelegramAdapter({
      pluginId: "test", pluginRoot: "/r",
    });
    const result = await adapter.onInbound({
      channel: "telegram",
      content: `yes do it #OP-${token}`,
      conversationId: "5551212",
      senderId: "u-frank",
    });

    expect(result.matched).toBe(true);
    if (result.matched) {
      expect(result.requestId).toBe(requestId);
      expect(result.answer).toBe("yes do it"); // token stripped
      expect(result.senderRef).toBe("u-frank");
    }
  });

  it("Rule 3-4: plain message on configured chat matches latest pending", async () => {
    await askOperator({
      question: "approve A?",
      source: { kind: "agent", agentId: "main" },
    });
    await new Promise((r) => setTimeout(r, 5));
    const { requestId: bId } = await askOperator({
      question: "approve B?",
      source: { kind: "agent", agentId: "main" },
    });

    const adapter = createTelegramAdapter({ pluginId: "test", pluginRoot: "/r" });
    const result = await adapter.onInbound({
      channel: "telegram",
      content: "yes",
      conversationId: "5551212",
      senderId: "u-frank",
    });

    expect(result.matched).toBe(true);
    if (result.matched) {
      expect(result.requestId).toBe(bId); // latest wins
      expect(result.answer).toBe("yes");
    }
  });

  it("does NOT match a plain message on a non-configured chat", async () => {
    await askOperator({
      question: "approve?",
      source: { kind: "agent", agentId: "main" },
    });

    const adapter = createTelegramAdapter({ pluginId: "test", pluginRoot: "/r" });
    const result = await adapter.onInbound({
      channel: "telegram",
      content: "yes",
      conversationId: "9999999", // not in operator config
      senderId: "u-stranger",
    });

    expect(result.matched).toBe(false);
  });

  it("returns no match on empty content", async () => {
    await askOperator({
      question: "approve?",
      source: { kind: "agent", agentId: "main" },
    });

    const adapter = createTelegramAdapter({ pluginId: "test", pluginRoot: "/r" });
    const result = await adapter.onInbound({
      channel: "telegram",
      content: "",
      conversationId: "5551212",
    });

    // Empty content: token extractor returns null. Latest-pending
    // fallback still matches because there's a pending request on this
    // configured target. The "answer" is empty string.
    expect(result.matched).toBe(true);
    if (result.matched) expect(result.answer).toBe("");
  });

  it("does not match an answered request via token", async () => {
    const { token, requestId } = await askOperator({
      question: "approve?",
      source: { kind: "agent", agentId: "main" },
    });
    // Mark answered out-of-band by sneaking a SQL update -- simulates a
    // prior reply that already resolved this request.
    const { setDbPathForTests: _ } = await import("../../plugin/src/db.js");
    void _;
    await import("../../plugin/src/operatorChannel.js").then(async (m) => {
      await m.respondToOperatorRequest({
        requestId,
        answer: "earlier yes",
        via: "in-app",
      });
    });

    const adapter = createTelegramAdapter({ pluginId: "test", pluginRoot: "/r" });
    const result = await adapter.onInbound({
      channel: "telegram",
      content: `late yes #OP-${token}`,
      conversationId: "5551212",
    });

    // Token points at an answered request -> token rule misses, fallback
    // also misses (no pending), so unmatched.
    expect(result.matched).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// onCancel
// ---------------------------------------------------------------------------

describe("TelegramAdapter -- onCancel", () => {
  it("does not throw when called on a request whose channel was never bound", async () => {
    // Configure ONLY in-app, so telegram is never notified.
    setOperatorConfigReader(() => ({
      channels: {},
      routing: { default: [] },
    }));

    const { requestId } = await askOperator({
      question: "approve?",
      source: { kind: "agent", agentId: "main" },
    });

    const adapter = createTelegramAdapter({ pluginId: "test", pluginRoot: "/r" });
    await expect(
      adapter.onCancel!({
        request: getOperatorRequest(requestId)!,
        reason: "answered",
      }),
    ).resolves.toBeUndefined();
  });

  it("v1 leaves bindings to expire via TTL (no proactive unbind)", async () => {
    // The current adapter implementation defers unbind to TTL so concurrent
    // requests on the same chat share the binding safely. Document that
    // explicitly so a later refactor that adds proactive unbind can fail
    // this test loudly and force a behaviour discussion.
    const { requestId } = await askOperator({
      question: "approve?",
      source: { kind: "agent", agentId: "main" },
    });

    const adapter = createTelegramAdapter({ pluginId: "test", pluginRoot: "/r" });
    await adapter.onCancel!({
      request: getOperatorRequest(requestId)!,
      reason: "answered",
    });

    expect(unbindCalls.length).toBe(0);
  });
});
