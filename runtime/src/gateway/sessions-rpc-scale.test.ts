import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { addSubagentRunForTests, resetSubagentRegistryForTests } from "../agents/subagent-registry.js";
import { clearConfigCache } from "../config/config.js";
import type { EasyConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import type { SessionsListParams } from "./protocol/index.js";
import {
  listSessionsFromStoreCooperatively,
  listSessionsPageCooperatively,
  loadCombinedSessionStoreForGateway,
  resolveGatewaySessionStoreTargets,
} from "./session-utils.js";
import { resolveSessionKeyFromResolveParams } from "./sessions-resolve.js";

/**
 * #727: the gateway session RPCs at scale.
 *
 * The three readers used to materialise every row of `sessions.db`, JSON-parse
 * it and canonicalise it per agent, synchronously on the event loop, to answer
 * requests that return a page or one row (about 600 ms at 7,000 sessions on
 * ai.host.example.com). These tests seed 10,000 sessions across three agents and assert
 * three things per RPC: the answer is the same as the pre-change implementation
 * on the same fixture, the call is under the wall-time budget, and no whole-map
 * read is observed.
 *
 * Two orderings changed deliberately and are pinned separately below, so the
 * equivalence comparison normalises them: rows with an identical `updatedAt` are
 * now ordered by `(agent_id, session_key)` rather than by the map's incidental
 * insertion order, and a row's `childSessions` come back in indexed order rather
 * than store-iteration order.
 */

const AGENTS = ["main", "codex", "claude"] as const;
const SESSION_COUNT = 10_002;
const PER_AGENT = SESSION_COUNT / AGENTS.length;
/**
 * Ceiling for the STORE work behind one served request, on this box under the
 * usual test-runner contention.
 *
 * It is deliberately a budget on the page query rather than on the whole
 * handler: what #727 owns is that the store is paged instead of materialised
 * (measured at 3.5 ms here, against 35 ms for the first cut that let SQLite sort
 * the whole store, and ~600 ms at 7,000 sessions for the whole-map read on
 * ai.host.example.com). What remains in the handler is the per-row transcript probe in
 * `buildGatewaySessionRow`, unchanged by this lane and now bounded by the page;
 * the test below pins that bound rather than folding it into this number.
 */
const WALL_TIME_BUDGET_MS = 20;

/** Runs in the registry while the listing suite runs. See `beforeEach`. */
const SUBAGENT_RUNS = 300;

let tempRoot: string;
let stateDir: string;
let cfg: EasyConfig;
let previousStateDir: string | undefined;

function storePathFor(agentId: string): string {
  return path.join(stateDir, "agents", agentId, "sessions", "sessions.json");
}

/**
 * Seed by writing each agent's legacy `sessions.json` and letting the store's
 * own one-time migration import it, which is far faster than 10,000 awaited
 * upserts and exercises the real import path.
 */
function seedStore(): void {
  for (const [agentIndex, agentId] of AGENTS.entries()) {
    const dir = path.dirname(storePathFor(agentId));
    fs.mkdirSync(dir, { recursive: true });
    const store: Record<string, SessionEntry> = {};
    for (let i = 0; i < PER_AGENT; i++) {
      const n = agentIndex * PER_AGENT + i;
      const uuid = `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
      const entry: SessionEntry = {
        sessionId: uuid,
        // Distinct timestamps: where two rows tie, WHICH of them falls inside a
        // page is genuinely different between the map order and the SQL order,
        // and that difference is the point of the tie-break test below rather
        // than something the equivalence comparison should be asked to absorb.
        updatedAt: 1_700_000_000_000 + n * 1_000,
        label: n % 7 === 0 ? `label-${n}` : undefined,
        subject: n % 11 === 0 ? `subject about widgets ${n}` : undefined,
        displayName: n % 13 === 0 ? `Display ${n}` : undefined,
        spawnedBy: n % 5 === 0 ? `agent:${agentId}:main` : undefined,
        parentSessionKey: n % 9 === 0 ? `agent:${agentId}:main` : undefined,
      } as SessionEntry;
      store[`agent:${agentId}:sess-${n}`] = entry;
    }
    // One bare key per agent, to exercise the canonicalisation prefix, plus the
    // main key each spawnedBy/parent points at.
    store[`agent:${agentId}:main`] = { sessionId: `main-${agentId}`, updatedAt: 1_700_000_000_000 } as SessionEntry;
    store[`bare-${agentId}`] = { sessionId: `bare-${agentId}`, updatedAt: 1_699_999_000_000 } as SessionEntry;
    // A cron run, which no listing may ever return.
    store[`agent:${agentId}:cron:nightly:run:abc`] = {
      sessionId: `cron-${agentId}`,
      updatedAt: 1_700_999_000_000,
    } as SessionEntry;
    // A child that records its parent by the BARE `main` alias rather than the
    // canonical key. The merged map canonicalised `spawnedBy` on the way in, so
    // a `spawnedBy` filter used to find it; the SQL filter has to as well.
    store[`agent:${agentId}:alias-child`] = {
      sessionId: `alias-child-${agentId}`,
      updatedAt: 1_700_998_000_000,
      spawnedBy: "main",
    } as SessionEntry;
    fs.writeFileSync(storePathFor(agentId), JSON.stringify(store), "utf8");
  }
}

beforeEach(() => {
  previousStateDir = process.env.EASY_STATE_DIR;
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sessions-rpc-scale-"));
  stateDir = path.join(tempRoot, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  process.env.EASY_STATE_DIR = stateDir;
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  resetSubagentRegistryForTests();
  // A live gateway's runs registry is not empty, and the per-row registry scans
  // this suite guards against cost `rows x runs`: with no runs they are free and
  // the regression is invisible.
  for (let i = 0; i < SUBAGENT_RUNS; i++) {
    addSubagentRunForTests({
      runId: `run-${i}`,
      childSessionKey: `agent:main:sess-${i * 7}`,
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: `task ${i}`,
      cleanup: "keep",
      createdAt: 1_700_000_000_000 + i,
      startedAt: 1_700_000_000_000 + i,
      // ENDED, deliberately. A run still going has its `runtimeMs` computed from
      // `Date.now()` at render time, so the same row read twice a millisecond
      // apart is not the same row, and the equivalence comparisons below would
      // be measuring the clock. Ending them changes nothing about the cost these
      // runs exist to guard: the per-row lookups scanned every run regardless.
      endedAt: 1_700_000_100_000 + i,
      outcome: { status: "ok" },
    } as Parameters<typeof addSubagentRunForTests>[0]);
  }
  clearConfigCache();
  seedStore();
  cfg = {
    session: { mainKey: "main", store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json") },
    agents: { list: AGENTS.map((id, i) => ({ id, default: i === 0 })) },
  } as EasyConfig;
});

afterEach(() => {
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  if (previousStateDir === undefined) {
    delete process.env.EASY_STATE_DIR;
  } else {
    process.env.EASY_STATE_DIR = previousStateDir;
  }
  clearConfigCache();
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    // best effort
  }
});

/** The pre-change implementation, kept here only to compare against. */
async function legacyList(opts: SessionsListParams) {
  const { storePath, store } = loadCombinedSessionStoreForGateway(cfg);
  return await listSessionsFromStoreCooperatively({ cfg, storePath, store, opts });
}

/** Normalise away the two deliberate ordering changes before comparing. */
function normalise(result: Awaited<ReturnType<typeof legacyList>>) {
  return {
    total: result.total,
    count: result.count,
    path: result.path,
    defaults: result.defaults,
    sessions: [...result.sessions]
      .map((session) => ({ ...session, childSessions: session.childSessions?.toSorted() }))
      .toSorted((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.key.localeCompare(b.key)),
  };
}

describe(`sessions.list at ${SESSION_COUNT} sessions`, () => {
  const cases: Array<{ name: string; opts: SessionsListParams }> = [
    { name: "unfiltered first page", opts: { limit: 20 } },
    { name: "second page", opts: { limit: 20, skip: 20 } },
    { name: "one agent", opts: { limit: 25, agentId: "codex" } },
    { name: "spawnedBy", opts: { limit: 25, spawnedBy: "agent:main:main" } },
    { name: "label", opts: { limit: 5, label: "label-14" } },
    { name: "time window", opts: { limit: 30, updatedAfter: 1_700_000_500_000, updatedBefore: 1_700_000_800_000 } },
    { name: "includeGlobal + includeUnknown", opts: { limit: 20, includeGlobal: true, includeUnknown: true } },
  ];

  for (const { name, opts } of cases) {
    test(`${name}: identical to the whole-map implementation`, async () => {
      const [before, after] = [await legacyList(opts), await listSessionsPageCooperatively({ cfg, opts })];
      expect(normalise(after)).toEqual(normalise(before));
    });
  }

  test("a spawnedBy filter still finds a child that recorded its parent as a bare alias", async () => {
    // `canonicalizeSpawnedByForAgent` turned the stored `main` into the agent's
    // canonical main key inside the merged map. Comparing the raw column instead
    // would lose this child silently, which is the whole reason the filter
    // canonicalises in SQL and resolves the alias in JavaScript.
    const result = await listSessionsPageCooperatively({
      cfg,
      opts: { limit: 20, spawnedBy: "agent:codex:main" },
    });
    expect(result.sessions.map((s) => s.key)).toContain("agent:codex:alias-child");
    expect(result.sessions.map((s) => s.key)).not.toContain("agent:main:alias-child");
  });

  test("never returns a cron run session", async () => {
    const result = await listSessionsPageCooperatively({ cfg, opts: { limit: 500 } });
    expect(result.sessions.some((s) => s.key.includes(":cron:"))).toBe(false);
  });

  test("rows with an identical updatedAt are ordered deterministically (the one ordering change)", async () => {
    // The map version left ties in `Object.entries` insertion order, which was
    // rowid order within an agent and target order across agents -- incidental,
    // and different between two stores holding the same sessions. The SQL order
    // is `updated_at DESC, agent_id DESC, session_key DESC`, which is stable.
    const result = await listSessionsPageCooperatively({ cfg, opts: { limit: 60 } });
    const again = await listSessionsPageCooperatively({ cfg, opts: { limit: 60 } });
    expect(again.sessions.map((s) => s.key)).toEqual(result.sessions.map((s) => s.key));
    for (let i = 1; i < result.sessions.length; i++) {
      const prev = result.sessions[i - 1];
      const cur = result.sessions[i];
      expect(prev.updatedAt ?? 0).toBeGreaterThanOrEqual(cur.updatedAt ?? 0);
      if ((prev.updatedAt ?? 0) === (cur.updatedAt ?? 0)) {
        expect(prev.key.localeCompare(cur.key)).toBeGreaterThan(0);
      }
    }
  });

  test("a page boundary inside a tie group does not lose or repeat a session", async () => {
    const first = await listSessionsPageCooperatively({ cfg, opts: { limit: 30 } });
    const second = await listSessionsPageCooperatively({ cfg, opts: { limit: 30, skip: 30 } });
    const keys = [...first.sessions, ...second.sessions].map((s) => s.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(first.total).toBe(second.total);
  });

  test("the store work is a page, not a scan, and it stays inside the budget", async () => {
    const sessions = await import("../config/sessions.js");
    const wholeRead = vi.spyOn(sessions, "loadSessionStore");
    // Warm the migration and the statement cache: the budget is about serving a
    // request, not about the one-time legacy import.
    await listSessionsPageCooperatively({ cfg, opts: { limit: 20 } });
    wholeRead.mockClear();

    const targets = resolveGatewaySessionStoreTargets(cfg);
    const started = performance.now();
    const page = sessions.listCombinedSessionEntriesPage({
      targets,
      filter: { includeGlobal: false, includeUnknown: false },
      page: { limit: 20, offset: 0 },
    });
    const elapsed = performance.now() - started;

    expect(page.rows).toHaveLength(20);
    expect(page.total).toBeGreaterThan(SESSION_COUNT);
    expect(wholeRead).not.toHaveBeenCalled();
    expect(elapsed).toBeLessThan(WALL_TIME_BUDGET_MS);
    wholeRead.mockRestore();
  });

  test("the transcript probes are bounded by the page, not by the store", async () => {
    // What is left in a served call after #727 is per-ROW work in
    // `buildGatewaySessionRow`: when a session has no stored usage fields it
    // probes its transcript. That is unchanged behaviour and it is why the whole
    // handler costs more than the query does -- but it now runs once per
    // RETURNED row instead of once per row in the store, which at 10,002
    // sessions is the difference between 20 probes and 10,002.
    const fsModule = await import("./session-utils.fs.js");
    const probe = vi.spyOn(fsModule, "readLatestSessionUsageFromTranscript");
    await listSessionsPageCooperatively({ cfg, opts: { limit: 20 } });
    probe.mockClear();
    await listSessionsPageCooperatively({ cfg, opts: { limit: 20 } });
    expect(probe.mock.calls.length).toBeLessThanOrEqual(20);
    probe.mockRestore();
  });

  test("a served call never reads the whole store", async () => {
    const sessions = await import("../config/sessions.js");
    const spy = vi.spyOn(sessions, "loadSessionStore");
    await listSessionsPageCooperatively({ cfg, opts: { limit: 20 } });
    spy.mockClear();
    await listSessionsPageCooperatively({ cfg, opts: { limit: 20 } });
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe("an unbounded listing costs no more per row than the whole-map read did", () => {
  /**
   * The regression this guards, found on mai at 6,149 rows: `sessions.list {}`
   * went from 791 ms to 3,959 ms, about 0.65 ms per returned row against 0.13
   * before. It was not the SQL. `listSubagentRunsForController` and
   * `getSubagentRunByChildSessionKey` each take a fresh copy of the runs map and
   * scan it, and the first cut of #727 called them once per row instead of using
   * the registry's bulk view -- `2 x rows x runs`, which a CPU profile put at
   * 3.85 s of a 14.06 s listing.
   *
   * The assertion is a RATIO against the implementation this replaced, measured
   * on the same fixture in the same process, because an absolute millisecond
   * ceiling on a shared box measures the box.
   */
  async function perRowMs(run: () => Promise<{ count: number }>): Promise<number> {
    await run(); // warm
    const started = performance.now();
    const result = await run();
    return (performance.now() - started) / Math.max(1, result.count);
  }

  test("per-row cost is at most the whole-map implementation's", async () => {
    const after = await perRowMs(() => listSessionsPageCooperatively({ cfg, opts: {} }));
    const before = await perRowMs(async () => {
      const { storePath, store } = loadCombinedSessionStoreForGateway(cfg);
      return await listSessionsFromStoreCooperatively({ cfg, storePath, store, opts: {} });
    });
    // Generous headroom for scheduling noise; the defect was 5x, not 1.5x.
    expect(after).toBeLessThanOrEqual(before * 1.5);
  });

  test("per-row cost does not grow with page size", async () => {
    const small = await perRowMs(() => listSessionsPageCooperatively({ cfg, opts: { limit: 200 } }));
    const large = await perRowMs(() => listSessionsPageCooperatively({ cfg, opts: {} }));
    expect(large).toBeLessThanOrEqual(small * 2);
  });

  test("the registry is consulted once per listing, not once per row", async () => {
    const registry = await import("../agents/subagent-registry.js");
    const perController = vi.spyOn(registry, "listSubagentRunsForController");
    const perChild = vi.spyOn(registry, "getSubagentRunByChildSessionKey");
    await listSessionsPageCooperatively({ cfg, opts: { limit: 500 } });
    expect(perController).not.toHaveBeenCalled();
    expect(perChild).not.toHaveBeenCalled();
    perController.mockRestore();
    perChild.mockRestore();
  });

  test("an unbounded listing yields, so no single stretch blocks the loop", async () => {
    // Measure the longest gap between macrotask turns while the listing runs: a
    // synchronous page materialisation shows up here as one long stretch even
    // though the total stays the same.
    let longestGapMs = 0;
    let last = performance.now();
    let stop = false;
    const tick = () => {
      const nowMs = performance.now();
      longestGapMs = Math.max(longestGapMs, nowMs - last);
      last = nowMs;
      if (!stop) {
        setTimeout(tick, 0);
      }
    };
    setTimeout(tick, 0);
    await listSessionsPageCooperatively({ cfg, opts: {} });
    stop = true;
    expect(longestGapMs).toBeLessThan(250);
  });

  for (const limit of [undefined, 200, 1000] as const) {
    test(`limit ${limit ?? "absent"} returns a consistent page and total`, async () => {
      const result = await listSessionsPageCooperatively({ cfg, opts: limit === undefined ? {} : { limit } });
      expect(result.total).toBeGreaterThan(SESSION_COUNT);
      expect(result.count).toBe(result.sessions.length);
      expect(result.count).toBe(limit === undefined ? result.total : Math.min(limit, result.total));
      expect(new Set(result.sessions.map((session) => session.key)).size).toBe(result.count);
      for (let i = 1; i < result.sessions.length; i++) {
        expect(result.sessions[i - 1].updatedAt ?? 0).toBeGreaterThanOrEqual(result.sessions[i].updatedAt ?? 0);
      }
    });
  }

  test("limit 0 clamps to one row, exactly as the map version clamped it", async () => {
    // Both implementations clamp with `Math.max(1, ...)`, so a zero limit asks
    // for one row, never for none. Pinned because a SQL `LIMIT 0` would silently
    // mean "no rows" instead, and the RPC schema (`minimum: 1`) rejects zero
    // before it ever reaches here, so only a direct caller would find out.
    const zero = await listSessionsPageCooperatively({ cfg, opts: { limit: 0 } });
    const one = await listSessionsPageCooperatively({ cfg, opts: { limit: 1 } });
    expect(zero.sessions.map((s) => s.key)).toEqual(one.sessions.map((s) => s.key));
  });

  test("a row's childSessions are ordered by key, deterministically (the second ordering change)", async () => {
    // The map version left `childSessions` in store-iteration order; the indexed
    // reverse lookup returns them ordered by (agent, key). Deterministic where
    // the old order was incidental, and pinned here alongside the updatedAt
    // tie-break it sits beside.
    const result = await listSessionsPageCooperatively({ cfg, opts: { limit: 400, spawnedBy: "agent:main:main" } });
    const parent = await listSessionsPageCooperatively({ cfg, opts: { key: "agent:main:main" } });
    const children = parent.sessions[0]?.childSessions ?? [];
    expect(children.length).toBeGreaterThan(1);
    // One rule for the whole array, registry runs and store children alike.
    expect(children).toEqual(children.toSorted());
    // The bare-alias child is in there, and sorts by its CANONICAL key: it is
    // stored as `alias-child`, which orders differently from `agent:main:...`.
    expect(children).toContain("agent:main:alias-child");
    expect(result.sessions.length).toBeGreaterThan(0);

    const again = await listSessionsPageCooperatively({ cfg, opts: { key: "agent:main:main" } });
    expect(again.sessions[0]?.childSessions).toEqual(children);
  });
});

describe(`sessions.resolve at ${SESSION_COUNT} sessions`, () => {
  test("resolves by label with a point query, not a scan", async () => {
    const utils = await import("../config/sessions.js");
    const spy = vi.spyOn(utils, "loadSessionStore");
    const first = await resolveSessionKeyFromResolveParams({ cfg, p: { label: "label-14" } });
    spy.mockClear();
    const started = performance.now();
    const result = await resolveSessionKeyFromResolveParams({ cfg, p: { label: "label-14" } });
    const elapsed = performance.now() - started;
    expect(result).toEqual(first);
    expect(result).toEqual({ ok: true, key: "agent:main:sess-14" });
    expect(spy).not.toHaveBeenCalled();
    expect(elapsed).toBeLessThan(WALL_TIME_BUDGET_MS);
    spy.mockRestore();
  });

  test("resolves by sessionId with a point query, not a scan", async () => {
    const utils = await import("../config/sessions.js");
    const target = "00004242-0000-4000-8000-000000000000";
    await resolveSessionKeyFromResolveParams({ cfg, p: { sessionId: target } });
    const spy = vi.spyOn(utils, "loadSessionStore");
    const started = performance.now();
    const result = await resolveSessionKeyFromResolveParams({ cfg, p: { sessionId: target } });
    const elapsed = performance.now() - started;
    expect(result).toEqual({ ok: true, key: "agent:codex:sess-4242" });
    expect(spy).not.toHaveBeenCalled();
    expect(elapsed).toBeLessThan(WALL_TIME_BUDGET_MS);
    spy.mockRestore();
  });

  test("resolves by a canonical key given in the sessionId slot", async () => {
    const result = await resolveSessionKeyFromResolveParams({ cfg, p: { sessionId: "agent:claude:sess-7000" } });
    expect(result).toEqual({ ok: true, key: "agent:claude:sess-7000" });
  });

  test("reports an unknown label and an unknown sessionId the way it always did", async () => {
    expect(await resolveSessionKeyFromResolveParams({ cfg, p: { label: "nope" } })).toMatchObject({ ok: false });
    expect(await resolveSessionKeyFromResolveParams({ cfg, p: { sessionId: "nope" } })).toMatchObject({ ok: false });
  });
});

describe("the page query keeps its plan", () => {
  test("the rows query scans the recency index and never sorts", async () => {
    const { dbExplainForTests } = await import("../config/sessions/sessions-db.js");
    const targets = resolveGatewaySessionStoreTargets(cfg);
    // Warm the migration so the namespaces exist.
    await listSessionsPageCooperatively({ cfg, opts: { limit: 1 } });
    const plan = dbExplainForTests(
      {
        namespaces: targets.map((target) => ({ namespace: target.agentId, agentPrefix: target.agentId })),
        includeGlobal: false,
        includeUnknown: false,
      },
      { limit: 20 },
    );
    const rowsPlan = plan.filter((line) => line.startsWith("rows:")).join(" ");
    // A TEMP B-TREE here means the page is sorting the whole store again, which
    // is the 35ms-per-call regression this INDEXED BY exists to prevent.
    expect(rowsPlan).toContain("idx_sessions_recency");
    expect(rowsPlan).not.toContain("TEMP B-TREE");
  });
});

describe("what sessions.list search matches", () => {
  test("the stored fields, pinned -- and not a transcript-derived title", async () => {
    // Needles with no longer sibling in the fixture (`widgets 11` would also
    // match `widgets 1199`), so each assertion is about the FIELD being
    // searched, not about which row won a page.
    const matched = async (search: string) =>
      (await listSessionsPageCooperatively({ cfg, opts: { limit: 5, search } })).sessions.map((session) => session.key);

    // subject, on rows where n % 11 === 0
    expect(await matched("widgets 3333")).toEqual(["agent:main:sess-3333"]);
    // displayName, on rows where n % 13 === 0
    expect(await matched("Display 9997")).toEqual(["agent:claude:sess-9997"]);
    // label, on rows where n % 7 === 0
    expect(await matched("label-9996")).toEqual(["agent:claude:sess-9996"]);
    // the canonical session key itself
    expect(await matched("sess-4242")).toEqual(["agent:codex:sess-4242"]);
    // sessionId
    expect(await matched("00004242-0000-4000-8000-000000000000")).toEqual(["agent:codex:sess-4242"]);
    // and a needle that appears in NO stored field matches nothing, which is the
    // half that says derived titles are out: every session has a first message,
    // and none of them is reachable this way.
    expect(await matched("this text is in no stored field")).toEqual([]);
  });

  test("regex search runs in SQLite and is case-insensitive", async () => {
    const result = await listSessionsPageCooperatively({
      cfg,
      opts: { limit: 10, search: "^agent:codex:sess-424[0-9]$", regex: true },
    });
    expect(result.sessions.length).toBeGreaterThan(0);
    for (const session of result.sessions) {
      expect(session.key).toMatch(/^agent:codex:sess-424\d$/);
    }
    const insensitive = await listSessionsPageCooperatively({
      cfg,
      opts: { limit: 5, search: "^display 9997$", regex: true },
    });
    expect(insensitive.sessions.map((s) => s.key)).toEqual(["agent:claude:sess-9997"]);
  });

  test("an invalid regex returns nothing rather than failing the listing", async () => {
    const result = await listSessionsPageCooperatively({ cfg, opts: { limit: 5, search: "([", regex: true } });
    expect(result.sessions).toEqual([]);
  });

  test("a literal % in a substring search stays literal", async () => {
    const result = await listSessionsPageCooperatively({ cfg, opts: { limit: 5, search: "%" } });
    expect(result.sessions).toEqual([]);
  });
});

describe("the key point filter", () => {
  test("returns exactly that row without a page or a count", async () => {
    const utils = await import("../config/sessions.js");
    await listSessionsPageCooperatively({ cfg, opts: { key: "agent:main:sess-3" } });
    const spy = vi.spyOn(utils, "loadSessionStore");
    const started = performance.now();
    const result = await listSessionsPageCooperatively({ cfg, opts: { key: "agent:main:sess-3" } });
    const elapsed = performance.now() - started;
    expect(result.sessions.map((s) => s.key)).toEqual(["agent:main:sess-3"]);
    expect(result.total).toBe(1);
    expect(spy).not.toHaveBeenCalled();
    expect(elapsed).toBeLessThan(WALL_TIME_BUDGET_MS);
    spy.mockRestore();
  });

  test("an unknown key is an empty result, not an error", async () => {
    const result = await listSessionsPageCooperatively({ cfg, opts: { key: "agent:main:nope" } });
    expect(result.sessions).toEqual([]);
    expect(result.total).toBe(0);
  });
});
