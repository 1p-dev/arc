/**
 * The instance part's contact rows through the boot step's own insert
 * (`insertRowDump`), on the real schema: contacts in no list come in with their
 * channels, and a contact or channel in a list of this instance stays as it is.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { insertRowDump } from "./boot-restore.js";

const NOW = "2026-01-01T00:00:00.000Z";
const contact = (id: string, listId: string, fields: Record<string, unknown> = {}) => ({
  id,
  listId,
  displayName: id,
  kind: "customer",
  createdAt: NOW,
  updatedAt: NOW,
  ...fields,
});
const channel = (id: string, contactId: string, listId: string, address: string) => ({
  id,
  contactId,
  listId,
  channel: "email",
  address,
  urgencies: "[]",
  createdAt: NOW,
  updatedAt: NOW,
});

let directory: string;
let step: number;

async function insert(table: string, rows: Array<Record<string, unknown>>): Promise<number> {
  const path = join(directory, `${table}-${step}.jsonl`);
  writeFileSync(path, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  return (await insertRowDump(getOrchestrationDb(), "imp-contacts", step++, table, path)).inserted;
}

function rowsOf(table: "contacts" | "contact_channels", columns: string): unknown[] {
  return getOrchestrationDb()
    .prepare(`SELECT ${columns} FROM ${table} ORDER BY id`)
    .all()
    .map((row) => ({ ...(row as object) }));
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "restored-contact-rows-"));
  step = 0;
  setOrchestrationDbPathForTests(join(directory, "orchestration.db"));
  const db = getOrchestrationDb();
  db.prepare("DELETE FROM contacts").run();
  db.prepare(
    "INSERT INTO contacts (id, listId, displayName, kind, handle, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run("ada", "list_main", "Ada", "customer", "c-7kq2", NOW, NOW);
  db.prepare(
    "INSERT INTO contact_channels (id, contactId, listId, channel, address, urgencies, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("ada-mail", "ada", "list_main", "email", "ada@example.com", "[]", NOW, NOW);
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("contacts in no list, from the instance part's rows", () => {
  it("come in with their channels", async () => {
    expect(await insert("contacts", [contact("bo", "list_gone")])).toBe(1);
    expect(await insert("contact_channels", [channel("bo-mail", "bo", "list_gone", "bo@example.com")])).toBe(1);
    expect(rowsOf("contacts", "id, listId")).toEqual([
      { id: "ada", listId: "list_main" },
      { id: "bo", listId: "list_gone" },
    ]);
    expect(rowsOf("contact_channels", "id, contactId")).toEqual([
      { id: "ada-mail", contactId: "ada" },
      { id: "bo-mail", contactId: "bo" },
    ]);
  });

  it("never add to a list here, replace a contact in one, or take its handle", async () => {
    const inserted = await insert("contacts", [
      contact("new", "list_main"),
      contact("ada", "list_gone", { displayName: "Not Ada" }),
      { id: "unlisted", displayName: "No list named", kind: "customer", createdAt: NOW, updatedAt: NOW },
      contact("bo", "list_gone", { handle: "c-7kq2" }),
    ]);
    expect(inserted).toBe(1);
    expect(rowsOf("contacts", "id, listId, displayName, handle")).toEqual([
      { id: "ada", listId: "list_main", displayName: "Ada", handle: "c-7kq2" },
      { id: "bo", listId: "list_gone", displayName: "bo", handle: null },
    ]);
  });

  it("stay merged into a contact in no list, whichever comes first, and into no other", async () => {
    await insert("contacts", [
      contact("early", "list_gone", { mergedInto: "bo" }),
      contact("bo", "list_gone", { mergedInto: null }),
      contact("late", "list_gone", { mergedInto: "bo" }),
      contact("listed", "list_gone", { mergedInto: "ada" }),
    ]);
    expect(rowsOf("contacts", "id, mergedInto")).toEqual([
      { id: "ada", mergedInto: null },
      { id: "bo", mergedInto: null },
      { id: "early", mergedInto: "bo" },
      { id: "late", mergedInto: "bo" },
      { id: "listed", mergedInto: null },
    ]);
  });

  it("bring only their own channels, filed in their own list", async () => {
    await insert("contacts", [contact("bo", "list_gone")]);
    const inserted = await insert("contact_channels", [
      channel("extra", "ada", "list_main", "other@example.com"),
      channel("ada-mail", "bo", "list_gone", "bo@example.com"),
      channel("orphan", "nobody", "list_gone", "nobody@example.com"),
      channel("bo-mail", "bo", "list_main", "ada@example.com"),
    ]);
    expect(inserted).toBe(1);
    expect(rowsOf("contact_channels", "id, contactId, listId, address")).toEqual([
      { id: "ada-mail", contactId: "ada", listId: "list_main", address: "ada@example.com" },
      { id: "bo-mail", contactId: "bo", listId: "list_gone", address: "ada@example.com" },
    ]);
  });
});
