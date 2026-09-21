import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { EASY_DB_SCHEMA_VERSION, migrateEasyDb } from "../easy-db/schema.js";
import { observe } from "./observation.js";
import { TransferStore, type SetRow } from "./store.js";
it("migrates twice without losing rows and claims through statement changes", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    migrateEasyDb(db);
    const store = new TransferStore(db);
    const setId = "a".repeat(64);
    const row: SetRow = {
      setId,
      direction: "inbound",
      peerId: "peer",
      purpose: { kind: "test", ref: "test" },
      state: "offered",
      offer: {
        v: 1,
        setId,
        manifestUrl: "https://peer.example/manifest",
        manifestSha256: "b".repeat(64),
        fileCount: 1,
        totalBytes: 0,
      },
      expiresAt: 1000,
      attempts: 0,
      nextAttemptAt: 0,
      receiptState: "none",
      receiptAttempts: 0,
      receiptNextAt: 0,
      revision: 0,
    };
    expect(await store.insert(row)).toBe(true);
    expect(await store.insert(row)).toBe(false);
    const claim = () =>
      store.change(setId, (current) => {
        if (current.state !== "offered") {
          return false;
        }
        current.state = "fetching";
      });
    expect(await Promise.all([claim(), claim()])).toEqual([true, false]);
    migrateEasyDb(db);
    expect(store.get(setId)?.state).toBe("fetching");
    expect(db.prepare("SELECT value FROM easy_meta WHERE key='schema_version'").get()).toMatchObject({
      value: String(EASY_DB_SCHEMA_VERSION),
    });
  } finally {
    db.close();
  }
});

it("contains a failed store while reporting a background transfer failure", () => {
  const db = new DatabaseSync(":memory:");
  const store = new TransferStore(db);
  db.close();
  let emitted = false;
  expect(() =>
    observe(
      {
        onEvent: () => {
          emitted = true;
        },
      },
      store,
      "a".repeat(64),
      "failed",
    ),
  ).not.toThrow();
  expect(emitted).toBe(false);
});
