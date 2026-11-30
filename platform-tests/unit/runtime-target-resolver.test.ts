/**
 * Unit tests — runtime targetResolver.
 *
 * Covers the four AskHumanTarget kinds:
 *
 *   { kind: "session" }   → Pattern A (sessionKey is the mediator)
 *   { kind: "channel" }   → Pattern A iff there's an active binding;
 *                            otherwise no_session_for_channel
 *   { kind: "operator" }  → Contacts directory lookup (primary
 *                            operator), then channel-row walk
 *   { kind: "contact" }   → Contacts directory by id
 *
 * The resolver consults `resolveConversationBindingRecord` from the
 * Player One plugin-sdk; we mock it via vitest's vi.mock so the tests
 * run with no live runtime. The contacts paths exercise the actual
 * SQLite-backed contacts module against a temp DB so the channel-row
 * walk + urgency filter are real.
 */

import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// Mock the Player One conversation-runtime adapter so the resolver's
// binding lookup is deterministic. vi.hoisted lets the mock factory
// access a top-level variable we can reassign per test.
const bindingMock = vi.hoisted(() => ({
  // Declares the conversation ref the resolver is called with, so a per-test
  // implementation can read it instead of taking an implicit any.
  resolveConversationBindingRecord: vi.fn(
    (_conversation: { channel?: string; accountId?: string; conversationId?: string }) => null as unknown,
  ),
}));

// The moved resolver imports the bindings module directly (THE FLIP); a
// seam-specifier mock would be inert against it.
vi.mock("../../runtime/src/bindings/records.js", () => ({
  resolveConversationBindingRecord: bindingMock.resolveConversationBindingRecord,
}));

import {
  DEFAULT_CONTACTS_WORKSPACE_ID,
  addChannel,
  createContact,
  reorderChannels,
} from "../../runtime/src/flowdown/runtime/contacts.js";
import { resolveAskTarget } from "../../runtime/src/gateway/player-one-registrations/runtime/targetResolver.js";
import {
  setOrchestrationDbPathForTests as setDbPathForTests,
  closeOrchestrationDb as closeDb,
  getOrchestrationDb,
} from "../../runtime/src/player-one-db/orchestration-store.js";

/** Seed legacy pre-N-05 `urgencies`/`priority` columns directly in SQLite (as on existing instances like mai). */
function setLegacyChannelRouting(channelId: string, urgencies: string[], priority: number): void {
  getOrchestrationDb()
    .prepare("UPDATE contact_channels SET urgencies = ?, priority = ? WHERE id = ?")
    .run(JSON.stringify(urgencies), priority, channelId);
}

let tmpDb: string;

