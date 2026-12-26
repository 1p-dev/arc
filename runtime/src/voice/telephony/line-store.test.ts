import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  bindCallProviderId,
  chatsWithCalls,
  closePhoneLinesStore,
  deletePhoneLine,
  endCallRecord,
  findOpenCall,
  getPhoneLine,
  getPhoneLineByApiKeyId,
  insertCall,
  insertPhoneLine,
  listCalls,
  listOpenCalls,
  listPhoneLines,
  needsReregistration,
  type PhoneCallRecord,
  type PhoneLineRecord,
  REREGISTER_MESSAGE,
  setPhoneLinesDbPathForTests,
  stampCallTurn,
  updateCallSessionKey,
  updatePhoneLineSettings,
  writeLegacyPlaintextSecretForTests,
} from "./line-store.js";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "phone-lines-store-"));
  setPhoneLinesDbPathForTests(join(directory, "phone-lines.db"));
});

afterEach(() => {
  closePhoneLinesStore();
  setPhoneLinesDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function line(overrides: Partial<PhoneLineRecord> = {}): PhoneLineRecord {
  return {
    lineId: "line_aaaaaaaaaaaa",
    agentId: "main",
    provider: "vapi",
    mode: "brain",
    numbers: ["+442079460000"],
    operatorNumbers: ["+447700900000"],
    apiKeyId: "ak_1",
    keyPrefix: "ek_abcdefghi",
    keyVaultItemId: "item-key",
    webhookSecretVaultItemId: "item-secret",
    legacyPlaintextSecret: false,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

describe("phone line store", () => {
  it("round-trips a line with its recipe, and finds it by id and by key", () => {
    const record = line({
      name: "front desk",
      control: { url: "{{controlUrl}}", headers: { "x-t": "1" }, actions: { end: { type: "end-call" } } },
      flushToken: "<flush />",
      callerChats: "per-call",
      bindings: [{ number: "+442079460123", chat: "main" }],
    });
    insertPhoneLine(record);
    expect(getPhoneLine(record.lineId)).toEqual(record);
    expect(getPhoneLineByApiKeyId("ak_1")).toEqual(record);
    expect(getPhoneLine("line_missing")).toBeUndefined();
    expect(getPhoneLineByApiKeyId("ak_missing")).toBeUndefined();
  });

  it("lists lines oldest first, and by agent", () => {
    insertPhoneLine(line({ lineId: "line_b", agentId: "support", createdAt: 2_000, apiKeyId: "ak_2" }));
    insertPhoneLine(line({ lineId: "line_a", createdAt: 1_000 }));
    expect(listPhoneLines().map((row) => row.lineId)).toEqual(["line_a", "line_b"]);
    expect(listPhoneLines({ agentId: "support" }).map((row) => row.lineId)).toEqual(["line_b"]);
    expect(listPhoneLines({ agentId: "nobody" })).toEqual([]);
  });

  it("stores vault item ids and never a secret value, and flags a pre-vault row for re-registration", () => {
    insertPhoneLine(line());
    const stored = getPhoneLine("line_aaaaaaaaaaaa")!;
    expect(stored.keyVaultItemId).toBe("item-key");
    expect(stored.webhookSecretVaultItemId).toBe("item-secret");
    expect(stored.legacyPlaintextSecret).toBe(false);
    expect(needsReregistration(stored)).toBe(false);
    expect(JSON.stringify(stored)).not.toContain("s3cret");

    // A row written before the secrets moved to the vault: the value is only
    // ever read for its presence, and the line is refused.
    writeLegacyPlaintextSecretForTests("line_aaaaaaaaaaaa", "s3cret-from-a-leaked-receipt");
    const legacy = getPhoneLine("line_aaaaaaaaaaaa")!;
    expect(legacy.legacyPlaintextSecret).toBe(true);
    expect(needsReregistration(legacy)).toBe(true);
    expect(JSON.stringify(legacy)).not.toContain("s3cret-from-a-leaked-receipt");
    expect(
      needsReregistration({ legacyPlaintextSecret: false, keyVaultItemId: "k", webhookSecretVaultItemId: undefined }),
    ).toBe(true);
    expect(REREGISTER_MESSAGE).toContain("Remove the line and register it again");
  });

  it("deletes a line and refuses a duplicate id", () => {
    insertPhoneLine(line());
    expect(() => insertPhoneLine(line())).toThrow();
    expect(deletePhoneLine("line_aaaaaaaaaaaa")).toBe(true);
    expect(deletePhoneLine("line_aaaaaaaaaaaa")).toBe(false);
    expect(getPhoneLine("line_aaaaaaaaaaaa")).toBeUndefined();
  });

  it("fails open: an unopenable store reads as empty and refuses writes", () => {
    // A FILE where the store's directory should be, so mkdir and open fail.
    const blocker = join(directory, "blocked");
    writeFileSync(blocker, "not a directory");
    setPhoneLinesDbPathForTests(join(blocker, "phone-lines.db"));
    expect(listPhoneLines()).toEqual([]);
    expect(getPhoneLine("line_x")).toBeUndefined();
    expect(() => insertPhoneLine(line())).toThrow(/unavailable/);
    // Control: the same fixture pattern writes fine when the path is sound.
    setPhoneLinesDbPathForTests(join(directory, "sound", "phone-lines.db"));
    insertPhoneLine(line());
    expect(listPhoneLines()).toHaveLength(1);
  });
});

function call(overrides: Partial<PhoneCallRecord> = {}): PhoneCallRecord {
  return {
    id: "call_1",
    providerCallId: "vapi-1",
    lineId: "line_aaaaaaaaaaaa",
    sessionKey: "agent:main:voice:vapi-1",
    transport: "telephony",
    direction: "inbound",
    from: "+447700900123",
    to: "+442079460000",
    startedAt: 1_000,
    lastTurnAt: 1_000,
    ...overrides,
  };
}

describe("the chats calls were held in", () => {
  const MAIN = "agent:main:main";

  it("names the chat a call is in and the voice chat it started in, whatever their case, and no other", () => {
    insertCall(call({ id: "call_moved", providerCallId: "Vapi-Moved", sessionKey: "agent:main:voice:Vapi-Moved" }));
    expect(updateCallSessionKey("Vapi-Moved", MAIN)).toBe(true);
    insertCall(call({ id: "call_out", providerCallId: undefined, callToken: "ct_AbC", sessionKey: "agent:ada:Desk" }));
    endCallRecord({ providerCallId: "Vapi-Moved" }, "idle", 9_000);
    const named = [MAIN, "agent:main:voice:vapi-moved", "agent:ada:desk", "agent:ada:voice:ct_abc"];
    const others = ["agent:ada:main", "agent:main:voice:other", "agent:main:voice:", "agent:main:vapi-moved"];
    expect(chatsWithCalls([...named, ...others])).toEqual(new Set(named));
    expect(chatsWithCalls([])).toEqual(new Set());
  });

  it("answers nothing, not none, when the store cannot be read", () => {
    closePhoneLinesStore();
    const broken = join(directory, "broken.db");
    writeFileSync(broken, "not a database");
    setPhoneLinesDbPathForTests(broken);
    expect(chatsWithCalls([MAIN])).toBeUndefined();
  });
});

describe("calls", () => {
  it("records a call, finds it open by provider id, stamps its turns and closes it once", () => {
    insertCall(call());
    expect(findOpenCall({ providerCallId: "vapi-1" })).toEqual(call());
    expect(listOpenCalls().map((row) => row.id)).toEqual(["call_1"]);
    expect(stampCallTurn("vapi-1", 5_000)).toBe(true);
    expect(findOpenCall({ providerCallId: "vapi-1" })?.lastTurnAt).toBe(5_000);
    expect(endCallRecord({ providerCallId: "vapi-1" }, "idle", 9_000, "silence-timed-out")).toBe(true);
    expect(findOpenCall({ providerCallId: "vapi-1" })).toBeUndefined();
    // The row carries the resolved outcome and the provider's reason, the same facts the ended entry gets.
    expect(listCalls({ limit: 10 }).find((row) => row.id === "call_1")).toMatchObject({
      endedAt: 9_000,
      outcome: "idle",
      providerReason: "silence-timed-out",
    });
    expect(listOpenCalls()).toEqual([]);
    expect(endCallRecord({ providerCallId: "vapi-1" }, "idle", 9_500)).toBe(false);
    expect(stampCallTurn("vapi-1", 9_600)).toBe(false);
  });

  it("binds a prepared call's provider id and numbers when it connects, keeping it findable by token until then", () => {
    insertCall(
      call({
        id: "call_2",
        providerCallId: undefined,
        callToken: "ct_1",
        direction: "outbound",
        from: undefined,
        to: undefined,
      }),
    );
    expect(findOpenCall({ callToken: "ct_1" })?.id).toBe("call_2");
    expect(findOpenCall({ providerCallId: "vapi-9" })).toBeUndefined();
    expect(bindCallProviderId({ callToken: "ct_1", providerCallId: "vapi-9", from: "+2", to: "+1", now: 2_000 })).toBe(
      true,
    );
    expect(findOpenCall({ providerCallId: "vapi-9" })).toMatchObject({
      id: "call_2",
      callToken: "ct_1",
      providerCallId: "vapi-9",
      from: "+2",
      to: "+1",
      lastTurnAt: 2_000,
    });
    expect(bindCallProviderId({ callToken: "ct_missing", providerCallId: "x" })).toBe(false);
    expect(endCallRecord({ callToken: "ct_1" }, "stale-at-boot")).toBe(true);
  });

  it("answers nothing, and stamps nothing, when the store is unavailable", () => {
    const blocker = join(directory, "blocked-calls");
    writeFileSync(blocker, "not a directory");
    setPhoneLinesDbPathForTests(join(blocker, "phone-lines.db"));
    expect(findOpenCall({ providerCallId: "vapi-1" })).toBeUndefined();
    expect(listOpenCalls()).toEqual([]);
    expect(stampCallTurn("vapi-1")).toBe(false);
    expect(endCallRecord({ providerCallId: "vapi-1" }, "idle")).toBe(false);
    expect(() => insertCall(call())).toThrow(/unavailable/);
  });
});

describe("updating a line's settings", () => {
  it("rewrites the mutable columns in place and leaves the key and the secrets alone", () => {
    const record = line({ name: "old", flushToken: "<flush />" });
    insertPhoneLine(record);
    const next: PhoneLineRecord = {
      ...record,
      mode: "consult",
      numbers: ["+442079460002"],
      operatorNumbers: [],
      control: { url: "{{controlUrl}}", actions: { end: { type: "end-call" } } },
      updatedAt: 2_000,
    };
    delete next.name;
    delete next.flushToken;
    expect(updatePhoneLineSettings(next)).toBe(true);
    const stored = getPhoneLine(record.lineId);
    expect(stored).toEqual(next);
    expect(stored).not.toHaveProperty("name");
    expect(stored).not.toHaveProperty("flushToken");
    expect(stored).toMatchObject({
      apiKeyId: "ak_1",
      keyVaultItemId: "item-key",
      webhookSecretVaultItemId: "item-secret",
    });
    expect(updatePhoneLineSettings({ ...next, lineId: "line_missing" })).toBe(false);
  });
});

describe("a line's project", () => {
  it("is kept with the line and read back", () => {
    insertPhoneLine(line({ projectId: "project-local" }));
    expect(getPhoneLine("line_aaaaaaaaaaaa")?.projectId).toBe("project-local");
    expect(listPhoneLines()[0]?.projectId).toBe("project-local");
  });

  it("is absent on a line registered without one", () => {
    insertPhoneLine(line());
    expect(getPhoneLine("line_aaaaaaaaaaaa")).not.toHaveProperty("projectId");
  });
});
