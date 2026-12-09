import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { InMemoryThreadStore, JsonFileThreadStore } from "../src/thread-store.js";

describe("InMemoryThreadStore", () => {
  it("append creates a fresh record when empty", async () => {
    const store = new InMemoryThreadStore();
    const rec = await store.append("s1", "root@host");
    expect(rec.root).toBe("root@host");
    expect(rec.lastMessageId).toBe("root@host");
    expect(rec.references).toEqual(["root@host"]);
  });

  it("append preserves root and updates lastMessageId and references", async () => {
    const store = new InMemoryThreadStore();
    await store.append("s1", "a@host");
    const rec = await store.append("s1", "b@host");
    expect(rec.root).toBe("a@host");
    expect(rec.lastMessageId).toBe("b@host");
    expect(rec.references).toEqual(["a@host", "b@host"]);
  });

  it("append is idempotent for duplicate message ids", async () => {
    const store = new InMemoryThreadStore();
    await store.append("s1", "a@host");
    const rec = await store.append("s1", "a@host");
    expect(rec.references).toEqual(["a@host"]);
  });

  it("get returns null for unknown session key", async () => {
    const store = new InMemoryThreadStore();
    expect(await store.get("nope")).toBeNull();
  });

  it("stores and preserves gmailThreadId across appends", async () => {
    const store = new InMemoryThreadStore();
    const first = await store.append("s-gmail", "m1@host", { gmailThreadId: "thr-1" });
    expect(first.gmailThreadId).toBe("thr-1");
    const second = await store.append("s-gmail", "m2@host");
    expect(second.gmailThreadId).toBe("thr-1");
  });
});

describe("JsonFileThreadStore", () => {
  const dir = mkdtempSync(join(tmpdir(), "email-thread-"));
  const path = join(dir, "threads.json");

  it("persists across instances via atomic rename", async () => {
    const a = new JsonFileThreadStore(path);
    await a.append("s1", "root@host");
    await a.append("s1", "reply@host");

    const b = new JsonFileThreadStore(path);
    const rec = await b.get("s1");
    expect(rec).not.toBeNull();
    expect(rec!.root).toBe("root@host");
    expect(rec!.lastMessageId).toBe("reply@host");
    expect(rec!.references).toEqual(["root@host", "reply@host"]);
  });

  it("serialises concurrent writes", async () => {
    const store = new JsonFileThreadStore(join(dir, "concurrent.json"));
    await Promise.all([store.append("s2", "a@h"), store.append("s2", "b@h"), store.append("s2", "c@h")]);
    const rec = await store.get("s2");
    expect(rec!.references.length).toBe(3);
    expect(new Set(rec!.references)).toEqual(new Set(["a@h", "b@h", "c@h"]));
  });

  it("returns null on fresh store with nonexistent file", async () => {
    const store = new JsonFileThreadStore(join(dir, "does-not-exist.json"));
    expect(await store.get("anything")).toBeNull();
  });

  it("persists gmailThreadId to disk and reloads it", async () => {
    const file = join(dir, "gmail-threads.json");
    const a = new JsonFileThreadStore(file);
    await a.append("s-gmail", "m1@host", { gmailThreadId: "thr-disk-1" });
    await a.append("s-gmail", "m2@host");

    const b = new JsonFileThreadStore(file);
    expect(await b.get("s-gmail")).toMatchObject({
      root: "m1@host",
      lastMessageId: "m2@host",
      gmailThreadId: "thr-disk-1",
    });
  });
});
