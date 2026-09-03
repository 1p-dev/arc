import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closePhoneLinesStore,
  deletePhoneLine,
  getPhoneLine,
  getPhoneLineByApiKeyId,
  insertPhoneLine,
  listPhoneLines,
  type PhoneLineRecord,
  setPhoneLinesDbPathForTests,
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
    webhookSecret: "s3cret",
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