beforeEach(() => {
  const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "v4-resolver-"));
  tmpDb = nodePath.join(dir, "test.db");
  setDbPathForTests(tmpDb);
  bindingMock.resolveConversationBindingRecord.mockReset();
  bindingMock.resolveConversationBindingRecord.mockReturnValue(null);
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  try {
    nodeFs.rmSync(nodePath.dirname(tmpDb), { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

// The resolver's first arg is the plugin api; only the binding lookup
// is consulted, so a stub object is fine.
const stubApi: any = { logger: { warn() {}, info() {} } };

// Convenience: build a fake "active" SessionBindingRecord.
function activeBinding(sessionKey = "agent:main:telegram:1234"): unknown {
  return {
    bindingId: "b1",
    targetSessionKey: sessionKey,
    targetKind: "session",
    conversation: { channel: "telegram", accountId: "", conversationId: "1234" },
    status: "active",
    boundAt: Date.now(),
  };
}

describe("targetResolver — kind: 'session'", () => {
  it("returns Pattern A with the sessionKey echoed as mediator", async () => {
    const res = await resolveAskTarget(stubApi, {
      kind: "session",
      sessionKey: "agent:main:tg:42",
    });
    expect(res).toMatchObject({
      ok: true,
      pattern: "A",
      mediatorSessionKey: "agent:main:tg:42",
      resolved: { channel: "session", address: "agent:main:tg:42" },
    });
  });

  it("rejects an empty sessionKey", async () => {
    const res = await resolveAskTarget(stubApi, { kind: "session", sessionKey: "" });
    expect(res).toMatchObject({ ok: false, code: "missing_field" });
  });
});

describe("targetResolver — kind: 'channel'", () => {
  it("returns Pattern A when there's an active binding for (channel, to, account)", async () => {
    bindingMock.resolveConversationBindingRecord.mockReturnValue(activeBinding("agent:main:tg:1234"));
    const res = await resolveAskTarget(stubApi, {
      kind: "channel",
      channel: "telegram",
      to: "1234",
      account: "bot_1",
    });
    expect(res).toMatchObject({
      ok: true,
      pattern: "A",
      mediatorSessionKey: "agent:main:tg:1234",
      resolved: { channel: "telegram", accountId: "bot_1", address: "1234" },
    });
    expect(bindingMock.resolveConversationBindingRecord).toHaveBeenCalledWith({
      channel: "telegram",
      accountId: "bot_1",
      conversationId: "1234",
    });
  });

  it("falls through to spawn_fresh when there's no active binding", async () => {
    bindingMock.resolveConversationBindingRecord.mockReturnValue(null);
    const res = await resolveAskTarget(stubApi, {
      kind: "channel",
      channel: "telegram",
      to: "1234",
    });
    expect(res).toMatchObject({
      ok: true,
      pattern: "spawn_fresh",
      resolved: { channel: "telegram", address: "1234" },
    });
  });

  it("treats non-active bindings (status='ended') as spawn_fresh", async () => {
    bindingMock.resolveConversationBindingRecord.mockReturnValue({
      ...(activeBinding() as Record<string, unknown>),
      status: "ended",
    });
    const res = await resolveAskTarget(stubApi, {
      kind: "channel",
      channel: "telegram",
      to: "1234",
    });
    expect(res).toMatchObject({ ok: true, pattern: "spawn_fresh" });
  });

  it("missing channel or to is a missing_field error", async () => {
    expect(await resolveAskTarget(stubApi, { kind: "channel", channel: "" as string, to: "x" } as any)).toMatchObject({
      ok: false,
      code: "missing_field",
    });
    expect(await resolveAskTarget(stubApi, { kind: "channel", channel: "telegram", to: "" } as any)).toMatchObject({
      ok: false,
      code: "missing_field",
    });
  });
});

describe("targetResolver — kind: 'operator'", () => {
  // 2026-05-17: workspace scoping removed from contacts. The
  // "requires workspaceId" check no longer applies -- omitting
  // workspaceId now falls through to spawn_fresh (same as having a
  // workspaceId but no primary operator). workspaceId is accepted-
  // and-ignored for back-compat.
  it("falls through to spawn_fresh when workspaceId is omitted and no primary operator exists", async () => {
    const res = await resolveAskTarget(stubApi, { kind: "operator" });
    expect(res).toMatchObject({ ok: true, pattern: "spawn_fresh" });
  });

  it("falls through to spawn_fresh when no primary operator contact exists", async () => {
    const res = await resolveAskTarget(
      stubApi,
      { kind: "operator" },
      {
        workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID,
      },
    );
    // No primary operator → spawn-fresh with no resolved destination;
    // the spawned subagent works from goal+schema alone.
    expect(res).toMatchObject({ ok: true, pattern: "spawn_fresh" });
    if (res.ok && res.pattern === "spawn_fresh") {
      expect(res.resolved).toBeUndefined();
    }
  });

  it("resolves to Pattern A via the primary operator's channel row", async () => {
    const operator = createContact({
      workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID,
      displayName: "Frank",
      kind: "operator",
      isPrimary: true,
    });
    addChannel({
      contactId: operator.id,
      channel: "telegram",
      address: "1234",
      account: "bot_1",
      urgencies: [],
      priority: 10,
    });
    bindingMock.resolveConversationBindingRecord.mockReturnValue(activeBinding("agent:main:tg:1234"));

    const res = await resolveAskTarget(
      stubApi,
      { kind: "operator" },
      {
        workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID,
        urgency: "normal",
      },
    );
    expect(res).toMatchObject({
      ok: true,
      pattern: "A",
      mediatorSessionKey: "agent:main:tg:1234",
      resolved: {
        channel: "telegram",
        accountId: "bot_1",
        address: "1234",
        displayName: "Frank",
        contactKind: "operator",
      },
    });
  });

  it("filters by urgency and walks eligible rows in priority order until N-07 replaces it (P2-3)", async () => {
    const operator = createContact({
      workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID,
      displayName: "Frank",
      kind: "operator",
      isPrimary: true,
    });
    // Telegram is higher priority but restricted to critical only (pre-N-05 DB row);
    // email has lower priority but accepts all urgencies (empty array).
    const tg = addChannel({
      contactId: operator.id,
      channel: "telegram",
      address: "1234",
    });
    setLegacyChannelRouting(tg.id, ["critical"], 10);
    const email = addChannel({
      contactId: operator.id,
      channel: "email",
      address: "frank@example.com",
    });
    setLegacyChannelRouting(email.id, [], 5);
    bindingMock.resolveConversationBindingRecord.mockImplementation((ref) => {
      if (ref.channel === "email") return activeBinding("agent:main:email:frank");
      return null;
    });

    const res = await resolveAskTarget(
      stubApi,
      { kind: "operator" },
      {
        workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID,
        urgency: "normal",
      },
    );
    expect(res).toMatchObject({
      ok: true,
      pattern: "A",
      mediatorSessionKey: "agent:main:email:frank",
      resolved: { channel: "email", address: "frank@example.com" },
    });

    // At critical urgency with no active sessions, telegram (priority 10) is chosen over email.
    bindingMock.resolveConversationBindingRecord.mockReturnValue(null);
    const critRes = await resolveAskTarget(
      stubApi,
      { kind: "operator" },
      {
        workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID,
        urgency: "critical",
      },
    );
    expect(critRes).toMatchObject({
      ok: true,
      pattern: "spawn_fresh",
      resolved: { channel: "telegram", address: "1234" },
    });
  });

  it("preserves mai day-one flow ask parity at fyi: falls back to Telegram, not WhatsApp (P2-3)", async () => {
    const operator = createContact({
      workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID,
      displayName: "Frank",
      kind: "operator",
      isPrimary: true,
    });
    // Mirrors mai's four pre-existing SQLite rows: WhatsApp (prio 4, normal/critical),
    // two email rows (prio 3/2, normal/critical and normal), Telegram (prio 1, all urgencies).
    const wa = addChannel({
      contactId: operator.id,
      channel: "whatsapp",
      address: "+15550100001",
    });
    setLegacyChannelRouting(wa.id, ["normal", "critical"], 4);
    const em1 = addChannel({
      contactId: operator.id,
      channel: "email",
      address: "operator-primary@example.com",
    });
    setLegacyChannelRouting(em1.id, ["normal", "critical"], 3);
    const em2 = addChannel({
      contactId: operator.id,
      channel: "email",
      address: "operator-secondary@example.com",
    });
    setLegacyChannelRouting(em2.id, ["normal"], 2);
    const tg = addChannel({
      contactId: operator.id,
      channel: "telegram",
      address: "100000001",
      account: "acct_tg_main",
    });
    setLegacyChannelRouting(tg.id, [], 1);
    bindingMock.resolveConversationBindingRecord.mockReturnValue(null);

    const res = await resolveAskTarget(
      stubApi,
      { kind: "operator" },
      {
        workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID,
        urgency: "fyi",
      },
    );
    expect(res).toMatchObject({
      ok: true,
      pattern: "spawn_fresh",
      resolved: {
        channel: "telegram",
        accountId: "acct_tg_main",
        address: "100000001",
      },
    });
  });

  it("falls through to spawn_fresh when no row has a live session, carrying the highest-priority eligible row as context", async () => {
    const operator = createContact({
      workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID,
      displayName: "Frank",
      kind: "operator",
      isPrimary: true,
    });
    addChannel({ contactId: operator.id, channel: "telegram", address: "1234", priority: 5 });
    bindingMock.resolveConversationBindingRecord.mockReturnValue(null);

    const res = await resolveAskTarget(
      stubApi,
      { kind: "operator" },
      {
        workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID,
        urgency: "normal",
      },
    );
    expect(res).toMatchObject({
      ok: true,
      pattern: "spawn_fresh",
      resolved: {
        channel: "telegram",
        address: "1234",
        displayName: "Frank",
        contactKind: "operator",
      },
    });
  });

  it("auto-mint (address='new') rows skip the Pattern A walk and resolve to spawn_fresh when highest priority", async () => {
    const operator = createContact({
      workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID,
      displayName: "Frank",
      kind: "operator",
      isPrimary: true,
    });
    // notifyVia must reference another row; create a dummy telegram row for it.
    const dummy = addChannel({
      contactId: operator.id,
      channel: "telegram",
      address: "1234",
      priority: 1,
    });
    const web = addChannel({
      contactId: operator.id,
      channel: "web",
      address: "new",
      notifyVia: dummy.id,
      priority: 10,
    });
    reorderChannels(operator.id, [web.id, dummy.id]);
    // Neither row has a live session; auto-mint sits highest priority → it's the carried fallback destination.
    bindingMock.resolveConversationBindingRecord.mockReturnValue(null);

    const res = await resolveAskTarget(
      stubApi,
      { kind: "operator" },
      {
        workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID,
        urgency: "normal",
      },
    );
    expect(res).toMatchObject({
      ok: true,
      pattern: "spawn_fresh",
      resolved: { channel: "web", address: "new" },
    });
  });

  it("falls through to spawn_fresh with no destination when no row accepts the requested urgency", async () => {
    const operator = createContact({
      workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID,
      displayName: "Frank",
      kind: "operator",
      isPrimary: true,
    });
    const tg = addChannel({
      contactId: operator.id,
      channel: "telegram",
      address: "1234",
    });
    setLegacyChannelRouting(tg.id, ["critical"], 1);

    const res = await resolveAskTarget(
      stubApi,
      { kind: "operator" },
      {
        workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID,
        urgency: "fyi",
      },
    );
    expect(res).toMatchObject({ ok: true, pattern: "spawn_fresh" });
    if (res.ok && res.pattern === "spawn_fresh") {
      expect(res.resolved).toBeUndefined();
    }
  });
});

describe("targetResolver — kind: 'contact'", () => {
  it("rejects when contact.id is missing", async () => {
    const res = await resolveAskTarget(stubApi, { kind: "contact", id: "" } as any);
    expect(res).toMatchObject({ ok: false, code: "missing_field" });
  });

  it("rejects when contact id doesn't exist in the directory", async () => {
    const res = await resolveAskTarget(stubApi, { kind: "contact", id: "contact_missing" });
    expect(res).toMatchObject({ ok: false, code: "invalid_target" });
  });

  it("resolves to Pattern A through the named contact's best channel row", async () => {
    const alice = createContact({
      workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID,
      displayName: "Alice",
      kind: "customer",
    });
    addChannel({
      contactId: alice.id,
      channel: "email",
      address: "alice@example.com",
      priority: 5,
    });
    bindingMock.resolveConversationBindingRecord.mockReturnValue(activeBinding("agent:main:email:alice"));

    const res = await resolveAskTarget(stubApi, { kind: "contact", id: alice.id });
    expect(res).toMatchObject({
      ok: true,
      pattern: "A",
      mediatorSessionKey: "agent:main:email:alice",
      resolved: { displayName: "Alice", contactKind: "customer" },
    });
  });
});

describe("targetResolver — invalid input", () => {
  it("returns invalid_target for unknown kind", async () => {
    const res = await resolveAskTarget(stubApi, { kind: "nonsense" } as any);
    expect(res).toMatchObject({ ok: false, code: "invalid_target" });
  });
});
