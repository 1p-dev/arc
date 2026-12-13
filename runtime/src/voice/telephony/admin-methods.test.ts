import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { endVoiceSession, startVoiceSession } from "../sessions.js";
import {
  createPhoneLineCallsHandler,
  createPhoneLineListHandler,
  createPhoneLineRemoveHandler,
  createPhoneLinesPinClearHandler,
  createPhoneLinesPinSetHandler,
  createPhoneLinesPinStatusHandler,
  createPhoneLineTestHandler,
  createPhoneLineUpdateHandler,
  decodeCallsCursor,
  encodeCallsCursor,
  PHONE_CALLS_MAX_PAGE_SIZE,
  type PhoneCallSummary,
  type PhoneLineAdminDeps,
  registerPhoneLineAdminMethods,
} from "./admin-methods.js";
import {
  closePhoneLinesStore,
  endCallRecord,
  getPhoneLine,
  insertCall,
  insertPhoneLine,
  listCalls,
  listPhoneLines,
  type PhoneCallRecord,
  type PhoneLineRecord,
  setPhoneLinesDbPathForTests,
} from "./line-store.js";
import { updatePhoneLine } from "./lines.js";

let directory: string;

const OWNER = ["operator.admin"];
const WRITER = ["operator.write"];

const LIVE_SESSION_KEY = "agent:main:telephony:line_aaaaaaaaaaaa:direct:+447700900001";
const LIVE_CALL_ID = "vapi-live-1";

function line(overrides: Partial<PhoneLineRecord> = {}): PhoneLineRecord {
  return {
    lineId: "line_aaaaaaaaaaaa",
    agentId: "main",
    name: "front desk",
    provider: "vapi",
    mode: "brain",
    numbers: ["+442079460000"],
    operatorNumbers: ["+447700900000"],
    control: {
      url: "{{controlUrl}}",
      actions: { say: { type: "say", content: "{{message}}" }, end: { type: "end-call" } },
    },
    flushToken: "<flush />",
    apiKeyId: "ak_1",
    keyPrefix: "ek_abcdefghi",
    keyVaultItemId: "item-key",
    webhookSecretVaultItemId: "item-secret",
    legacyPlaintextSecret: false,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function call(overrides: Partial<PhoneCallRecord> & { id: string }): PhoneCallRecord {
  return {
    providerCallId: `vapi-${overrides.id}`,
    lineId: "line_aaaaaaaaaaaa",
    sessionKey: "agent:main:main",
    transport: "telephony",
    direction: "inbound",
    from: "+447700900001",
    to: "+442079460000",
    startedAt: 1_000,
    lastTurnAt: 1_000,
    ...overrides,
  };
}

const urls = (lineId: string) => ({
  modelUrl: "https://tenant.example.test/v1",
  webhookUrl: `https://tenant.example.test/webhooks/${lineId}`,
});

function callsOf(result: { payload?: Record<string, unknown> }): PhoneCallSummary[] {
  return (result.payload?.calls ?? []) as PhoneCallSummary[];
}

function drive(handler: ReturnType<typeof createPhoneLineListHandler>) {
  return async (params: Record<string, unknown> | undefined, scopes: string[] | undefined) => {
    const respond = vi.fn();
    await handler({ params, respond, client: scopes ? { connect: { scopes } } : null });
    const [ok, payload, error] = respond.mock.calls[0] as [boolean, unknown, { code: string; message: string }?];
    return { ok, payload: payload as Record<string, unknown> | undefined, error, respond };
  };
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "phone-lines-admin-"));
  setPhoneLinesDbPathForTests(join(directory, "phone-lines.db"));
  insertPhoneLine(line());
  insertPhoneLine(
    line({
      lineId: "line_bbbbbbbbbbbb",
      agentId: "second",
      name: undefined,
      keyPrefix: "ek_zzzzzzzzz",
      createdAt: 1_700_000_001_000,
    }),
  );
});

