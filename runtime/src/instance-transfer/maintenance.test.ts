import fsp from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { LIMITS } from "./contract.js";
import { observe } from "./observation.js";
import { Partials } from "./partials.js";
import { TransferStore, initialRow, projectStatus, type SetRow, type FileRow } from "./store.js";
import { accept, offer, pair } from "./transfer.test-helpers.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
});
function fixture() {
  const db = new DatabaseSync(":memory:");
  migratePlayerOneDb(db);
  cleanups.push(() => db.close());
  let now = Date.now();
  const store = new TransferStore(db, () => now);
  return {
    db,
    store,
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}
function row(n: number, now: number, overrides: Partial<SetRow> = {}): SetRow {
  const setId = n.toString(16).padStart(64, "0");
  return {
    ...initialRow({
      offer: {
        v: 1,
        setId,
        manifestUrl: `https://peer.example/__files__/xfer_${setId}/manifest`,
        manifestSha256: "a".repeat(64),
        fileCount: 1,
        totalBytes: 100,
      },
      peerId: "peer",
      purpose: { kind: "chat", ref: "one" },
      direction: "inbound",
      now,
    }),
    ...overrides,
  };
}
const file = (index = 0): FileRow => ({
  index,
  relativePath: `file-${index}`,
  length: 100,
  sha256: "a".repeat(64),
  mediaType: "text/plain",
  state: "arrived",
  bytesDone: 100,
  outcome: "received",
});

it("retains pending receipts within budget and prunes terminal rows with their files in bounded batches", async () => {
  const f = fixture();
  for (let i = 0; i <= LIMITS.batchSets; i++) {
    const terminal = row(i, f.now(), { state: i % 2 ? "cancelled" : "arrived", receiptState: "confirmed" });
    await f.store.insert(terminal, [file()]);
  }
  const pending = row(1000, f.now(), {
    state: "arrived",
    receiptState: "pending",
    receiptAttempts: LIMITS.attempts - 1,
    receiptNextAt: f.now() + LIMITS.retentionMs * 2,
  });
  await f.store.insert(pending, [file()]);
  f.advance(LIMITS.retentionMs - 1);
  expect(f.store.due(f.now())).toEqual([]);
  f.advance(2);
  const due = f.store.due(f.now());
  expect(due).toHaveLength(LIMITS.batchSets);
  expect(due.every((item) => item.prune)).toBe(true);
  expect(await f.store.prune(pending.setId, f.now())).toBe(false);
  for (const item of due) {
    expect(await f.store.prune(item.row.setId, f.now())).toBe(true);
  }
  expect(f.db.prepare("SELECT count(*) AS n FROM instance_transfer_sets").get()).toEqual({ n: 2 });
  expect(f.db.prepare("SELECT count(*) AS n FROM instance_transfer_files").get()).toEqual({ n: 2 });
  expect(f.store.due(f.now())).toHaveLength(1);
});

it("rechecks last change under the prune lock and retains active transfers", async () => {
  const f = fixture();
  const terminal = row(1, f.now(), { state: "failed", attempts: LIMITS.attempts, receiptState: "stopped" });
  const active = row(2, f.now(), {
    expiresAt: f.now() + LIMITS.retentionMs * 2,
    nextAttemptAt: f.now() + LIMITS.retentionMs * 2,
  });
  await f.store.insert(terminal, [file()]);
  await f.store.insert(active, [file()]);
  f.advance(LIMITS.retentionMs + 1);
  expect(f.store.due(f.now()).map((item) => item.row.setId)).toEqual([terminal.setId]);
  await f.store.change(terminal.setId, (current) => {
    current.receiptState = "confirmed";
  });
  expect(await f.store.prune(terminal.setId, f.now())).toBe(false);
  expect(await f.store.prune(active.setId, f.now())).toBe(false);
  f.advance(LIMITS.retentionMs + 1);
  expect(await f.store.prune(terminal.setId, f.now())).toBe(true);
});

it("indexes work, receipt, expiry, retention, peer and purpose lookups", async () => {
  const f = fixture();
  const prepare = vi.spyOn(f.db, "prepare");
  f.store.due(f.now());
  const sql = prepare.mock.calls[0][0];
  prepare.mockRestore();
  const plan = f.db
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all(f.now(), f.now(), f.now(), f.now() - LIMITS.retentionMs, f.now(), LIMITS.batchSets);
  const detail = JSON.stringify(plan);
  for (const index of ["pending", "receipt_due", "expiry", "updated"]) {
    expect(detail).toContain(`idx_instance_transfer_${index}`);
  }
  expect(detail).not.toContain("SCAN instance_transfer_sets");
  for (const [q, index] of [
    [{ peerId: "peer" }, "peer"],
    [{ purpose: { kind: "chat", ref: "one" } }, "purpose"],
  ] as const) {
    const spy = vi.spyOn(f.db, "prepare");
    f.store.query(q);
    const query = spy.mock.calls[0][0];
    spy.mockRestore();
    const args = "peerId" in q ? [q.peerId] : [q.purpose.kind, q.purpose.ref];
    expect(JSON.stringify(f.db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...args))).toContain(
      `idx_instance_transfer_${index}`,
    );
  }
});

