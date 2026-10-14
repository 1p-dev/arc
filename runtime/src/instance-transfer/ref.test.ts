import fsp from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { LIMITS } from "./contract.js";
import { pair, PURPOSE, type TestPeer } from "./transfer.test-helpers.js";

/**
 * Follow-up 13: a consumer's own reference on `offer`. The same thing offered
 * again, while its set is open, IS that set (same id, same manifest), across a
 * restart of the sending component too; once the set is closed or past its
 * time, the reference mints a new one. Two offers under one reference at once
 * make one set.
 */

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
});

async function source(
  peer: TestPeer,
  name: string,
  bytes: string,
): Promise<{ sourceRef: string; relativePath: string }> {
  await fsp.writeFile(path.join(peer.sources, name), bytes);
  return { sourceRef: name, relativePath: name };
}

function outboundRows(peer: TestPeer): Array<{ set_id: string; ref: string | null; state: string }> {
  return peer.db
    .prepare("SELECT set_id, ref, state FROM instance_transfer_sets WHERE direction = 'outbound' ORDER BY rowid")
    .all() as Array<{ set_id: string; ref: string | null; state: string }>;
}

it("offers the same thing once: the same peer, purpose and ref is the first set, unchanged, across a restart", async () => {
  const p = await pair();
  cleanups.push(() => p.close());
  const files = [await source(p.a, "one.txt", "one")];
  const first = await p.a.component.offer({ toPeerId: p.b.id, purpose: PURPOSE, files, ref: "row-1" });
  if (!first.ok) {
    throw new Error(first.reason);
  }
  // Different files under the same reference change nothing: the reference names the thing sent.
  const again = await p.a.component.offer({
    toPeerId: p.b.id,
    purpose: PURPOSE,
    files: [await source(p.a, "two.txt", "two")],
    ref: "row-1",
  });
  expect(again).toEqual(first);
  p.a.restart();
  expect(await p.a.component.offer({ toPeerId: p.b.id, purpose: PURPOSE, files, ref: "row-1" })).toEqual(first);
  expect(outboundRows(p.a)).toEqual([{ set_id: first.offer.setId, ref: "row-1", state: "offered" }]);

  // Another reference, or the same one for another purpose, is another thing.
  const other = await p.a.component.offer({ toPeerId: p.b.id, purpose: PURPOSE, files, ref: "row-2" });
  const elsewhere = await p.a.component.offer({
    toPeerId: p.b.id,
    purpose: { kind: PURPOSE.kind, ref: "another-conversation" },
    files,
    ref: "row-1",
  });
  const unnamed = await p.a.component.offer({ toPeerId: p.b.id, purpose: PURPOSE, files });
  const ids = [first, other, elsewhere, unnamed].map((made) => (made.ok ? made.offer.setId : made.reason));
  expect(new Set(ids).size).toBe(4);

  // The reference is the consumer's to read back and filter by, on the sending side only, and never in an event.
  expect(p.a.component.status(first.offer.setId)).toMatchObject({ ref: "row-1", offer: first.offer });
  // Both sets under "row-1", one per purpose; the fake clock gives them one change time, so order is not asserted.
  expect(
    p.a.component
      .list({ ref: "row-1" })
      .map((set) => set.setId)
      .toSorted(),
  ).toEqual([first.offer.setId, elsewhere.ok ? elsewhere.offer.setId : ""].toSorted());
  expect(p.a.component.list({ ref: "row-1", purpose: PURPOSE, summary: true })).toMatchObject([
    { setId: first.offer.setId, ref: "row-1" },
  ]);
  expect(p.a.component.status(unnamed.ok ? unnamed.offer.setId : "")).not.toHaveProperty("ref");
  expect(p.a.events.every((event) => !("ref" in event))).toBe(true);
});

