import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { PLAYER_ONE_DB_SCHEMA_VERSION, migratePlayerOneDb } from "../player-one-db/schema.js";
import { observe } from "./observation.js";
import { TransferStore, type SetRow } from "./store.js";
it("migrates twice without losing rows and claims through statement changes", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    migratePlayerOneDb(db);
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
    migratePlayerOneDb(db);
    expect(store.get(setId)?.state).toBe("fetching");
    expect(db.prepare("SELECT value FROM player_one_meta WHERE key='schema_version'").get()).toMatchObject({
      value: String(PLAYER_ONE_DB_SCHEMA_VERSION),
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

it("migrates legacy manifest JSON into the write-once column without losing transfer state", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    migratePlayerOneDb(db);
    db.exec("ALTER TABLE instance_transfer_sets DROP COLUMN manifest");
    const manifest = '{"v":1,"setId":"legacy","files":[]}';
    db.prepare(`INSERT INTO instance_transfer_sets (set_id,direction,peer_id,purpose_kind,purpose_ref,state,manifest_sha256,file_count,total_bytes,data)
      VALUES ('legacy','inbound','peer','test','test','fetching','hash',1,0,?)`).run(
      JSON.stringify({ manifest, state: "fetching" }),
    );
    migratePlayerOneDb(db);
    migratePlayerOneDb(db);
    const saved = db.prepare("SELECT manifest,data FROM instance_transfer_sets WHERE set_id='legacy'").get() as {
      manifest: string;
      data: string;
    };
    expect(saved.manifest).toBe(manifest);
    expect(JSON.parse(saved.data)).toMatchObject({ state: "fetching", updatedAt: expect.any(Number) });
    expect(JSON.parse(saved.data).manifest).toBeUndefined();
  } finally {
    db.close();
  }
});
