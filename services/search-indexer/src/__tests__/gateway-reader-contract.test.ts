/**
 * Consumer half of the runtime session-reader contract.
 *
 * This file's fixtures are NOT hand-written. They come from
 * search-indexer/contracts/gateway-session-reader/contract.json, which the runtime suite
 * checks its live HTTP responses against. That is the whole point: on
 * 2026-08-04 the runtime stopped sending `reportEntryId`, this package's own
 * fixtures kept serving the retired shape, the suite stayed green, and full
 * reindex was silently dead for twelve days.
 *
 * When the runtime suite fails and someone updates the contract, these tests
 * are what tell them whether the parser has to move too. Never paste a payload
 * in here by hand — take it from the contract, or the fixture stops being
 * evidence about the real wire.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createGatewayHistoryReader } from "../gateway-client.js";
// Shared with runtime/src/gateway/session-reader-contract.test.ts so the two
// services cannot drift in how they read the contract.
import { checkShape } from "../../contracts/gateway-session-reader/check-shape.mjs";

const CONTRACT_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "contracts",
  "gateway-session-reader",
  "contract.json",
);

type EndpointContract = { shape: Record<string, unknown>; sample: unknown };

const contract = JSON.parse(readFileSync(CONTRACT_PATH, "utf8")) as {
  endpoints: Record<string, EndpointContract>;
};

const SESSION_KEY = "agent:main:main";

/**
 * Drive the real client against the contract samples. The reader is only
 * reachable over HTTP, so a stub server replays the recorded payload for
 * whichever endpoint is asked for — the parsing under test is production code.
 */
async function readThroughRealClient<T>(
  serve: (pathname: string) => unknown,
  call: (reader: ReturnType<typeof createGatewayHistoryReader>) => Promise<T>,
): Promise<T> {
  const http = await import("node:http");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const tokenDir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-token-"));
  const tokenFile = path.join(tokenDir, "history-read.token");
  // Must satisfy the client's `ek_` + 43 char credential pattern.
  fs.writeFileSync(tokenFile, `ek_${"a".repeat(43)}`, { mode: 0o600 });

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(serve(pathname)));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (typeof address === "string" || address === null) throw new Error("no port");

  try {
    const reader = createGatewayHistoryReader({
      baseUrl: `http://127.0.0.1:${address.port}`,
      apiKeyFile: tokenFile,
      timeoutMs: 5_000,
    });
    return await call(reader);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tokenDir, { recursive: true, force: true });
  }
}

