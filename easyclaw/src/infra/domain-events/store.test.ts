import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
/**
 * The domain event store's read and write path.
 *
 * `pruneDomainEvents` has had cover since the contention fix
 * (domain-events-retention.test.ts); the rest of the module has had none, and
 * it is the whole integration surface: `orchestration.events.since` /
 * `.cursor` answer out of `listDomainEventsSince` and `getLatestDomainEventSeq`,
 * and every consumer (the UI's live feed, the search indexer) drives its
 * cursor off the `seq` these return. The row-to-event conversion in particular
 * fails soft on every field, so a wrong branch there returns a plausible event
 * with a field quietly dropped rather than an error.
 *
 * Cases pin: the written row, the monotonic seq, the cursor and limit
 * contract, the type filter, the payload parse's four outcomes, the
 * empty-string-to-undefined rule on the optional ids, and the store sink.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../easy-db/orchestration-store.js";
import {
  appendDomainEvent,
  createDomainEventStoreSink,
  getLatestDomainEventSeq,
  listDomainEventsSince,
} from "./store.js";
import type { DomainEvent } from "./types.js";

let tmpDir: string;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "domain-event-store-"));
  setOrchestrationDbPathForTests(nodePath.join(tmpDir, "test.db"));
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

function mkEvent(overrides: Partial<DomainEvent> = {}): DomainEvent {
  return {
    type: "job.updated",
    scopeKey: "job:job-1",
    entityType: "job",
    entityId: "job-1",
    createdAt: "2026-08-29T00:00:00.000Z",
    ...overrides,
  } as DomainEvent;
}

function rawRow(seq: number): Record<string, unknown> {
  return getOrchestrationDb()
    .prepare("SELECT * FROM domain_events WHERE seq = ?")
    .get(seq) as Record<string, unknown>;
}

describe("appendDomainEvent", () => {
  it("writes every field and returns the new seq", async () => {
    const seq = await appendDomainEvent(
      mkEvent({
        type: "flow.run.updated",
        scopeKey: "flow_run:run-1",
        entityType: "flow_run",
        entityId: "run-1",
        jobId: "job-9",
        workspaceId: "ws-9",
        taskId: "task-9",
        runId: "run-1",
        payload: { phase: "running", n: 3 },
      }),
    );

    expect(seq).toBeGreaterThan(0);
    expect(rawRow(seq)).toMatchObject({
      type: "flow.run.updated",
      scopeKey: "flow_run:run-1",
      entityType: "flow_run",
      entityId: "run-1",
      jobId: "job-9",
      workspaceId: "ws-9",
      taskId: "task-9",
      runId: "run-1",
      payload: JSON.stringify({ phase: "running", n: 3 }),
      createdAt: "2026-08-29T00:00:00.000Z",
    });
  });

  it("writes NULL, not the string 'undefined', for the absent optionals", async () => {
    const seq = await appendDomainEvent(mkEvent());
    const row = rawRow(seq);
    expect(row.jobId).toBeNull();
    expect(row.workspaceId).toBeNull();
    expect(row.taskId).toBeNull();
    expect(row.runId).toBeNull();
    expect(row.payload).toBeNull();
  });

  it("hands out strictly increasing seqs", async () => {
    const first = await appendDomainEvent(mkEvent());
    const second = await appendDomainEvent(mkEvent());
    const third = await appendDomainEvent(mkEvent());
    // Consumers page on `seq > cursor`; a non-monotonic id would skip events.
    expect(second).toBe(first + 1);
    expect(third).toBe(second + 1);
  });
});

describe("getLatestDomainEventSeq", () => {
  it("is 0 on an empty table", async () => {
    // The UI's initial sync asks for the cursor before anything has happened;
    // 0 means "start from the beginning", not "no answer".
    expect(await getLatestDomainEventSeq()).toBe(0);
  });

  it("tracks the highest seq written", async () => {
    await appendDomainEvent(mkEvent());
    const last = await appendDomainEvent(mkEvent());
    expect(await getLatestDomainEventSeq()).toBe(last);
  });
});

describe("listDomainEventsSince", () => {
  async function seed(count: number, overrides: Partial<DomainEvent> = {}): Promise<void> {
    for (let i = 0; i < count; i += 1) {
      await appendDomainEvent(mkEvent({ entityId: `e-${i}`, ...overrides }));
    }
  }

  it("returns everything in seq order when given no query", async () => {
    await seed(3);
    const rows = await listDomainEventsSince();
    expect(rows.map((row) => row.entityId)).toEqual(["e-0", "e-1", "e-2"]);
    expect(rows.map((row) => row.seq)).toEqual(
      [...rows].toSorted((a, b) => a.seq - b.seq).map((row) => row.seq),
    );
  });

  it("returns only events strictly after the cursor", async () => {
    await seed(4);
    const all = await listDomainEventsSince();
    const rows = await listDomainEventsSince({ cursor: all[1].seq });
    // Strictly after: a consumer that re-sends its last seq must not be handed
    // that event a second time.
    expect(rows.map((row) => row.entityId)).toEqual(["e-2", "e-3"]);
  });

  it("treats a negative cursor as 0", async () => {
    await seed(2);
    expect(await listDomainEventsSince({ cursor: -5 })).toHaveLength(2);
  });

  it("defaults the page to 100", async () => {
    await seed(120);
    expect(await listDomainEventsSince()).toHaveLength(100);
  });

  it("clamps the limit to at least 1 and at most 500", async () => {
    await seed(3);
    // 0 clamps UP to 1, it does not fall back to the default: a caller asking
    // for nothing gets one row, never the whole page.
    expect(await listDomainEventsSince({ limit: 0 })).toHaveLength(1);
    expect(await listDomainEventsSince({ limit: 2 })).toHaveLength(2);
    expect(await listDomainEventsSince({ limit: 100_000 })).toHaveLength(3);
  });

  it("falls back to the default page for a non-finite limit", async () => {
    await seed(3);
    // Distinct from the clamp above: NaN fails the `Number.isFinite` guard and
    // takes 100, where 0 passes it and takes the floor.
    expect(await listDomainEventsSince({ limit: Number.NaN })).toHaveLength(3);
    expect(await listDomainEventsSince({ limit: undefined })).toHaveLength(3);
  });

  it("filters on the requested types", async () => {
    await appendDomainEvent(mkEvent({ type: "job.updated", entityId: "a" }));
    await appendDomainEvent(mkEvent({ type: "workspace.updated", entityId: "b" }));
    await appendDomainEvent(mkEvent({ type: "skills.updated", entityId: "c" }));

    const rows = await listDomainEventsSince({ types: ["workspace.updated", "skills.updated"] });
    expect(rows.map((row) => row.entityId)).toEqual(["b", "c"]);
  });

  it("ignores an empty type list rather than matching nothing", async () => {
    await seed(2);
    // `types: []` reads as "no filter"; matching nothing would silently stall
    // any caller that built the list dynamically.
    expect(await listDomainEventsSince({ types: [] })).toHaveLength(2);
  });

  it("pages forward without gaps or repeats", async () => {
    await seed(7);
    const seen: string[] = [];
    let cursor = 0;
    for (;;) {
      const page = await listDomainEventsSince({ cursor, limit: 3 });
      if (page.length === 0) {
        break;
      }
      seen.push(...page.map((row) => row.entityId));
      cursor = page[page.length - 1].seq;
    }
    expect(seen).toEqual(["e-0", "e-1", "e-2", "e-3", "e-4", "e-5", "e-6"]);
  });
});

describe("the row to event conversion", () => {
  async function readBack(row: Partial<Record<string, unknown>>): Promise<Record<string, unknown>> {
    getOrchestrationDb()
      .prepare(
        `INSERT INTO domain_events (type, scopeKey, entityType, entityId, jobId, workspaceId, taskId, runId, payload, createdAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        (row.type as string) ?? "job.updated",
        (row.scopeKey as string) ?? "job:job-1",
        (row.entityType as string) ?? "job",
        (row.entityId as string) ?? "job-1",
        (row.jobId as string | null) ?? null,
        (row.workspaceId as string | null) ?? null,
        (row.taskId as string | null) ?? null,
        (row.runId as string | null) ?? null,
        (row.payload as string | null) ?? null,
        (row.createdAt as string) ?? "2026-08-29T00:00:00.000Z",
      );
    const rows = await listDomainEventsSince();
    return rows[rows.length - 1] as unknown as Record<string, unknown>;
  }

  it("parses a JSON object payload", async () => {
    expect((await readBack({ payload: JSON.stringify({ action: "save" }) })).payload).toEqual({
      action: "save",
    });
  });

  it("drops a payload that is valid JSON but not an object", async () => {
    // An array or a scalar would break every consumer that spreads the
    // payload; the reader refuses it rather than passing it through.
    expect((await readBack({ payload: "[1,2]" })).payload).toBeUndefined();
    expect((await readBack({ payload: "42" })).payload).toBeUndefined();
  });

  it("drops an unparseable payload instead of throwing", async () => {
    // A half-written row must not take out the whole page for every consumer.
    expect((await readBack({ payload: "{not json" })).payload).toBeUndefined();
  });

  it("drops a blank payload", async () => {
    expect((await readBack({ payload: "   " })).payload).toBeUndefined();
  });

  it("reads an empty-string optional id as absent", async () => {
    // The column is nullable but nothing stops an empty string; `jobId: ""`
    // would otherwise match a filter no job can satisfy.
    const event = await readBack({ jobId: "", workspaceId: "  ", taskId: "task-1" });
    expect(event.jobId).toBeUndefined();
    expect(event.workspaceId).toBeUndefined();
    expect(event.taskId).toBe("task-1");
  });
});

describe("createDomainEventStoreSink", () => {
  it("is the inline sink named sqlite-store", () => {
    const sink = createDomainEventStoreSink();
    // Inline is what makes the durable row exist before any subscriber reacts;
    // the name is what appears in the bus's failure warning.
    expect(sink.name).toBe("sqlite-store");
    expect(sink.mode).toBe("inline");
  });

  it("appends the event it is handed and resolves to undefined", async () => {
    const sink = createDomainEventStoreSink();
    await expect(sink.handle(mkEvent({ entityId: "sunk" }))).resolves.toBeUndefined();

    const rows = await listDomainEventsSince();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.entityId).toBe("sunk");
  });
});