afterEach(() => {
  endVoiceSession({ sessionKey: LIVE_SESSION_KEY });
  closePhoneLinesStore();
  setPhoneLinesDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("the owner gate", () => {
  it("refuses every method to a writer and to an anonymous client, before touching anything", async () => {
    const removePhoneLine = vi.fn(async () => ({ removed: true }));
    const updatePhoneLineSpy = vi.fn();
    const handlers = [
      createPhoneLineListHandler({ phoneLineUrls: urls }),
      createPhoneLineCallsHandler({ phoneLineUrls: urls }),
      createPhoneLineUpdateHandler({ phoneLineUrls: urls, updatePhoneLine: updatePhoneLineSpy as never }),
      createPhoneLineTestHandler({ phoneLineUrls: urls }),
      createPhoneLineRemoveHandler({ phoneLineUrls: urls, removePhoneLine }),
    ];
    for (const handler of handlers) {
      for (const scopes of [WRITER, undefined]) {
        const { ok, error } = await drive(handler)({ lineId: "line_aaaaaaaaaaaa", confirm: true, name: "x" }, scopes);
        expect(ok).toBe(false);
        expect(error?.code).toBe("phone_line_owner_only");
      }
    }
    expect(removePhoneLine).not.toHaveBeenCalled();
    expect(updatePhoneLineSpy).not.toHaveBeenCalled();
  });
});

describe("phoneLine.list", () => {
  it("lists every line as the tool's list shows it, references and a masked prefix only", async () => {
    const { ok, payload } = await drive(createPhoneLineListHandler({ phoneLineUrls: urls }))({}, OWNER);
    expect(ok).toBe(true);
    const lines = payload?.lines as Array<Record<string, unknown>>;
    expect(lines.map((row) => row.lineId)).toEqual(["line_aaaaaaaaaaaa", "line_bbbbbbbbbbbb"]);
    expect(lines[0]).toEqual({
      lineId: "line_aaaaaaaaaaaa",
      agentId: "main",
      name: "front desk",
      provider: "vapi",
      mode: "brain",
      numbers: ["+442079460000"],
      operatorNumbers: ["+447700900000"],
      keyPrefix: "ek_abcdefghi…",
      status: "ready",
      keyRef: "vault:{item-key}",
      webhookSecretRef: "vault:{item-secret}",
      controlActions: ["say", "end"],
      control: {
        url: "{{controlUrl}}",
        actions: { say: { type: "say", content: "{{message}}" }, end: { type: "end-call" } },
      },
      flushToken: "<flush />",
      callerChats: "per-caller",
      bindings: [],
      modelUrl: "https://tenant.example.test/v1",
      webhookUrl: "https://tenant.example.test/webhooks/line_aaaaaaaaaaaa",
      createdAt: new Date(1_700_000_000_000).toISOString(),
    });
    // Nothing that names a secret's storage leaves: no api-keys row id, no vault item id on its own.
    const text = JSON.stringify(payload);
    expect(text).not.toContain("ak_1");
    expect(text).not.toContain('"item-key"');
    expect(text).not.toContain("apiKeyId");
  });

  it("marks a pre-vault line for re-registration and drops the URLs when the instance has no public address", async () => {
    insertPhoneLine(
      line({ lineId: "line_cccccccccccc", keyVaultItemId: undefined, webhookSecretVaultItemId: undefined }),
    );
    const { payload } = await drive(createPhoneLineListHandler({ phoneLineUrls: () => undefined }))({}, OWNER);
    const rows = payload?.lines as Array<Record<string, unknown>>;
    const legacy = rows.find((row) => row.lineId === "line_cccccccccccc");
    expect(legacy).toMatchObject({ status: "re-register" });
    expect(legacy).not.toHaveProperty("keyRef");
    expect(rows[0]).not.toHaveProperty("modelUrl");
  });
});

describe("listCalls (the store read behind phoneLine.calls)", () => {
  it("pages newest first on started_at then id, so a cursor neither skips nor repeats a row", () => {
    // Three calls in one millisecond, two around them, one on the other line.
    insertCall(call({ id: "call_a", startedAt: 100 }));
    insertCall(call({ id: "call_b", startedAt: 200 }));
    insertCall(call({ id: "call_c", startedAt: 200 }));
    insertCall(call({ id: "call_d", startedAt: 200 }));
    insertCall(call({ id: "call_e", startedAt: 300 }));
    insertCall(call({ id: "call_f", startedAt: 250, lineId: "line_bbbbbbbbbbbb" }));
    const all = listCalls({ limit: 10 }).map((row) => row.id);
    expect(all).toEqual(["call_e", "call_f", "call_d", "call_c", "call_b", "call_a"]);
    const seen: string[] = [];
    let before: { startedAt: number; id: string } | undefined;
    for (let page = 0; page < 10; page += 1) {
      const rows = listCalls({ limit: 2, before });
      if (rows.length === 0) {
        break;
      }
      seen.push(...rows.map((row) => row.id));
      const last = rows.at(-1)!;
      before = { startedAt: last.startedAt, id: last.id };
    }
    expect(seen).toEqual(all);
    expect(listCalls({ limit: 10, lineId: "line_bbbbbbbbbbbb" }).map((row) => row.id)).toEqual(["call_f"]);
  });
});

describe("phoneLine.calls", () => {
  it("hands back pages newest first with a cursor that continues exactly where the page stopped", async () => {
    for (let i = 0; i < 5; i += 1) {
      insertCall(call({ id: `call_${i}`, startedAt: 1_000 + (i % 2 === 0 ? 0 : 500), lastTurnAt: 1_000 }));
    }
    const handler = drive(createPhoneLineCallsHandler({ phoneLineUrls: urls }));
    const first = await handler({ limit: 2 }, OWNER);
    expect(first.ok).toBe(true);
    const firstCalls = callsOf(first);
    expect(firstCalls.map((row) => row.id)).toEqual(["call_3", "call_1"]);
    expect(first.payload?.pageSize).toBe(2);
    const cursor = first.payload?.nextCursor as string;
    expect(decodeCallsCursor(cursor)).toEqual({ startedAt: 1_500, id: "call_1" });

    const second = await handler({ limit: 2, cursor }, OWNER);
    const secondCalls = callsOf(second);
    expect(secondCalls.map((row) => row.id)).toEqual(["call_4", "call_2"]);
    const third = await handler({ limit: 2, cursor: second.payload?.nextCursor }, OWNER);
    expect(callsOf(third).map((row) => row.id)).toEqual(["call_0"]);
    expect(third.payload).not.toHaveProperty("nextCursor");
  });

  it("caps the page size, defaults it, filters by line and refuses a cursor it never handed out", async () => {
    insertCall(call({ id: "call_a" }));
    insertCall(call({ id: "call_b", lineId: "line_bbbbbbbbbbbb" }));
    const handler = drive(createPhoneLineCallsHandler({ phoneLineUrls: urls }));
    expect((await handler({ limit: 10_000 }, OWNER)).payload?.pageSize).toBe(PHONE_CALLS_MAX_PAGE_SIZE);
    expect((await handler({}, OWNER)).payload?.pageSize).toBe(50);
    expect((await handler({ limit: "many" }, OWNER)).payload?.pageSize).toBe(50);
    const filtered = await handler({ lineId: "line_bbbbbbbbbbbb" }, OWNER);
    expect(callsOf(filtered).map((row) => row.id)).toEqual(["call_b"]);
    const bad = await handler({ cursor: "not-a-cursor" }, OWNER);
    expect(bad.ok).toBe(false);
    expect(bad.error?.code).toBe("phone_line_bad_cursor");
    const empty = await handler({ cursor: "" }, OWNER);
    expect(empty.ok).toBe(true);
  });

  it("describes each call: the line's name, the numbers, the duration, the outcome and provider reason as stored, the chat, and whether it is live", async () => {
    insertCall(
      call({
        id: "call_live",
        providerCallId: LIVE_CALL_ID,
        sessionKey: LIVE_SESSION_KEY,
        startedAt: 5_000,
        lastTurnAt: 6_000,
      }),
    );
    insertCall(call({ id: "call_gone", providerCallId: "vapi-gone", startedAt: 4_000, lastTurnAt: 4_500 }));
    insertCall(
      call({
        id: "call_done",
        providerCallId: "vapi-done",
        direction: "outbound",
        from: "+442079460000",
        to: "+447700900002",
        startedAt: 1_000,
        lastTurnAt: 2_000,
      }),
    );
    endCallRecord({ providerCallId: "vapi-done" }, "operator-hung-up", 61_000);
    insertCall(call({ id: "call_webhook", providerCallId: "vapi-webhook", startedAt: 500, lastTurnAt: 600 }));
    endCallRecord({ providerCallId: "vapi-webhook" }, "idle", 900, "silence-timed-out");
    insertCall(
      call({ id: "call_prepared", providerCallId: undefined, callToken: "ct_secret", startedAt: 100, lastTurnAt: 100 }),
    );
    endCallRecord({ callToken: "ct_secret" }, "unanswered", 200);
    startVoiceSession({
      agentId: "main",
      sessionKey: LIVE_SESSION_KEY,
      callId: LIVE_CALL_ID,
      transport: "telephony",
      metadata: { lineId: "line_aaaaaaaaaaaa", direction: "inbound", provider: "vapi" },
    });

    const handler = drive(createPhoneLineCallsHandler({ phoneLineUrls: urls }));
    const { payload } = await handler({}, OWNER);
    const calls = callsOf({ payload });
    expect(calls.map((row) => row.id)).toEqual([
      "call_live",
      "call_gone",
      "call_done",
      "call_webhook",
      "call_prepared",
    ]);
    expect(calls[0]).toEqual({
      id: "call_live",
      providerCallId: LIVE_CALL_ID,
      lineId: "line_aaaaaaaaaaaa",
      lineName: "front desk",
      agentId: "main",
      direction: "inbound",
      from: "+447700900001",
      to: "+442079460000",
      startedAt: 5_000,
      lastTurnAt: 6_000,
      sessionKey: LIVE_SESSION_KEY,
      live: true,
    });
    // Open in the table, but nothing in the registry: not live.
    expect(calls[1]).toMatchObject({ id: "call_gone", live: false });
    expect(calls[1]).not.toHaveProperty("endedAt");
    expect(calls[2]).toMatchObject({
      id: "call_done",
      direction: "outbound",
      to: "+447700900002",
      endedAt: 61_000,
      durationMs: 60_000,
      outcome: "operator-hung-up",
      live: false,
    });
    expect(calls[2]).not.toHaveProperty("providerReason");
    // The row carries the resolved outcome and the provider's reason, the ended entry's own facts, untouched.
    expect(calls[3]).toMatchObject({ outcome: "idle", providerReason: "silence-timed-out", durationMs: 400 });
    expect(calls[4]).toMatchObject({ outcome: "unanswered" });
    expect(calls[4]).not.toHaveProperty("providerReason");
    // The prepare token is a routing identifier; it stays in the store.
    expect(JSON.stringify(payload)).not.toContain("ct_secret");

    endVoiceSession({ sessionKey: LIVE_SESSION_KEY });
    const after = await handler({}, OWNER);
    expect(callsOf(after)[0]).toMatchObject({ id: "call_live", live: false });
  });

  it("round-trips its cursor", () => {
    const cursor = { startedAt: 1_725_000_000_000, id: "call_0123abcd" };
    expect(decodeCallsCursor(encodeCallsCursor(cursor))).toEqual(cursor);
    expect(decodeCallsCursor(undefined)).toBeUndefined();
    expect(decodeCallsCursor(Buffer.from('{"s":"x","i":1}').toString("base64url"))).toBeUndefined();
  });
});

describe("phoneLine.update", () => {
  const handler = () => drive(createPhoneLineUpdateHandler({ phoneLineUrls: urls, updatePhoneLine }));

  it("changes the settings in place through the same validation as the tool, and answers a receipt without secrets", async () => {
    const { ok, payload } = await handler()(
      {
        lineId: "line_aaaaaaaaaaaa",
        name: "reception",
        numbers: ["+44 20 7946 0001"],
        callerChats: "per-call",
        bindings: [{ number: "+442079460123", chat: "main" }],
        flushToken: null,
      },
      OWNER,
    );
    expect(ok).toBe(true);
    expect(payload?.changed).toEqual(["name", "numbers", "flushToken", "callerChats", "bindings"]);
    expect(payload?.line).toMatchObject({
      name: "reception",
      numbers: ["+442079460001"],
      callerChats: "per-call",
      bindings: [{ number: "+442079460123", chat: "main" }],
      keyPrefix: "ek_abcdefghi…",
      keyRef: "vault:{item-key}",
    });
    expect(payload?.line).not.toHaveProperty("flushToken");
    expect(typeof payload?.fixed).toBe("string");
    expect(getPhoneLine("line_aaaaaaaaaaaa")).toMatchObject({
      name: "reception",
      callerChats: "per-call",
      apiKeyId: "ak_1",
    });
  });

  it("refuses what the tool refuses, in the runtime's words", async () => {
    const badNumber = await handler()({ lineId: "line_aaaaaaaaaaaa", numbers: ["0207 946 0000"] }, OWNER);
    expect(badNumber.ok).toBe(false);
    expect(badNumber.error?.code).toBe("phone_line_invalid");
    expect(badNumber.error?.message).toContain("not a telephone number");
    const foreignChat = await handler()(
      { lineId: "line_aaaaaaaaaaaa", bindings: [{ number: "+442079460123", chat: "agent:second:main" }] },
      OWNER,
    );
    expect(foreignChat.error?.message).toContain('not one of agent "main"\'s chats');
    const badPolicy = await handler()({ lineId: "line_aaaaaaaaaaaa", callerChats: "always" }, OWNER);
    expect(badPolicy.error?.message).toContain("callerChats must be one of");
    const badControl = await handler()({ lineId: "line_aaaaaaaaaaaa", control: { actions: "no" } }, OWNER);
    expect(badControl.error?.message).toContain("control must be");
    expect(getPhoneLine("line_aaaaaaaaaaaa")).toMatchObject({ numbers: ["+442079460000"], name: "front desk" });
  });

  it("needs a line and at least one field, and clears name and control with null or an empty string", async () => {
    const missing = await handler()({ name: "x" }, OWNER);
    expect(missing.error?.code).toBe("phone_line_missing_line");
    const unknown = await handler()({ lineId: "line_nope", name: "x" }, OWNER);
    expect(unknown.error?.code).toBe("phone_line_not_found");
    const nothing = await handler()({ lineId: "line_aaaaaaaaaaaa" }, OWNER);
    expect(nothing.error?.code).toBe("phone_line_nothing_to_update");
    const cleared = await handler()({ lineId: "line_aaaaaaaaaaaa", name: "", control: null }, OWNER);
    expect(cleared.ok).toBe(true);
    expect(cleared.payload?.changed).toEqual(["name", "control"]);
    const stored = getPhoneLine("line_aaaaaaaaaaaa");
    expect(stored).not.toHaveProperty("name");
    expect(stored).not.toHaveProperty("control");
  });
});

describe("phoneLine.test", () => {
  it("runs the tool's checklist on the named line", async () => {
    const failing = [{ check: "public URL", ok: false, detail: "PLAYER_ONE_PUBLIC_URL is not configured" }];
    const checkPhoneLine = vi.fn(() => ({ ok: false, checks: failing }));
    const { ok, payload } = await drive(createPhoneLineTestHandler({ phoneLineUrls: urls, checkPhoneLine }))(
      { lineId: "line_bbbbbbbbbbbb" },
      OWNER,
    );
    expect(ok).toBe(true);
    expect(checkPhoneLine).toHaveBeenCalledWith(expect.objectContaining({ lineId: "line_bbbbbbbbbbbb" }));
    expect(payload).toEqual({
      lineId: "line_bbbbbbbbbbbb",
      ok: false,
      checks: failing,
    });
    const passing = await drive(
      createPhoneLineTestHandler({ phoneLineUrls: urls, checkPhoneLine: vi.fn(() => ({ ok: true, checks: [] })) }),
    )({ lineId: "line_aaaaaaaaaaaa" }, OWNER);
    expect(passing.payload).toMatchObject({ ok: true, note: expect.stringContaining("placing one call") });
    const unknown = await drive(createPhoneLineTestHandler({ phoneLineUrls: urls, checkPhoneLine }))(
      { lineId: "line_nope" },
      OWNER,
    );
    expect(unknown.error?.code).toBe("phone_line_not_found");
  });
});

describe("phoneLine.remove", () => {
  it("needs confirm: true, then removes through the service", async () => {
    const removePhoneLine = vi.fn(async (lineId: string) => ({ removed: true, line: getPhoneLine(lineId) }));
    const handler = drive(createPhoneLineRemoveHandler({ phoneLineUrls: urls, removePhoneLine }));
    const unconfirmed = await handler({ lineId: "line_aaaaaaaaaaaa" }, OWNER);
    expect(unconfirmed.error?.code).toBe("phone_line_confirm_required");
    expect(removePhoneLine).not.toHaveBeenCalled();
    const removed = await handler({ lineId: "line_aaaaaaaaaaaa", confirm: true }, OWNER);
    expect(removed.ok).toBe(true);
    expect(removed.payload).toEqual({ removed: true, lineId: "line_aaaaaaaaaaaa" });
    expect(removePhoneLine).toHaveBeenCalledWith("line_aaaaaaaaaaaa");
    const unknown = await handler({ lineId: "line_nope", confirm: true }, OWNER);
    expect(unknown.error?.code).toBe("phone_line_not_found");
    expect(listPhoneLines()).toHaveLength(2);
  });
});

describe("phoneLines.pin.*", () => {
  it("refuses non-owner callers on status, set and clear", async () => {
    const status = drive(createPhoneLinesPinStatusHandler());
    const set = drive(createPhoneLinesPinSetHandler());
    const clear = drive(createPhoneLinesPinClearHandler());
    expect((await status({}, { connect: { scopes: ["operator.write"] } })).error?.code).toBe("phone_line_owner_only");
    expect((await set({ pin: "482910" }, { connect: { scopes: ["operator.write"] } })).error?.code).toBe(
      "phone_line_owner_only",
    );
    expect((await clear({}, null)).error?.code).toBe("phone_line_owner_only");
  });

  it("validates PIN rules, rejects mismatches, and never leaks the PIN in responses", async () => {
    const setOwnerPin = vi.fn(async () => ({ itemId: "vault-pin-1", updatedAt: 1_700_000_000_000 }));
    const clearOwnerPin = vi.fn(async () => ({ cleared: true }));
    const getOwnerPinMetadata = vi.fn(async () => ({ set: true, updatedAt: 1_700_000_000_000 }));
    const listLines = vi.fn(() => [
      {
        lineId: "line_1",
        agentId: "main",
        provider: "vapi",
        mode: "brain" as const,
        numbers: ["+442079460000"],
        operatorNumbers: ["+442079460123"],
        apiKeyId: "k1",
        keyPrefix: "ek_1",
        legacyPlaintextSecret: false,
        createdAt: 1,
        updatedAt: 1,
      },
    ]);
    const set = drive(
      createPhoneLinesPinSetHandler({ listPhoneLines: listLines, setOwnerPin, now: () => 1_700_000_000_000 }),
    );

    const mismatch = await set({ pin: "482910", confirmPin: "482911" }, OWNER);
    expect(mismatch.ok).toBe(false);
    expect(mismatch.error?.code).toBe("phone_pin_mismatch");
    expect(JSON.stringify(mismatch)).not.toContain("482910");

    for (const bad of ["12345", "123456789", "777777", "123456", "654321", "794601", "79460123"]) {
      const res = await set({ pin: bad, confirmPin: bad }, OWNER);
      expect(res.ok, bad).toBe(false);
      expect(res.error?.code, bad).toBe("phone_pin_invalid");
      expect(JSON.stringify(res), bad).not.toContain(bad);
    }
    expect(setOwnerPin).not.toHaveBeenCalled();

    const ok = await set({ pin: "482910", confirmPin: "482910" }, OWNER);
    expect(ok.ok).toBe(true);
    expect(ok.payload).toEqual({ set: true, updatedAt: 1_700_000_000_000 });
    expect(JSON.stringify(ok)).not.toContain("482910");
    expect(setOwnerPin).toHaveBeenCalledWith("482910", 1_700_000_000_000);

    const status = drive(
      createPhoneLinesPinStatusHandler({
        listPhoneLines: listLines,
        getOwnerPinMetadata,
        getOwnerPinLockedUntil: () => 1_700_003_600_000,
        now: () => 1_700_000_000_000,
      }),
    );
    const statusRes = await status({}, OWNER);
    expect(statusRes.ok).toBe(true);
    expect(statusRes.payload).toEqual({
      set: true,
      updatedAt: 1_700_000_000_000,
      lockedUntil: 1_700_003_600_000,
      hasOperatorNumbers: true,
    });
    expect(JSON.stringify(statusRes)).not.toContain("482910");

    const clear = drive(createPhoneLinesPinClearHandler({ clearOwnerPin }));
    const clearRes = await clear({}, OWNER);
    expect(clearRes.ok).toBe(true);
    expect(clearRes.payload).toEqual({ set: false, cleared: true });
    expect(clearOwnerPin).toHaveBeenCalledOnce();
  });
});

describe("registration", () => {
  it("registers the eight methods under their pinned names", () => {
    const registerGatewayMethod = vi.fn();
    registerPhoneLineAdminMethods({ registerGatewayMethod } as never, {} as Partial<PhoneLineAdminDeps>);
    expect(registerGatewayMethod.mock.calls.map((args) => args[0])).toEqual([
      "phoneLine.list",
      "phoneLine.calls",
      "phoneLine.update",
      "phoneLine.test",
      "phoneLine.remove",
      "phoneLines.pin.status",
      "phoneLines.pin.set",
      "phoneLines.pin.clear",
    ]);
  });
});