describe("gateway session-reader wire contract", () => {
  it("parses the recorded catalog payload through the real client", async () => {
    const page = await readThroughRealClient(
      () => contract.endpoints.catalog.sample,
      (reader) => reader.listCatalogPage(),
    );
    expect(page.sessions).toHaveLength(1);
    expect(page.sessions[0]).toMatchObject({
      sessionKey: SESSION_KEY,
      sessionId: "sess-main",
      lineage: null,
      title: null,
      excluded: false,
    });
    expect(page.sessions[0]?.rev).toBeTruthy();
    expect(page.nextCursor).toBeUndefined();
    // The gateway says it marks the rows search leaves out; the v6 rebuild waits for this.
    expect(page.searchableMarks).toBe(true);
  });

  it("reads phoneCalls only as true, and its absence as nothing said", async () => {
    const sample = contract.endpoints.catalog.sample as { sessions: Array<Record<string, unknown>> };
    const phoneCallsFor = async (extra: Record<string, unknown>) => {
      const page = await readThroughRealClient(
        () => ({ ...sample, sessions: [{ ...sample.sessions[0], ...extra }] }),
        (reader) => reader.listCatalogPage(),
      );
      return page.sessions[0]?.phoneCalls;
    };
    expect(await phoneCallsFor({ phoneCalls: true })).toBe(true);
    expect(await phoneCallsFor({})).toBeUndefined();
    expect(await phoneCallsFor({ phoneCalls: false })).toBeUndefined();
  });

  it("parses the recorded history payload and keeps the durable locator", async () => {
    const page = await readThroughRealClient(
      () => contract.endpoints.history.sample,
      (reader) => reader.readHistoryPage(SESSION_KEY, 0),
    );
    expect(page.sessionKey).toBe(SESSION_KEY);
    expect(page.totalCount).toBe(1);
    expect(page.latestSeq).toBe(1);
    expect(page.hasMore).toBe(false);
    expect(page.lineage).toBeTruthy();
    // The indexer builds every message document id from this locator, so its
    // survival through parsing is the part that matters.
    const locator = page.items[0]?.__playerOne as Record<string, unknown>;
    expect(locator).toMatchObject({ id: "015393fd", seq: 1 });
    expect(typeof locator.ts).toBe("number");
    // How far the forward page inspected, suppressed rows included.
    expect(page.throughSeq).toBe(1);
  });

  it("parses a history page from a gateway built before throughSeq", async () => {
    // Optional in the contract because the indexer and the gateway deploy
    // separately: an indexer must keep paging an older gateway on item seqs.
    const sample = JSON.parse(JSON.stringify(contract.endpoints.history.sample)) as Record<string, unknown>;
    delete sample.throughSeq;

    const page = await readThroughRealClient(
      () => sample,
      (reader) => reader.readHistoryPage(SESSION_KEY, 0),
    );
    expect(page).not.toHaveProperty("throughSeq");
    expect(page.latestSeq).toBe(1);
    expect(page.items).toHaveLength(1);
  });

  it("parses both a detailed and a detail-less report row", async () => {
    const response = await readThroughRealClient(
      () => contract.endpoints.reports.sample,
      (reader) => reader.readReports(SESSION_KEY),
    );
    expect(response.skippedReports).toEqual([]);
    expect(response.reports).toHaveLength(2);

    const detailed = response.reports.find((row) => row.operationId === "operation-1");
    expect(detailed).toBeDefined();
    expect(detailed?.compactionEntryId).toBe("compaction-entry-1");
    expect(detailed?.coveredRange).toMatchObject({
      firstEntryId: "entry-1",
      lastEntryId: "entry-4",
      firstTurnNo: 1,
      lastTurnNo: 2,
      fromTs: 1_754_130_001_000,
      toTs: 1_754_130_004_000,
    });

    // A detail-less compaction: the runtime sends null for every range field.
    // The client maps null turn numbers to ABSENT keys rather than nulls, which
    // is the impedance mismatch the two type declarations quietly disagree on —
    // pin it so neither side "tidies" it away.
    const detailLess = response.reports.find((row) => row.operationId === "operation-2");
    expect(detailLess).toBeDefined();
    expect(detailLess?.coveredRange.firstEntryId).toBeNull();
    expect(detailLess?.coveredRange.fromTs).toBeNull();
    expect(detailLess?.coveredRange).not.toHaveProperty("firstTurnNo");
    expect(detailLess?.coveredRange).not.toHaveProperty("lastTurnNo");
  });

  it("agrees with the gateway suite about what the contract says", () => {
    // Same checker, same file, both sides. If this fails the contract is
    // self-inconsistent and the runtime suite is failing for the same reason.
    for (const [name, endpoint] of Object.entries(contract.endpoints)) {
      expect(checkShape(endpoint.sample, endpoint.shape), `${name} sample`).toEqual([]);
    }
  });

  it("still fails loudly if the gateway drops a field this parser requires", async () => {
    // The 2026-08-04 regression replayed: a report row without the compaction
    // entry id must be SKIPPED and named, never silently indexed and never
    // allowed to abort the sweep.
    const sample = JSON.parse(JSON.stringify(contract.endpoints.reports.sample)) as {
      reports: Array<Record<string, unknown>>;
    };
    for (const row of sample.reports) delete row.compactionEntryId;

    const response = await readThroughRealClient(
      () => sample,
      (reader) => reader.readReports(SESSION_KEY),
    );
    expect(response.reports).toEqual([]);
    expect(response.skippedReports).toHaveLength(2);
    expect(response.skippedReports.map((skip) => skip.reason)).toEqual([
      "report_compaction_entry_id_invalid",
      "report_compaction_entry_id_invalid",
    ]);
    // Named by operationId so a run summary can point at the offending rows.
    expect(response.skippedReports.map((skip) => skip.ref)).toEqual([
      "operation-2",
      "operation-1",
    ]);
  });
});