it("lists bounded newest-first statuses after restart with combined filters and pending receipts active", async () => {
  const p = await pair();
  cleanups.push(() => p.close());
  const store = new TransferStore(p.a.db, p.a.ports.now);
  for (let i = 0; i <= LIMITS.listSets; i++) {
    await store.insert(
      row(i, p.a.ports.now!(), { state: "arrived", receiptState: "confirmed", peerId: i % 2 ? "other" : "peer" }),
      [file()],
    );
    p.a.advance(1);
  }
  const pending = row(1000, p.a.ports.now!(), {
    state: "arrived",
    receiptState: "pending",
    receiptNextAt: p.a.ports.now!() + LIMITS.retentionMs,
  });
  await store.insert(pending, [file()]);
  p.a.restart();
  const all = p.a.component.list({});
  expect(all).toHaveLength(LIMITS.listSets);
  expect(all[0].setId).toBe(pending.setId);
  expect(all[0].files[0].state).toBe("arrived");
  expect(
    p.a.component
      .list({ peerId: "peer", purpose: { kind: "chat", ref: "one" }, direction: "inbound", active: true })
      .map((item) => item.setId),
  ).toEqual([pending.setId]);
  expect(p.a.component.list({ peerId: "missing" })).toEqual([]);
  expect(p.a.component.list({ direction: "outbound" })).toEqual([]);
  expect(p.a.component.list({ active: false }).every((item) => item.setId !== pending.setId)).toBe(true);
});

it("summarises sets with their counts from one grouped statement and reads no file document", async () => {
  const p = await pair();
  cleanups.push(() => p.close());
  const store = new TransferStore(p.a.db, p.a.ports.now);
  const pending = (index: number, bytesDone: number): FileRow => ({
    ...file(index),
    state: "pending",
    bytesDone,
    outcome: undefined,
  });
  const failed = (index: number): FileRow => ({
    ...file(index),
    state: "failed",
    reason: "content_missing",
    bytesDone: 0,
    outcome: undefined,
  });
  await store.insert(row(1, p.a.ports.now!(), { state: "fetching" }), [file(0), pending(1, 40), failed(2)]);
  p.a.advance(1);
  await store.insert(row(2, p.a.ports.now!(), { state: "arrived", receiptState: "confirmed" }), [file(0), file(1)]);
  p.a.advance(1);
  // A set whose manifest has not arrived yet has no file rows at all.
  await store.insert(row(3, p.a.ports.now!()));
  const full = p.a.component.list({});
  const prepare = vi.spyOn(p.a.db, "prepare");
  const summaries = p.a.component.list({ summary: true });
  const statements = prepare.mock.calls.map(([sql]) => sql);
  prepare.mockRestore();

  expect(summaries).toEqual(full.map(({ files: _files, ...summary }) => summary));
  expect(summaries.map((summary) => [summary.filesDone, summary.filesFailed, summary.bytesDone])).toEqual([
    [0, 0, 0],
    [2, 0, 200],
    [1, 1, 140],
  ]);
  expect(summaries.every((summary) => !("files" in summary))).toBe(true);
  expect(statements).toHaveLength(2);
  const fileStatements = statements.filter((sql) => sql.includes("instance_transfer_files"));
  expect(fileStatements).toHaveLength(1);
  expect(fileStatements[0]).not.toMatch(/\bdata\b/);
  const plan = JSON.stringify(
    p.a.db.prepare(`EXPLAIN QUERY PLAN ${fileStatements[0]}`).all(JSON.stringify(full.map((set) => set.setId))),
  );
  expect(plan).not.toContain("SCAN instance_transfer_files");
});

it("carries an outbound set's offer in its status and list entries, across a restart, and never inbound or in events", async () => {
  const p = await pair();
  cleanups.push(() => p.close());
  const made = await offer(p.a, p.b, { "notes/one.txt": "one", "two.txt": "two" });
  expect(p.a.component.status(made.setId)?.offer).toEqual(made);
  p.a.restart();
  expect(p.a.component.status(made.setId)?.offer).toEqual(made);
  expect(p.a.component.list({ direction: "outbound" }).map((set) => set.offer)).toEqual([made]);
  expect(p.a.component.list({ direction: "outbound", summary: true }).map((set) => set.offer)).toEqual([made]);
  await accept(p.b, p.a, made);
  expect(p.b.component.status(made.setId)).not.toHaveProperty("offer");
  expect(p.b.component.list({ summary: true }).every((set) => !("offer" in set))).toBe(true);
  expect([...p.a.events, ...p.b.events].length).toBeGreaterThan(0);
  expect([...p.a.events, ...p.b.events].every((event) => !("offer" in event))).toBe(true);
});