it("mints a new set once the first is closed or past its time", async () => {
  const p = await pair();
  cleanups.push(() => p.close());
  const files = [await source(p.a, "one.txt", "one")];
  const first = await p.a.component.offer({ toPeerId: p.b.id, purpose: PURPOSE, files, ref: "row-1", ttlMs: 60_000 });
  if (!first.ok) {
    throw new Error(first.reason);
  }
  // PAST ITS TIME, not yet settled by a maintenance pass: no longer the answer.
  p.a.advance(60_001);
  const later = await p.a.component.offer({ toPeerId: p.b.id, purpose: PURPOSE, files, ref: "row-1" });
  if (!later.ok) {
    throw new Error(later.reason);
  }
  expect(later.offer.setId).not.toBe(first.offer.setId);
  // CLOSED: a revoked set is not the answer either.
  await p.a.component.revoke({ purpose: PURPOSE });
  const after = await p.a.component.offer({ toPeerId: p.b.id, purpose: PURPOSE, files, ref: "row-1" });
  expect(after.ok && after.offer.setId).not.toBe(later.offer.setId);
  expect(outboundRows(p.a).map((row) => row.ref)).toEqual(["row-1", "row-1", "row-1"]);
});

it("makes one set for two offers of the same thing at once", async () => {
  const p = await pair();
  cleanups.push(() => p.close());
  const files = [await source(p.a, "one.txt", "one")];
  const [first, second] = await Promise.all([
    p.a.component.offer({ toPeerId: p.b.id, purpose: PURPOSE, files, ref: "row-1" }),
    p.a.component.offer({ toPeerId: p.b.id, purpose: PURPOSE, files, ref: "row-1" }),
  ]);
  expect(first).toEqual(second);
  expect(outboundRows(p.a)).toHaveLength(1);
  // Said once: the set that was not made says nothing.
  expect(p.a.events.filter((event) => event.type === "offered")).toHaveLength(1);
});

it("refuses a ref that is empty or longer than the component's bound", async () => {
  const p = await pair();
  cleanups.push(() => p.close());
  const files = [await source(p.a, "one.txt", "one")];
  for (const ref of ["", "x".repeat(LIMITS.refBytes + 1), "é".repeat(LIMITS.refBytes / 2 + 1)]) {
    expect(await p.a.component.offer({ toPeerId: p.b.id, purpose: PURPOSE, files, ref }), ref.slice(0, 8)).toEqual({
      ok: false,
      reason: "invalid_offer",
    });
  }
  expect(
    await p.a.component.offer({ toPeerId: p.b.id, purpose: PURPOSE, files, ref: "x".repeat(LIMITS.refBytes) }),
  ).toMatchObject({ ok: true });
  expect(outboundRows(p.a)).toHaveLength(1);
});

it("finds a live ref with one indexed read, and an existing table gains the column and its index", async () => {
  const p = await pair();
  cleanups.push(() => p.close());
  const files = [await source(p.a, "one.txt", "one")];
  const prepare = vi.spyOn(p.a.db, "prepare");
  await p.a.component.offer({ toPeerId: p.b.id, purpose: PURPOSE, files, ref: "row-1" });
  const lookup = prepare.mock.calls.map(([sql]) => sql).find((sql) => sql.includes("AND ref = ?"));
  prepare.mockRestore();
  expect(lookup).toBeDefined();
  const plan = JSON.stringify(
    p.a.db.prepare(`EXPLAIN QUERY PLAN ${lookup}`).all(p.b.id, PURPOSE.kind, PURPOSE.ref, "row-1", Date.now()),
  );
  expect(plan).toContain("idx_instance_transfer_ref");

  // A database made before the column existed: the migration adds it and the index, and is safe to run again.
  const old = new DatabaseSync(":memory:");
  cleanups.push(() => old.close());
  old.exec(`CREATE TABLE instance_transfer_sets (
    set_id TEXT PRIMARY KEY, direction TEXT NOT NULL, peer_id TEXT NOT NULL, purpose_kind TEXT NOT NULL,
    purpose_ref TEXT NOT NULL, state TEXT NOT NULL, manifest_sha256 TEXT NOT NULL, file_count INTEGER NOT NULL,
    total_bytes INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL DEFAULT 0,
    receipt_state TEXT NOT NULL DEFAULT 'none', manifest TEXT, revision INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL)`);
  migratePlayerOneDb(old);
  migratePlayerOneDb(old);
  const columns = old.prepare("PRAGMA table_info(instance_transfer_sets)").all() as Array<{ name: string }>;
  expect(columns.map((column) => column.name)).toContain("ref");
  expect(old.prepare("SELECT name FROM sqlite_master WHERE name = 'idx_instance_transfer_ref'").get()).toBeTruthy();
});
