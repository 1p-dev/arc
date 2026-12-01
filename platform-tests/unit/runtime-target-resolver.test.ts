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
  clearNotificationChannelsForTests,
  createContactMode,
  switchContactMode,
  updateContactMode,
} from "../../runtime/src/notifications/index.js";
import {
  setOrchestrationDbPathForTests as setDbPathForTests,
  closeOrchestrationDb as closeDb,
} from "../../runtime/src/player-one-db/orchestration-store.js";

let tmpDb: string;

beforeEach(() => {
  const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "v4-resolver-"));
  tmpDb = nodePath.join(dir, "test.db");
  setDbPathForTests(tmpDb);
  clearNotificationChannelsForTests();
  bindingMock.resolveConversationBindingRecord.mockReset();
  bindingMock.resolveConversationBindingRecord.mockReturnValue(null);
});

afterEach(() => {
  clearNotificationChannelsForTests();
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

  it("resolves to Pattern A via the primary operator's verified channel row", async () => {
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
      verified: true,
      verifiedBy: "operator",
    });
    switchContactMode({ contactId: operator.id, modeId: "work" });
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

  it("ignores unverified or agent-added rows on the primary operator card (#680 P1-1)", async () => {
    const operator = createContact({
      workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID,
      displayName: "Frank",
      kind: "operator",
      isPrimary: true,
    });
    addChannel({
      contactId: operator.id,
      channel: "whatsapp",
      address: "+15550100001",
      verified: false,
    });
    addChannel({
      contactId: operator.id,
      channel: "email",
      address: "unvouched@example.com",
      verified: true,
      verifiedBy: "agent",
    });
    addChannel({
      contactId: operator.id,
      channel: "email",
      address: "null-verifier@example.com",
      verified: true,
      verifiedBy: null,
    });
    // Work mode routes Urgent to `["*"]` and Normal to `["in-app", "push", "*"]`,
    // so any leak past the operator-vouched filter would surface here (kills M1 & M2).
    switchContactMode({ contactId: operator.id, modeId: "work" });

    for (const urgency of ["urgent", "normal"] as const) {
      const res = await resolveAskTarget(
        stubApi,
        { kind: "operator" },
        { workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID, urgency },
      );
      expect(res).toMatchObject({ ok: true, pattern: "spawn_fresh" });
      if (res.ok && res.pattern === "spawn_fresh") {
        expect(res.resolved).toBeUndefined();
      }
    }
  });

  it("routes operator asks via active contact mode rules rather than per-row urgencies/priority (N-07)", async () => {
    const operator = createContact({
      workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID,
      displayName: "Frank",
      kind: "operator",
      isPrimary: true,
    });
    // Per-row urgencies/priority are retired; the active mode governs routing.
    addChannel({
      contactId: operator.id,
      channel: "telegram",
      address: "1234",
      urgencies: ["fyi"],
      priority: 1,
      verified: true,
      verifiedBy: "operator",
    });
    addChannel({
      contactId: operator.id,
      channel: "email",
      address: "frank@example.com",
      urgencies: ["critical"],
      priority: 99,
      verified: true,
      verifiedBy: "operator",
    });
    const { mode } = createContactMode({
      contactId: operator.id,
      name: "Mode Routed",
      routing: {
        urgent: { channels: ["telegram"], strategy: "all-at-once" },
        normal: { channels: ["email"], strategy: "all-at-once" },
        low: { channels: [], strategy: "all-at-once" },
      },
    });
    switchContactMode({ contactId: operator.id, modeId: mode.id });

    bindingMock.resolveConversationBindingRecord.mockImplementation((ref) => {
      if (ref.channel === "email") return activeBinding("agent:main:email:frank");
      return null;
    });

    const res = await resolveAskTarget(
      stubApi,
      { kind: "operator" },
      { workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID, urgency: "normal" },
    );
    expect(res).toMatchObject({
      ok: true,
      pattern: "A",
      mediatorSessionKey: "agent:main:email:frank",
      resolved: { channel: "email", address: "frank@example.com" },
    });

    bindingMock.resolveConversationBindingRecord.mockReturnValue(null);
    const critRes = await resolveAskTarget(
      stubApi,
      { kind: "operator" },
      { workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID, urgency: "critical" },
    );
    expect(critRes).toMatchObject({
      ok: true,
      pattern: "spawn_fresh",
      resolved: { channel: "telegram", address: "1234" },
    });

    // Mode's low rule has no channels -> no resolved destination.
    const lowRes = await resolveAskTarget(
      stubApi,
      { kind: "operator" },
      { workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID, urgency: "fyi" },
    );
    expect(lowRes).toMatchObject({ ok: true, pattern: "spawn_fresh" });
    if (lowRes.ok && lowRes.pattern === "spawn_fresh") {
      expect(lowRes.resolved).toBeUndefined();
    }
  });

  it("preserves mai day-one flow ask parity at fyi: routes to Telegram via Current mode, not unverified WhatsApp", async () => {
    const operator = createContact({
      workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID,
      displayName: "Frank",
      kind: "operator",
      isPrimary: true,
    });
    // Mirrors mai's card after N-05 migration: unverified WhatsApp stays excluded,
    // operator-vouched Telegram + email exist, and Current mode routes fyi -> telegram.
    addChannel({
      contactId: operator.id,
      channel: "whatsapp",
      address: "+15550100001",
      verified: false,
    });
    addChannel({
      contactId: operator.id,
      channel: "email",
      address: "operator-primary@example.com",
      verified: true,
      verifiedBy: "operator",
    });
    addChannel({
      contactId: operator.id,
      channel: "telegram",
      address: "100000001",
      account: "acct_tg_main",
      verified: true,
      verifiedBy: "operator",
    });
    updateContactMode({
      contactId: operator.id,
      modeId: "current",
      routing: {
        urgent: { channels: ["telegram", "email", "in-app"], strategy: "all-at-once" },
        normal: { channels: ["telegram", "in-app"], strategy: "all-at-once" },
        low: { channels: ["telegram", "in-app"], strategy: "all-at-once" },
      },
    });
    switchContactMode({ contactId: operator.id, modeId: "current" });
    bindingMock.resolveConversationBindingRecord.mockReturnValue(null);

    const res = await resolveAskTarget(
      stubApi,
      { kind: "operator" },
      { workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID, urgency: "fyi" },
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

  it("falls through to spawn_fresh when no row has a live session, carrying the first eligible row as context", async () => {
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
      verified: true,
      verifiedBy: "operator",
    });
    switchContactMode({ contactId: operator.id, modeId: "work" });
    bindingMock.resolveConversationBindingRecord.mockReturnValue(null);

    const res = await resolveAskTarget(
      stubApi,
      { kind: "operator" },
      { workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID, urgency: "normal" },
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

  it("auto-mint (address='new') rows skip the Pattern A walk and resolve to spawn_fresh when first in card order", async () => {
    const operator = createContact({
      workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID,
      displayName: "Frank",
      kind: "operator",
      isPrimary: true,
    });
    const dummy = addChannel({
      contactId: operator.id,
      channel: "telegram",
      address: "1234",
      verified: true,
      verifiedBy: "operator",
    });
    const web = addChannel({
      contactId: operator.id,
      channel: "web",
      address: "new",
      notifyVia: dummy.id,
      verified: true,
      verifiedBy: "operator",
    });
    reorderChannels(operator.id, [web.id, dummy.id]);
    const { mode } = createContactMode({
      contactId: operator.id,
      name: "All Card Order",
      routing: {
        urgent: { channels: ["*"], strategy: "all-at-once" },
        normal: { channels: ["*"], strategy: "best-one" },
        low: { channels: ["*"], strategy: "best-one" },
      },
    });
    switchContactMode({ contactId: operator.id, modeId: mode.id });
    bindingMock.resolveConversationBindingRecord.mockReturnValue(null);

    const res = await resolveAskTarget(
      stubApi,
      { kind: "operator" },
      { workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID, urgency: "normal" },
    );
    expect(res).toMatchObject({
      ok: true,
      pattern: "spawn_fresh",
      resolved: { channel: "web", address: "new" },
    });
  });

  it("falls through to spawn_fresh with no destination when the active mode suppresses that level (e.g. Sleep)", async () => {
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
      verified: true,
      verifiedBy: "operator",
    });
    switchContactMode({ contactId: operator.id, modeId: "sleep" });

    const res = await resolveAskTarget(
      stubApi,
      { kind: "operator" },
      { workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID, urgency: "fyi" },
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

  it("walks a non-operator contact's card rows in card position order (default best-one), ignoring retired per-row urgencies/priority", async () => {
    const bob = createContact({
      workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID,
      displayName: "Bob",
      kind: "customer",
    });
    const first = addChannel({
      contactId: bob.id,
      channel: "email",
      address: "bob@example.com",
      urgencies: ["critical"],
      priority: 1,
    });
    const second = addChannel({
      contactId: bob.id,
      channel: "telegram",
      address: "9999",
      urgencies: ["fyi"],
      priority: 99,
    });
    reorderChannels(bob.id, [first.id, second.id]);
    bindingMock.resolveConversationBindingRecord.mockReturnValue(null);

    const res = await resolveAskTarget(stubApi, { kind: "contact", id: bob.id }, { urgency: "fyi" });
    expect(res).toMatchObject({
      ok: true,
      pattern: "spawn_fresh",
      resolved: { channel: "email", address: "bob@example.com" },
    });
  });
});

describe("targetResolver — invalid input", () => {
  it("returns invalid_target for unknown kind", async () => {
    const res = await resolveAskTarget(stubApi, { kind: "nonsense" } as any);
    expect(res).toMatchObject({ ok: false, code: "invalid_target" });
  });
});