it("shares the running touch promise and performs one indexed query when nothing is due", async () => {
  const p = await pair();
  cleanups.push(() => p.close());
  const prepare = vi.spyOn(p.a.db, "prepare");
  const first = p.a.component.touch();
  expect(p.a.component.touch()).toBe(first);
  await first;
  expect(prepare.mock.calls).toHaveLength(1);
  expect(prepare.mock.calls[0][0]).toContain("next_attempt_at <= ?");
  prepare.mockRestore();
});

it("expires outbound offers and prunes an old set through touch", async () => {
  const p = await pair();
  cleanups.push(() => p.close());
  const store = new TransferStore(p.a.db, p.a.ports.now);
  const value = row(1, p.a.ports.now!(), { direction: "outbound" });
  await store.insert(value, [{ ...file(), state: "pending", bytesDone: 0 }]);
  p.a.advance(LIMITS.ttlMs + 1);
  await p.a.component.touch();
  expect(p.a.component.status(value.setId)).toMatchObject({ state: "failed", reason: "expired", filesFailed: 1 });
  p.a.advance(LIMITS.retentionMs + 1);
  await p.a.component.touch();
  expect(p.a.component.status(value.setId)).toBeNull();
  expect(store.files(value.setId)).toEqual([]);
});

it("emits only exceptions and waits for both elapsed time and five percent progress", async () => {
  const f = fixture();
  const value = row(1, f.now(), {
    state: "fetching",
    offer: { ...row(1, f.now()).offer, fileCount: 3, totalBytes: 300 },
  });
  await f.store.insert(value, [
    { ...file(), state: "pending", bytesDone: 0, outcome: undefined },
    { ...file(1), outcome: "skipped_identical", publishedRef: "PRIVATE_NAME" },
    { ...file(2), state: "failed", reason: "content_missing", outcome: undefined, bytesDone: 0 },
  ]);
  const onEvent = vi.fn();
  const ports = { onEvent, now: f.now };
  observe(ports, f.store, value.setId, "fetching");
  expect(onEvent.mock.calls[0][0]).toMatchObject({ filesDone: 1, filesFailed: 1, filesTotal: 3 });
  expect(onEvent.mock.calls[0][0].files.map((entry: FileRow) => entry.index)).toEqual([1, 2]);
  expect(JSON.stringify(onEvent.mock.calls)).not.toContain("PRIVATE_NAME");
  await f.store.change(value.setId, (_current, files) => {
    files[0].bytesDone = 100;
  });
  observe(ports, f.store, value.setId, "fetching");
  expect(onEvent).toHaveBeenCalledTimes(1); // Progress alone is insufficient.
  f.advance(LIMITS.progressMs);
  observe(ports, f.store, value.setId, "fetching");
  expect(onEvent).toHaveBeenCalledTimes(1); // No new completion and still below prior completion fraction.
  await f.store.change(value.setId, (_current, files) => {
    files[0].state = "arrived";
  });
  observe(ports, f.store, value.setId, "fetching");
  expect(onEvent).toHaveBeenCalledTimes(2);
  f.advance(LIMITS.progressMs);
  observe(ports, f.store, value.setId, "fetching");
  expect(onEvent).toHaveBeenCalledTimes(2); // Time alone is insufficient.
});

