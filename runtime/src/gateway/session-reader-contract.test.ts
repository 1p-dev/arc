/**
 * Producer half of the runtime session-reader contract.
 *
 * The search indexer is a separate service that mirrors this HTTP surface's
 * wire shape in its own parser. On 2026-08-04 the runtime re-sourced compaction
 * reports from native entries, dropped `reportEntryId`, and every runtime-side
 * caller kept working while the indexer's parser threw on every session that
 * had a report — silently disabling full reindex for twelve days. Nothing
 * failed, because the indexer's fixtures still described the retired shape and
 * this suite only ever asserted subsets with `toMatchObject`.
 *
 * So this test asserts the shape EXACTLY, against a contract file the consumer
 * suite reads too. If you change what these endpoints emit, this test fails:
 * update services/search-indexer/contracts/gateway-session-reader/contract.json, and the
 * search-indexer contract test will then tell you whether its parser needs to
 * move with you. Do not relax an `exact` node to make this pass.
 */
import { existsSync, readFileSync } from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
// The contract lives with the consumer (it is consumer-driven, and the
// search-indexer image builds from its own package directory). The checker is
// shared with services/search-indexer/src/__tests__/gateway-reader-contract.test.ts
// so the two services cannot drift in how they read the contract.
import { checkShape } from "../../../services/search-indexer/contracts/gateway-session-reader/check-shape.mjs";
import { appendAssistantMessageToSessionTranscript } from "../config/sessions/transcript.js";
import { closePlayerOneDb, getPlayerOneDb } from "../player-one-db/database.js";
import { closePhoneLinesStore, insertCall, setPhoneLinesDbPathForTests } from "../voice/telephony/line-store.js";
import { createApiKey } from "./api-keys-store.js";
import { testState } from "./test-helpers.mocks.js";
import { createGatewaySuiteHarness, installGatewayTestHooks, writeSessionStore } from "./test-helpers.server.js";

installGatewayTestHooks();

// Repointed when the root chore edc6e0ff5 moved the tree to `services/`. This
// is a read BY PATH, so it does not fail like a stale import does: nothing here
// is resolved at build time, and a wrong path only shows up as an ENOENT at
// collection -- or, worse, as a suite that quietly stops guarding anything if
// the read is ever made forgiving. The static `check-shape.mjs` import above
// already pointed at `services/`; only this hand-built path lagged.
const CONTRACT_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "services",
  "search-indexer",
  "contracts",
  "gateway-session-reader",
);
const CONTRACT_FILE = path.join(CONTRACT_DIR, "contract.json");

type EndpointContract = {
  shape: Record<string, unknown>;
  sample: unknown;
};

const contract = JSON.parse(readFileSync(CONTRACT_FILE, "utf8")) as {
  endpoints: Record<string, EndpointContract>;
};

const SESSION_KEY = "agent:main:main";
const cleanupDirs: string[] = [];

afterEach(async () => {
  await Promise.all(cleanupDirs.splice(0).map((dir) => fsp.rm(dir, { recursive: true, force: true })));
});

function historyReadHeader(): Record<string, string> {
  const { token } = createApiKey({
    name: `contract-history-read-${Date.now()}`,
    scopes: ["history.read"],
  });
  return { Authorization: `Bearer ${token}` };
}

/**
 * Seed one session with a transcript message and two compaction reports: one
 * fully detailed, one detail-less. The detail-less row is the case that proves
 * every covered-range field really is nullable on the wire.
 */
async function seedReaderFixture(): Promise<void> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "session-reader-contract-"));
  cleanupDirs.push(dir);
  const storePath = path.join(dir, "sessions.json");
  testState.sessionStorePath = storePath;
  await writeSessionStore({
    entries: { main: { sessionId: "sess-main", updatedAt: Date.now() } },
    storePath,
  });
  const appended = await appendAssistantMessageToSessionTranscript({
    sessionKey: SESSION_KEY,
    text: "contract probe body",
    storePath,
  });
  expect(appended.ok).toBe(true);
}

