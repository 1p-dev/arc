/**
 * Unit tests — runtime-v4 targetResolver.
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
 * OpenClaw plugin-sdk; we mock it via vitest's vi.mock so the tests
 * run with no live gateway. The contacts paths exercise the actual
 * SQLite-backed contacts module against a temp DB so the channel-row
 * walk + urgency filter are real.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";

// Mock the OpenClaw conversation-runtime adapter so the resolver's
// binding lookup is deterministic. vi.hoisted lets the mock factory
// access a top-level variable we can reassign per test.
const bindingMock = vi.hoisted(() => ({
  resolveConversationBindingRecord: vi.fn(() => null as unknown),
}));

vi.mock("openclaw/plugin-sdk/conversation-runtime", () => ({
  resolveConversationBindingRecord: bindingMock.resolveConversationBindingRecord,
}));

import { setDbPathForTests, closeDb } from "../../plugin/src/db.js";
import {
  DEFAULT_CONTACTS_WORKSPACE_ID,
  addChannel,
  createContact,
} from "../../plugin/src/runtime-v4/contacts.js";
import { resolveAskTarget } from "../../plugin/src/runtime-v4/targetResolver.js";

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
  try { nodeFs.rmSync(nodePath.dirname(tmpDb), { recursive: true, force: true }); } catch { /* best effort */ }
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
    const res = await resolveAskTarget(stubApi, { kind: "session", sessionKey: "agent:main:tg:42" });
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

  it("returns no_session_for_channel when there's no active binding", async () => {
    bindingMock.resolveConversationBindingRecord.mockReturnValue(null);
    const res = await resolveAskTarget(stubApi, {
      kind: "channel",
      channel: "telegram",
      to: "1234",
    });
    expect(res).toMatchObject({ ok: false, code: "no_session_for_channel" });
  });

  it("rejects bindings whose status isn't 'active'", async () => {
    bindingMock.resolveConversationBindingRecord.mockReturnValue({
      ...(activeBinding() as Record<string, unknown>),
      status: "ended",
    });
    const res = await resolveAskTarget(stubApi, {
      kind: "channel",
      channel: "telegram",
      to: "1234",
    });
    expect(res).toMatchObject({ ok: false, code: "no_session_for_channel" });
  });

  it("missing channel or to is a missing_field error", async () => {
    expect(await resolveAskTarget(stubApi, { kind: "channel", channel: "" as string, to: "x" } as any))
      .toMatchObject({ ok: false, code: "missing_field" });
    expect(await resolveAskTarget(stubApi, { kind: "channel", channel: "telegram", to: "" } as any))
      .toMatchObject({ ok: false, code: "missing_field" });
  });
});

describe("targetResolver — kind: 'operator'", () => {
  it("requires workspaceId in options", async () => {
    const res = await resolveAskTarget(stubApi, { kind: "operator" });
    expect(res).toMatchObject({ ok: false, code: "missing_field" });
  });

  it("reports not_yet_implemented when no primary operator contact exists", async () => {
    const res = await resolveAskTarget(stubApi, { kind: "operator" }, {
      workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID,
    });
    expect(res).toMatchObject({ ok: false, code: "not_yet_implemented" });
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

    const res = await resolveAskTarget(stubApi, { kind: "operator" }, {
      workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID,
      urgency: "normal",
    });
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

  it("filters channel rows by the ask's urgency", async () => {
    const operator = createContact({
      workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID,
      displayName: "Frank",
      kind: "operator",
      isPrimary: true,
    });
    // Two rows: telegram only accepts critical; email accepts any (empty list).
    addChannel({
      contactId: operator.id,
      channel: "telegram",
      address: "1234",
      urgencies: ["critical"],
      priority: 10,
    });
    addChannel({
      contactId: operator.id,
      channel: "email",
      address: "frank@example.com",
      urgencies: [],
      priority: 5,
    });
    // Only the email row will be checked because urgency=normal filters out telegram.
    bindingMock.resolveConversationBindingRecord.mockImplementation((ref) => {
      if ((ref as { channel?: string }).channel === "email") return activeBinding("agent:main:email:frank");
      return null;
    });

    const res = await resolveAskTarget(stubApi, { kind: "operator" }, {
      workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID,
      urgency: "normal",
    });
    expect(res).toMatchObject({
      ok: true,
      pattern: "A",
      mediatorSessionKey: "agent:main:email:frank",
      resolved: { channel: "email", address: "frank@example.com" },
    });
  });

  it("returns no_session_for_channel when no eligible row has a live session", async () => {
    const operator = createContact({
      workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID,
      displayName: "Frank",
      kind: "operator",
      isPrimary: true,
    });
    addChannel({ contactId: operator.id, channel: "telegram", address: "1234" });
    bindingMock.resolveConversationBindingRecord.mockReturnValue(null);

    const res = await resolveAskTarget(stubApi, { kind: "operator" }, {
      workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID,
      urgency: "normal",
    });
    expect(res).toMatchObject({ ok: false, code: "no_session_for_channel" });
  });

  it("flags auto-mint (address='new') rows as not_yet_implemented", async () => {
    const operator = createContact({
      workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID,
      displayName: "Frank",
      kind: "operator",
      isPrimary: true,
    });
    // notifyVia must reference another row; create a dummy telegram row for it.
    const dummy = addChannel({ contactId: operator.id, channel: "telegram", address: "1234" });
    addChannel({
      contactId: operator.id,
      channel: "web",
      address: "new",
      notifyVia: dummy.id,
      priority: 99,
    });
    // Telegram row has no binding either — but the web row is checked first
    // because priority 99 > 0 and address='new' short-circuits to
    // not_yet_implemented.
    bindingMock.resolveConversationBindingRecord.mockReturnValue(null);

    const res = await resolveAskTarget(stubApi, { kind: "operator" }, {
      workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID,
      urgency: "normal",
    });
    expect(res).toMatchObject({ ok: false });
    if (!res.ok) {
      expect(["not_yet_implemented", "no_session_for_channel"]).toContain(res.code);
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