it("writes one numeric offset per checkpoint and only the file whose outcome changed in a 300-file set", async () => {
  const f = fixture();
  const value = row(1, f.now(), {
    state: "fetching",
    offer: { ...row(1, f.now()).offer, fileCount: 300, totalBytes: 30_000 },
  });
  await f.store.insert(
    value,
    Array.from({ length: 300 }, (_, index) => ({ ...file(index), state: "pending", bytesDone: 0, outcome: undefined })),
  );
  const originalPrepare = f.db.prepare.bind(f.db);
  let fileWrites = 0;
  let setWrites = 0;
  const prepared = vi.spyOn(f.db, "prepare").mockImplementation((sql) => {
    const statement = originalPrepare(sql);
    if (/^(UPDATE|INSERT)/.test(sql)) {
      const run = statement.run.bind(statement);
      statement.run = (...args) => {
        const result = Reflect.apply(run, statement, args) as ReturnType<typeof run>;
        if (sql.includes("instance_transfer_files")) {
          fileWrites += Number(result.changes);
        } else if (sql.includes("instance_transfer_sets")) {
          setWrites += Number(result.changes);
        }
        return result;
      };
    }
    return statement;
  });
  for (let bytes = 1; bytes <= 100; bytes++) {
    await f.store.checkpoint(value.setId, 0, bytes);
  }
  expect(prepared.mock.calls).toHaveLength(100);
  expect(
    prepared.mock.calls.every(
      ([sql]) => sql.split("WHERE")[0].trim() === "UPDATE instance_transfer_files SET bytes_done=?",
    ),
  ).toBe(true);
  expect(prepared.mock.calls.every(([sql]) => !/\bSELECT\b/.test(sql))).toBe(true);
  const onEvent = vi.fn();
  observe({ onEvent, now: f.now }, f.store, value.setId, "fetching", () =>
    projectStatus(value, [{ ...file(), state: "pending" }]),
  );
  expect(onEvent).toHaveBeenCalledTimes(1);
  expect(prepared.mock.calls).toHaveLength(100); // Progress uses the running transfer's snapshot, with no reads.
  prepared.mockClear();
  for (let index = 0; index < 300; index++) {
    await f.store.changeFile(value.setId, index, (entry) => {
      entry.state = "arrived";
      entry.bytesDone = entry.length;
      entry.outcome = "received";
    });
  }
  expect(prepared.mock.calls.filter(([sql]) => sql.startsWith("INSERT INTO instance_transfer_files"))).toHaveLength(
    300,
  );
  expect(prepared.mock.calls.some(([sql]) => sql.startsWith("UPDATE instance_transfer_sets"))).toBe(false);
  expect(fileWrites).toBe(400);
  expect(setWrites).toBe(0);
  prepared.mockRestore();
  expect(f.store.files(value.setId).every((entry) => entry.state === "arrived")).toBe(true);
  expect(f.store.get(value.setId)?.revision).toBe(0);
});

it("reaps abandoned partials on an otherwise idle boot pass", async () => {
  const p = await pair();
  cleanups.push(() => p.close());
  const partials = new Partials(p.a.id, p.a.tempRoot);
  const abandoned = partials.path("e".repeat(64), 0);
  await fsp.writeFile(abandoned, "abandoned");
  // The reaper ages a partial by its REAL filesystem times, and the peer's clock
  // is a fake one based when the pair was built. Advancing that clock by a fixed
  // amount made the case depend on how much real time passed between the two,
  // and a busy run (more than a second) left the partial too young to reap. So
  // the fake clock is set from the file's own times, and the case holds however
  // slowly it runs.
  const stat = await fsp.stat(abandoned);
  const written = Math.max(stat.mtimeMs, stat.ctimeMs, stat.birthtimeMs);
  const advanceTo = (at: number) => p.a.advance(at - p.a.ports.now!());
  advanceTo(written + LIMITS.stalePartialMs - 60_000);
  await p.a.component.touch();
  expect(await fsp.readFile(abandoned, "utf8")).toBe("abandoned");
  // The reaper looks at most once an hour; the next look finds the partial stale.
  advanceTo(written + LIMITS.stalePartialMs - 60_000 + LIMITS.reapIntervalMs);
  await p.a.component.touch();
  await expect(fsp.stat(abandoned)).rejects.toMatchObject({ code: "ENOENT" });
});

it("writes the manifest once in its own column and never repeats it in set updates", async () => {
  const f = fixture();
  const value = row(1, f.now());
  const manifest = JSON.stringify({
    v: 1,
    setId: value.setId,
    files: Array.from({ length: 300 }, (_, index) => ({
      relativePath: `file-${index}`,
      sha256: "a".repeat(64),
      length: 100,
      mediaType: "text/plain",
    })),
  });
  await f.store.insert(value);
  await f.store.change(value.setId, (current) => {
    current.manifest = manifest;
  });
  const originalPrepare = f.db.prepare.bind(f.db);
  const parameters: unknown[][] = [];
  vi.spyOn(f.db, "prepare").mockImplementation((sql) => {
    const statement = originalPrepare(sql);
    if (sql.startsWith("UPDATE instance_transfer_sets")) {
      const run = statement.run.bind(statement);
      statement.run = (...args) => {
        parameters.push(args);
        return Reflect.apply(run, statement, args) as ReturnType<typeof run>;
      };
    }
    return statement;
  });
  await f.store.change(value.setId, (current) => {
    current.state = "fetching";
    current.attempts++;
  });
  expect(parameters).toHaveLength(1);
  expect(parameters[0].filter((arg) => typeof arg === "string").every((arg) => Buffer.byteLength(arg) < 2000)).toBe(
    true,
  );
  expect(f.store.get(value.setId)?.manifest).toBe(manifest);
  const saved = f.db.prepare("SELECT data, manifest FROM instance_transfer_sets WHERE set_id=?").get(value.setId) as {
    data: string;
    manifest: string;
  };
  expect(JSON.parse(saved.data).manifest).toBeUndefined();
  expect(saved.manifest).toBe(manifest);
});