function seedReports(): void {
  const insert = getPlayerOneDb().prepare(
    `INSERT INTO compaction_reports
       (sessionKey, operationId, reportEntryId, compactionEntryId, firstEntryId,
        lastEntryId, firstTurnNo, lastTurnNo, fromTs, toTs, report, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insert.run(
    SESSION_KEY,
    "operation-1",
    null,
    "compaction-entry-1",
    "entry-1",
    "entry-4",
    1,
    2,
    1_754_130_001_000,
    1_754_130_004_000,
    "The compacted report",
    "2026-08-02T10:00:00.000Z",
  );
  insert.run(
    SESSION_KEY,
    "operation-2",
    null,
    "compaction-entry-2",
    null,
    null,
    null,
    null,
    null,
    null,
    "A detail-less report",
    "2026-08-02T11:00:00.000Z",
  );
}

describe("gateway session-reader wire contract", () => {
  test("catalog, history and reports match the shape the search indexer parses", async () => {
    await seedReaderFixture();
    // The harness reset unlinks the state dir between tests, so a cached
    // getPlayerOneDb() handle would point at a deleted inode and the seeded reports
    // would be invisible to the server. Drop it, start the runtime, then seed.
    closePlayerOneDb();
    const harness = await createGatewaySuiteHarness();
    seedReports();

    try {
      const headers = historyReadHeader();
      const base = `http://127.0.0.1:${harness.port}`;
      const encoded = encodeURIComponent(SESSION_KEY);

      const responses: Record<string, unknown> = {};
      for (const [name, url] of [
        ["catalog", `${base}/sessions/catalog?limit=5`],
        ["history", `${base}/sessions/${encoded}/history?after=0&limit=10`],
        ["reports", `${base}/sessions/${encoded}/reports`],
      ] as const) {
        const response = await fetch(url, { headers });
        expect(response.status, `${name} endpoint status`).toBe(200);
        responses[name] = await response.json();
      }

      // Prove the fixture is exercising the surfaces, not empty envelopes.
      expect((responses.catalog as { sessions: unknown[] }).sessions.length).toBeGreaterThan(0);
      expect((responses.history as { items: unknown[] }).items.length).toBeGreaterThan(0);
      expect((responses.reports as { reports: unknown[] }).reports).toHaveLength(2);

      for (const [name, endpoint] of Object.entries(contract.endpoints)) {
        const violations = checkShape(responses[name], endpoint.shape);
        expect(
          violations,
          `live /${name} response broke the session-reader contract:\n  ${violations.join(
            "\n  ",
          )}\n\nUpdate services/search-indexer/contracts/gateway-session-reader/contract.json, then run the ` +
            `search-indexer contract test to see whether its parser must change too.`,
        ).toEqual([]);
      }
    } finally {
      await harness.close();
    }
  });

  test("the catalog names the chats phone calls were held in, and none while the call records cannot be read", async () => {
    await seedReaderFixture();
    closePlayerOneDb();
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "session-reader-calls-"));
    cleanupDirs.push(dir);
    setPhoneLinesDbPathForTests(path.join(dir, "phone-lines.db"));
    const harness = await createGatewaySuiteHarness();
    try {
      const catalog = async () => {
        const response = await fetch(`http://127.0.0.1:${harness.port}/sessions/catalog?limit=5`, {
          headers: historyReadHeader(),
        });
        const body = (await response.json()) as { sessions: Array<Record<string, unknown>> };
        expect(checkShape(body, contract.endpoints.catalog.shape)).toEqual([]);
        return body.sessions.find((row) => row.sessionKey === SESSION_KEY);
      };
      expect(await catalog()).not.toHaveProperty("phoneCalls");
      insertCall({
        id: "call_1",
        providerCallId: "vapi-1",
        lineId: "line_1",
        sessionKey: SESSION_KEY,
        transport: "telephony",
        direction: "inbound",
        startedAt: 1_000,
        lastTurnAt: 1_000,
      });
      expect(await catalog()).toMatchObject({ phoneCalls: true });

      closePhoneLinesStore();
      await fsp.writeFile(path.join(dir, "broken.db"), "not a database");
      setPhoneLinesDbPathForTests(path.join(dir, "broken.db"));
      expect(await catalog()).not.toHaveProperty("phoneCalls");
    } finally {
      await harness.close();
      closePhoneLinesStore();
      setPhoneLinesDbPathForTests(null);
    }
  });

  test("catalog and history agree on the revision of a session with no transcript", async () => {
    // #522. The two endpoints answered this case with DIFFERENT strings -- the
    // catalog with `missing:<sessionId>`, the history page with a bare
    // "missing" -- and the search indexer compares them for equality to decide
    // whether a session can be skipped. They never matched, so every such
    // session re-read its history on every hourly pass, indefinitely, with
    // nothing erroring and nothing upserted. On the tenant that was 1,210 of
    // 6,319 sessions.
    //
    // Neither endpoint was wrong on its own, which is why this survived: the
    // contract pins each response's SHAPE, and both were shapely. Only
    // comparing the two producers against EACH OTHER catches it.
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "session-reader-missing-"));
    cleanupDirs.push(dir);
    const storePath = path.join(dir, "sessions.json");
    testState.sessionStorePath = storePath;
    // A store entry whose transcript was never written: the session is real to
    // the store and absent from disk.
    await writeSessionStore({
      entries: { ghost: { sessionId: "sess-ghost", updatedAt: Date.now() } },
      storePath,
    });
    closePlayerOneDb();
    const harness = await createGatewaySuiteHarness();

    try {
      const headers = historyReadHeader();
      const base = `http://127.0.0.1:${harness.port}`;
      const ghostKey = "agent:main:ghost";

      const catalogResponse = await fetch(`${base}/sessions/catalog?sessionKey=${encodeURIComponent(ghostKey)}`, {
        headers,
      });
      expect(catalogResponse.status).toBe(200);
      const catalog = (await catalogResponse.json()) as {
        sessions: Array<{ sessionKey: string; rev: string }>;
      };
      expect(catalog.sessions).toHaveLength(1);

      const historyResponse = await fetch(`${base}/sessions/${encodeURIComponent(ghostKey)}/history?after=0&limit=10`, {
        headers,
      });
      expect(historyResponse.status).toBe(200);
      const history = (await historyResponse.json()) as { items: unknown[]; rev: string };

      // The fixture must actually be the no-transcript case, or this asserts nothing.
      expect(history.items).toHaveLength(0);
      expect(catalog.sessions[0].rev).toContain("missing");

      expect(
        history.rev,
        "the history and catalog endpoints must return the identical revision for " +
          "the same session; the indexer compares them for equality (#522)",
      ).toBe(catalog.sessions[0].rev);
    } finally {
      await harness.close();
    }
  });

  test("the contract file this suite reads is really there, at the path it names", () => {
    // CONTROL for the by-path read. Everything below asserts against `contract`,
    // so if the path were wrong this file would fail at import with an ENOENT
    // and never reach a test -- but that is luck, not design: it holds only
    // while the read stays strict. Assert the location and that what came back
    // is the contract, so a future "tolerate a missing file" change cannot turn
    // this suite into one that passes by having nothing to check.
    expect(existsSync(CONTRACT_FILE), `${CONTRACT_FILE} does not exist`).toBe(true);
    expect(Object.keys(contract.endpoints).toSorted()).toEqual(["catalog", "history", "reports"]);
  });

  test("the recorded samples still satisfy the contract they were captured under", () => {
    // Guards the contract file itself: a shape edit that its own samples no
    // longer satisfy is a typo, and would otherwise only surface as a confusing
    // failure in the consumer suite.
    for (const [name, endpoint] of Object.entries(contract.endpoints)) {
      expect(checkShape(endpoint.sample, endpoint.shape), `${name} sample`).toEqual([]);
    }
  });

  test("an exact node rejects a field the gateway silently stops sending", () => {
    // The 2026-08-04 regression in miniature: drop a key the consumer needs and
    // the contract must notice. If this ever passes with an empty violation
    // list, the checker has stopped guarding anything.
    const reports = contract.endpoints.reports;
    const mutated = JSON.parse(JSON.stringify(reports.sample)) as {
      reports: Array<Record<string, unknown>>;
    };
    for (const row of mutated.reports) {
      delete row.compactionEntryId;
    }
    expect(checkShape(mutated, reports.shape).join("\n")).toContain("compactionEntryId");

    const added = JSON.parse(JSON.stringify(reports.sample)) as {
      reports: Array<Record<string, unknown>>;
    };
    for (const row of added.reports) {
      row.reportEntryId = "report-entry-1";
    }
    expect(checkShape(added, reports.shape).join("\n")).toContain("undeclared key");
  });
});
