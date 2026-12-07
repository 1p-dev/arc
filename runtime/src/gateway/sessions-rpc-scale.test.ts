import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import anthropicPlugin from "../../extensions/anthropic/index.js";
import ollamaPlugin from "../../extensions/ollama/index.js";
import playerOneModelsPlugin from "../../extensions/player-one-models/index.js";
import { useBundledProviderPlugins } from "../../test/helpers/bundled-provider-plugins.js";
import { closeProvidersStore, setProvidersDbPathForTests, upsertProvider } from "../agents/providers/store.js";
import * as routerModule from "../agents/routing/router.js";
import { flushRouterCaches } from "../agents/routing/router.js";
import {
  closeRoutingStore,
  setModelSwitch,
  setRoutingDbPathForTests,
  writeRoutingTable,
} from "../agents/routing/store.js";
import { resolveStoredSubagentCapabilities } from "../agents/subagent-capabilities.js";
import { addSubagentRunForTests, resetSubagentRegistryForTests } from "../agents/subagent-registry.js";
import { clearConfigCache } from "../config/config.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import {
  countSessionEntries,
  getSessionEntry,
  listExpiredCronRunEntries,
  resolveSessionEntryAnyNamespace,
  updateSessionStoreKeys,
} from "../config/sessions.js";
import * as sessionsDb from "../config/sessions/sessions-db.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { isCronRunSessionKey, parseAgentSessionKey } from "../sessions/session-key-utils.js";
import type { SessionsListParams } from "./protocol/index.js";
import { clearSessionTranscriptKeyCache, resolveSessionKeyForTranscriptFile } from "./session-transcript-key.js";
import { resolveGatewaySessionStoreTarget } from "./session-utils.js";
import {
  listSessionsFromStoreCooperatively,
  listSessionsPageCooperatively,
  loadCombinedSessionStoreForGateway,
  resolveGatewaySessionStoreTargets,
} from "./session-utils.js";
import { SESSIONS_LIST_DEFAULT_LIMIT, SESSIONS_LIST_MAX_LIMIT } from "./sessions-list-paging.js";
import { resolveSessionKeyFromResolveParams } from "./sessions-resolve.js";

// Stand in bundled catalog-hook plugins through Vitest so background context
// priming (`resolveContextTokensForModel -> loadModelCatalog`) never triggers a
// 30+ s synchronous jiti transpile of `extensions/ollama/index.ts`.
vi.mock("../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin, ollamaPlugin, playerOneModelsPlugin]);

/**
 * #727: the gateway session RPCs at scale.
 *
 * The three readers used to materialise every row of `sessions.db`, JSON-parse
 * it and canonicalise it per agent, synchronously on the event loop, to answer
 * requests that return a page or one row (about 600 ms at 7,000 sessions on
 * tenant-1a2b3c4e). These tests seed 10,000 sessions across three agents and assert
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
 * How every wall-clock assertion in this file is made runner-safe.
 *
 * A single sample against a fixed millisecond ceiling measures the RUNNER, not
 * the code: the first CI run of this suite failed `expected 23.78 to be less
 * than 20` on a box doing other work. So each timing assertion takes the MEDIAN
 * of `TIMING_REPS` runs after a warm-up, and checks two things:
 *
 *  - a RATIO against the implementation this change replaced, measured in the
 *    same process on the same fixture, which cancels the box out entirely; and
 *  - a generous absolute ceiling, far above any healthy result, that only trips
 *    on a real regression rather than on a busy runner.
 *
 * The precise, deterministic guards live elsewhere and are the ones to trust
 * for correctness of shape: the query-plan assertion (the page must scan
 * `idx_sessions_recency` and never sort), the registry call-count assertion,
 * and the `loadSessionStore` spy.
 */
const TIMING_REPS = 5;

/** A point query is bounded by its index, never by the store's size. */
const POINT_QUERY_CEILING_MS = 200;

/** One page of rows, however big the store behind it. */
const PAGE_CEILING_MS = 500;

/** Runs in the registry while the listing suite runs. See `beforeEach`. */
const SUBAGENT_RUNS = 300;

let tempRoot: string;
let stateDir: string;
let sharedDbPath: string;
let cfg: PlayerOneConfig;
let previousStateDir: string | undefined;

function storePathFor(agentId: string, rootStateDir = stateDir): string {
  return path.join(rootStateDir, "agents", agentId, "sessions", "sessions.json");
}

/**
 * Seed by writing each agent's legacy `sessions.json` and letting the store's
 * own one-time migration import it, which is far faster than 10,000 awaited
 * upserts and exercises the real import path.
 */
function seedStore(rootStateDir = stateDir): void {
  for (const [agentIndex, agentId] of AGENTS.entries()) {
    const dir = path.dirname(storePathFor(agentId, rootStateDir));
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
    store[`agent:${agentId}:main`] = {
      sessionId: `main-${agentId}`,
      updatedAt: 1_700_000_000_000,
    } as SessionEntry;
    store[`bare-${agentId}`] = {
      sessionId: `bare-${agentId}`,
      updatedAt: 1_699_999_000_000,
    } as SessionEntry;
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
    fs.writeFileSync(storePathFor(agentId, rootStateDir), JSON.stringify(store), "utf8");
  }
}

/** Median wall time over `TIMING_REPS` runs, after one warm-up run. */
async function medianMs(run: () => unknown, reps = TIMING_REPS): Promise<number> {
  await run();
  const samples: number[] = [];
  for (let i = 0; i < reps; i++) {
    const started = performance.now();
    await run();
    samples.push(performance.now() - started);
  }
  return samples.toSorted((left, right) => left - right)[Math.floor(samples.length / 2)];
}

/**
 * The implementation these RPCs replaced, on this fixture, in this process: a
 * whole-store read plus the map listing. Every ratio below is against this, so
 * a slow box slows both sides and the assertion still means what it says.
 */
async function wholeMapListMs(): Promise<number> {
  return await medianMs(async () => {
    const { storePath, store } = loadCombinedSessionStoreForGateway(cfg, "test");
    await listSessionsFromStoreCooperatively({
      cfg,
      storePath,
      store,
      opts: {},
    });
  });
}

/**
 * Shared whole-map baseline, measured once per suite on the read-only 10,002-row
 * fixture. Every ratio test compares against this same replacement baseline;
 * measuring it repeatedly in five separate tests multiplied whole-store reads
 * for no extra signal.
 */
let cachedWholeMapBaselineMs = 0;
async function getWholeMapBaselineMs(): Promise<number> {
  if (cachedWholeMapBaselineMs === 0) {
    cachedWholeMapBaselineMs = await wholeMapListMs();
  }
  return cachedWholeMapBaselineMs;
}

beforeAll(() => {
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sessions-rpc-scale-"));
  stateDir = path.join(tempRoot, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  sharedDbPath = path.join(stateDir, "sessions.db");
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setSessionsDbPathForTests(sharedDbPath);
  clearConfigCache();
  seedStore(stateDir);
  cfg = {
    session: {
      mainKey: "main",
      store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json"),
    },
    agents: { list: AGENTS.map((id, i) => ({ id, default: i === 0 })) },
  } as PlayerOneConfig;
  // Warm the one-time legacy JSON -> SQLite import once for all read-only cases.
  for (const agentId of AGENTS) {
    countSessionEntries(storePathFor(agentId));
  }
});

beforeEach(() => {
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setSessionsDbPathForTests(sharedDbPath);
  clearConfigCache();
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
});

afterAll(() => {
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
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
  const { storePath, store } = loadCombinedSessionStoreForGateway(cfg, "test");
  return await listSessionsFromStoreCooperatively({
    cfg,
    storePath,
    store,
    opts,
  });
}

/** Normalise away the two deliberate ordering changes before comparing. */
function normalise(result: Awaited<ReturnType<typeof legacyList>>) {
  return {
    total: result.total,
    count: result.count,
    path: result.path,
    defaults: result.defaults,
    sessions: [...result.sessions]
      .map((session) => ({
        ...session,
        childSessions: session.childSessions?.toSorted(),
      }))
      .toSorted((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.key.localeCompare(b.key)),
  };
}

/**
 * The router keeps only connected providers' rows (#1000), and a fixture provider never routes on its own: connect
 * player-one-dev-fake with a providers.db row and switch each named model on for chat, after the table is written.
 */
function connectFakeModels(models: string[]): void {
  upsertProvider(
    { id: "player-one-dev-fake", type: "player-one-dev-fake", enabled: true, discovery: false },
    "operator",
  );
  for (const ref of models) {
    setModelSwitch("chat", ref, "always");
  }
  flushRouterCaches();
}
describe(`sessions.list at ${SESSION_COUNT} sessions`, () => {
  const cases: Array<{ name: string; opts: SessionsListParams }> = [
    { name: "unfiltered first page", opts: { limit: 20 } },
    { name: "second page", opts: { limit: 20, skip: 20 } },
    { name: "one agent", opts: { limit: 25, agentId: "codex" } },
    { name: "spawnedBy", opts: { limit: 25, spawnedBy: "agent:main:main" } },
    { name: "label", opts: { limit: 5, label: "label-14" } },
    {
      name: "time window",
      opts: {
        limit: 30,
        updatedAfter: 1_700_000_500_000,
        updatedBefore: 1_700_000_800_000,
      },
    },
    {
      name: "includeGlobal + includeUnknown",
      opts: { limit: 20, includeGlobal: true, includeUnknown: true },
    },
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
    const result = await listSessionsPageCooperatively({
      cfg,
      opts: { limit: 500 },
    });
    expect(result.sessions.some((s) => s.key.includes(":cron:"))).toBe(false);
  });

  test("rows with an identical updatedAt are ordered deterministically (the one ordering change)", async () => {
    // The map version left ties in `Object.entries` insertion order, which was
    // rowid order within an agent and target order across agents -- incidental,
    // and different between two stores holding the same sessions. The SQL order
    // is `updated_at DESC, agent_id DESC, session_key DESC`, which is stable.
    const result = await listSessionsPageCooperatively({
      cfg,
      opts: { limit: 60 },
    });
    const again = await listSessionsPageCooperatively({
      cfg,
      opts: { limit: 60 },
    });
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
    const first = await listSessionsPageCooperatively({
      cfg,
      opts: { limit: 30 },
    });
    const second = await listSessionsPageCooperatively({
      cfg,
      opts: { limit: 30, skip: 30 },
    });
    const keys = [...first.sessions, ...second.sessions].map((s) => s.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(first.total).toBe(second.total);
  });

  test("the store work is a page, not a scan, and it stays well inside a page's budget", async () => {
    const sessions = await import("../config/sessions.js");
    const targets = resolveGatewaySessionStoreTargets(cfg);
    const readPage = () => {
      const filter = { includeGlobal: false, includeUnknown: false };
      const chunk = sessions.listCombinedSessionEntriesChunk({
        targets,
        filter,
        page: { limit: 20, offset: 0 },
      });
      return {
        rows: chunk.rows,
        total: sessions.countCombinedSessionEntries({ targets, filter }),
      };
    };

    // Deterministic half: the page is a page, and no whole read happens.
    const wholeRead = vi.spyOn(sessions, "loadSessionStore");
    await listSessionsPageCooperatively({ cfg, opts: { limit: 20 } });
    wholeRead.mockClear();
    const page = readPage();
    expect(page.rows).toHaveLength(20);
    expect(page.total).toBeGreaterThan(SESSION_COUNT);
    expect(wholeRead).not.toHaveBeenCalled();
    wholeRead.mockRestore();

    // Timing half: a ratio against the whole-map read, plus a loose ceiling.
    const median = await medianMs(readPage);
    const baseline = await getWholeMapBaselineMs();
    expect(median).toBeLessThan(baseline / 5);
    expect(median).toBeLessThan(PAGE_CEILING_MS);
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

/**
 * Every session, the only way a caller can now get it: a cursor walk at the
 * maximum page size. Before paging this was one unbounded `sessions.list {}`.
 */
async function walkEveryPage(): Promise<{ count: number }> {
  let count = 0;
  let cursor: string | undefined;
  do {
    const page = await listSessionsPageCooperatively({ cfg, opts: { limit: SESSIONS_LIST_MAX_LIMIT, cursor } });
    count += page.count;
    cursor = page.nextCursor;
  } while (cursor);
  return { count };
}

describe("walking every page costs no more per row than the whole-map read did", () => {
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
    let count = 1;
    const median = await medianMs(async () => {
      count = (await run()).count;
    });
    return median / Math.max(1, count);
  }

  test("per-row cost is at most the whole-map implementation's", async () => {
    const after = await perRowMs(walkEveryPage);
    const before = await perRowMs(async () => {
      const { storePath, store } = loadCombinedSessionStoreForGateway(cfg, "test");
      const result = await listSessionsFromStoreCooperatively({
        cfg,
        storePath,
        store,
        opts: {},
      });
      // The map path builds every matching row before it pages, so its cost is
      // per row of the store (`total`), not per row returned.
      return { count: result.total };
    });
    // The defect was 5x. The paged read is not free per row for an UNBOUNDED
    // listing: it reads the page in cursor-resumed chunks with a yield between
    // them instead of one blocking parse, and pays a little for that. Measured
    // 1.21x on mai (6,150 rows, 0.156 vs 0.129 ms per row) and 1.39x on the CI
    // runner. The yields are also why the ratio is not load-neutral: a loaded
    // runner charges every yield to the paged side and nothing to the blocking
    // read, and two batteries on 2026-09-15 read 1.92x (0.249 vs 0.130) on
    // code that reads 1.2x on mai; the 0.3.245 battery read 2.08x (0.230 vs
    // 0.110) on the full-boot runner while the sibling lane passed the same
    // test on the same sha. 3x still catches the defect class (5x) and stops
    // measuring the runner; the count-based tests beside this one (the
    // registry consulted once, no whole-store read) are the sharp guards.
    expect(after).toBeLessThanOrEqual(before * 3);
  });

  test("per-row cost does not grow with page size", async () => {
    const small = await perRowMs(() => listSessionsPageCooperatively({ cfg, opts: { limit: 200 } }));
    const large = await perRowMs(() =>
      listSessionsPageCooperatively({ cfg, opts: { limit: SESSIONS_LIST_MAX_LIMIT } }),
    );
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

  test("resolves each agent's default route at most once per listing, not once per row", async () => {
    const routeSpy = vi.spyOn(routerModule, "resolveRoute");
    try {
      const page = await listSessionsPageCooperatively({ cfg, opts: { limit: 500 } });
      expect(page.sessions).toHaveLength(500);
      // At most one resolution per distinct agent in the page plus one for `getSessionDefaults(cfg)`.
      expect(routeSpy.mock.calls.length).toBeLessThanOrEqual(AGENTS.length + 1);
      // Pin the per-agent cache key: every distinct agent represented on the page must be resolved,
      // not collapsed onto a single shared cache entry.
      const resolvedAgentIds = new Set(
        routeSpy.mock.calls
          .map(([params]) => params.context.agentId)
          .filter((id): id is string => typeof id === "string"),
      );
      expect(resolvedAgentIds).toEqual(new Set(AGENTS));
    } finally {
      routeSpy.mockRestore();
    }
  });

  test("caches default routes keyed by agentId so each agent's rows show its own default", async () => {
    const routingTmp = fs.mkdtempSync(path.join(os.tmpdir(), "sessions-rpc-route-key-"));
    const routeSpy = vi.spyOn(routerModule, "resolveRoute");
    try {
      setRoutingDbPathForTests(path.join(routingTmp, "routing.db"));
      setProvidersDbPathForTests(path.join(routingTmp, "providers.db"));
      const expectedModelByAgent: Record<(typeof AGENTS)[number], string> = {
        main: "echo-32k",
        codex: "echo-64k",
        claude: "echo-128k",
      };
      writeRoutingTable({
        rules: [
          {
            id: "r-codex",
            when: [{ provider: "agent", value: "codex" }],
            use: { models: [`player-one-dev-fake/${expectedModelByAgent.codex}`] },
          },
          {
            id: "r-claude",
            when: [{ provider: "agent", value: "claude" }],
            use: { models: [`player-one-dev-fake/${expectedModelByAgent.claude}`] },
          },
        ],
        default: { models: [`player-one-dev-fake/${expectedModelByAgent.main}`] },
      });
      connectFakeModels(Object.values(expectedModelByAgent).map((model) => `player-one-dev-fake/${model}`));

      const page = await listSessionsPageCooperatively({ cfg, opts: { limit: 60 } });
      expect(page.sessions).toHaveLength(60);
      expect(routeSpy.mock.calls.length).toBeLessThanOrEqual(AGENTS.length + 1);
      const resolvedAgentIds = new Set(
        routeSpy.mock.calls
          .map(([params]) => params.context.agentId)
          .filter((id): id is string => typeof id === "string"),
      );
      expect(resolvedAgentIds).toEqual(new Set(AGENTS));

      const seenAgents = new Set<string>();
      for (const row of page.sessions) {
        const agentId = parseAgentSessionKey(row.key)?.agentId as (typeof AGENTS)[number] | undefined;
        expect(agentId).toBeDefined();
        if (!agentId) {
          throw new Error(`expected agent session key, got ${row.key}`);
        }
        seenAgents.add(agentId);
        expect(row.modelProvider).toBe("player-one-dev-fake");
        expect(row.model).toBe(expectedModelByAgent[agentId]);
      }
      expect(seenAgents).toEqual(new Set(AGENTS));
    } finally {
      routeSpy.mockRestore();
      closeRoutingStore();
      setRoutingDbPathForTests(null);
      closeProvidersStore();
      setProvidersDbPathForTests(null);
      flushRouterCaches();
      fs.rmSync(routingTmp, { recursive: true, force: true });
    }
  });

  test("picks up a routing change between two listings (no cross-request default model cache)", async () => {
    const routingTmp = fs.mkdtempSync(path.join(os.tmpdir(), "sessions-rpc-route-fresh-"));
    try {
      setRoutingDbPathForTests(path.join(routingTmp, "routing.db"));
      setProvidersDbPathForTests(path.join(routingTmp, "providers.db"));
      writeRoutingTable({ default: { models: ["player-one-dev-fake/echo-32k"] } });
      connectFakeModels(["player-one-dev-fake/echo-32k"]);

      const first = await listSessionsPageCooperatively({ cfg, opts: { limit: 5 } });
      expect(first.sessions).toHaveLength(5);
      for (const row of first.sessions) {
        expect(row.modelProvider).toBe("player-one-dev-fake");
        expect(row.model).toBe("echo-32k");
      }

      writeRoutingTable({ default: { models: ["player-one-dev-fake/echo-64k"] } });
      connectFakeModels(["player-one-dev-fake/echo-64k"]);

      const second = await listSessionsPageCooperatively({ cfg, opts: { limit: 5 } });
      expect(second.sessions).toHaveLength(5);
      for (const row of second.sessions) {
        expect(row.modelProvider).toBe("player-one-dev-fake");
        expect(row.model).toBe("echo-64k");
      }
    } finally {
      closeRoutingStore();
      setRoutingDbPathForTests(null);
      closeProvidersStore();
      setProvidersDbPathForTests(null);
      flushRouterCaches();
      fs.rmSync(routingTmp, { recursive: true, force: true });
    }
  });

  test("a walk of every page yields, so no single stretch blocks the loop", async () => {
    // The longest gap between macrotask turns while the listing runs. A
    // synchronous page materialisation shows up here as one long stretch even
    // though the total is unchanged.
    //
    // The assertion that carries the meaning is the RATIO: if the listing never
    // yielded, its longest gap would be the whole call, so a gap that is a small
    // fraction of the total proves the yields happen. The absolute ceiling is
    // only a backstop, and deliberately loose.
    async function measure(): Promise<{
      longestGapMs: number;
      totalMs: number;
    }> {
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
      const started = performance.now();
      await walkEveryPage();
      const totalMs = performance.now() - started;
      stop = true;
      return { longestGapMs, totalMs };
    }

    await measure(); // warm
    const runs = [];
    for (let i = 0; i < TIMING_REPS; i++) {
      runs.push(await measure());
    }
    const median = (values: number[]) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];
    const gap = median(runs.map((run) => run.longestGapMs));
    const total = median(runs.map((run) => run.totalMs));

    expect(gap).toBeLessThan(total / 3);
    expect(gap).toBeLessThan(PAGE_CEILING_MS);
  });

  for (const limit of [undefined, 200, 1000] as const) {
    test(`limit ${limit ?? "absent"} returns a consistent, bounded page and total`, async () => {
      const result = await listSessionsPageCooperatively({
        cfg,
        opts: limit === undefined ? {} : { limit },
      });
      expect(result.total).toBeGreaterThan(SESSION_COUNT);
      expect(result.count).toBe(result.sessions.length);
      expect(result.count).toBe(
        limit === undefined ? SESSIONS_LIST_DEFAULT_LIMIT : Math.min(limit, SESSIONS_LIST_MAX_LIMIT, result.total),
      );
      expect(result.nextCursor).toBeTypeOf("string");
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
    const zero = await listSessionsPageCooperatively({
      cfg,
      opts: { limit: 0 },
    });
    const one = await listSessionsPageCooperatively({
      cfg,
      opts: { limit: 1 },
    });
    expect(zero.sessions.map((s) => s.key)).toEqual(one.sessions.map((s) => s.key));
  });

  test("a row's childSessions are ordered by key, deterministically (the second ordering change)", async () => {
    // The map version left `childSessions` in store-iteration order; the indexed
    // reverse lookup returns them ordered by (agent, key). Deterministic where
    // the old order was incidental, and pinned here alongside the updatedAt
    // tie-break it sits beside.
    const result = await listSessionsPageCooperatively({
      cfg,
      opts: { limit: 400, spawnedBy: "agent:main:main" },
    });
    const parent = await listSessionsPageCooperatively({
      cfg,
      opts: { key: "agent:main:main" },
    });
    const children = parent.sessions[0]?.childSessions ?? [];
    expect(children.length).toBeGreaterThan(1);
    // One rule for the whole array, registry runs and store children alike.
    expect(children).toEqual(children.toSorted());
    // The bare-alias child is in there, and sorts by its CANONICAL key: it is
    // stored as `alias-child`, which orders differently from `agent:main:...`.
    expect(children).toContain("agent:main:alias-child");
    expect(result.sessions.length).toBeGreaterThan(0);

    const again = await listSessionsPageCooperatively({
      cfg,
      opts: { key: "agent:main:main" },
    });
    expect(again.sessions[0]?.childSessions).toEqual(children);
  });
});

describe(`sessions.resolve at ${SESSION_COUNT} sessions`, () => {
  test("resolves by label with a point query, not a scan", async () => {
    const utils = await import("../config/sessions.js");
    const resolve = () => resolveSessionKeyFromResolveParams({ cfg, p: { label: "label-14" } });

    // Deterministic half.
    const spy = vi.spyOn(utils, "loadSessionStore");
    const first = await resolve();
    spy.mockClear();
    const result = await resolve();
    expect(result).toEqual(first);
    expect(result).toEqual({ ok: true, key: "agent:main:sess-14" });
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();

    // Timing half: a point query against the whole-map read it replaced.
    const median = await medianMs(resolve);
    const baseline = await getWholeMapBaselineMs();
    expect(median).toBeLessThan(baseline / 10);
    expect(median).toBeLessThan(POINT_QUERY_CEILING_MS);
  });

  test("resolves by sessionId with a point query, not a scan", async () => {
    const utils = await import("../config/sessions.js");
    const target = "00004242-0000-4000-8000-000000000000";
    const resolve = () => resolveSessionKeyFromResolveParams({ cfg, p: { sessionId: target } });

    await resolve();
    const spy = vi.spyOn(utils, "loadSessionStore");
    const result = await resolve();
    expect(result).toEqual({ ok: true, key: "agent:codex:sess-4242" });
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();

    const median = await medianMs(resolve);
    const baseline = await getWholeMapBaselineMs();
    expect(median).toBeLessThan(baseline / 10);
    expect(median).toBeLessThan(POINT_QUERY_CEILING_MS);
  });

  test("resolves by a canonical key given in the sessionId slot", async () => {
    const result = await resolveSessionKeyFromResolveParams({
      cfg,
      p: { sessionId: "agent:claude:sess-7000" },
    });
    expect(result).toEqual({ ok: true, key: "agent:claude:sess-7000" });
  });

  test("reports an unknown label and an unknown sessionId the way it always did", async () => {
    expect(await resolveSessionKeyFromResolveParams({ cfg, p: { label: "nope" } })).toMatchObject({ ok: false });
    expect(
      await resolveSessionKeyFromResolveParams({
        cfg,
        p: { sessionId: "nope" },
      }),
    ).toMatchObject({ ok: false });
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
        namespaces: targets.map((target) => ({
          namespace: target.agentId,
          agentPrefix: target.agentId,
        })),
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
    const result = await listSessionsPageCooperatively({
      cfg,
      opts: { limit: 5, search: "([", regex: true },
    });
    expect(result.sessions).toEqual([]);
  });

  test("a literal % in a substring search stays literal", async () => {
    const result = await listSessionsPageCooperatively({
      cfg,
      opts: { limit: 5, search: "%" },
    });
    expect(result.sessions).toEqual([]);
  });
});

describe("the key point filter", () => {
  test("returns exactly that row without a page or a count", async () => {
    const utils = await import("../config/sessions.js");
    const lookup = () =>
      listSessionsPageCooperatively({
        cfg,
        opts: { key: "agent:main:sess-3" },
      });

    // Deterministic half: the right row, and no whole read. This is the part
    // that would catch a real regression; the CI failure that prompted the
    // rewrite was the wall-clock half tripping at 23.78 ms against a fixed 20.
    await lookup();
    const spy = vi.spyOn(utils, "loadSessionStore");
    const result = await lookup();
    expect(result.sessions.map((s) => s.key)).toEqual(["agent:main:sess-3"]);
    expect(result.total).toBe(1);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();

    // Timing half: one keyed lookup against the whole-map read it replaced.
    const median = await medianMs(lookup);
    const baseline = await getWholeMapBaselineMs();
    expect(median).toBeLessThan(baseline / 10);
    expect(median).toBeLessThan(POINT_QUERY_CEILING_MS);
  });

  test("an unknown key is an empty result, not an error", async () => {
    const result = await listSessionsPageCooperatively({
      cfg,
      opts: { key: "agent:main:nope" },
    });
    expect(result.sessions).toEqual([]);
    expect(result.total).toBe(0);
  });
});

/**
 * #735: the callers the three RPCs left behind, on the same 10,002-row fixture.
 *
 * #727 took the whole store away from `sessions.list`, `sessions.resolve` and
 * `sessions.usage`, and the burst that remained on tenant-1a2b3c4e -- eight to nine
 * `read-all:main` holds of 140 to 370 ms, arriving together five minutes after
 * every boot -- belonged to everything else: a cron sweep, a tool-policy lookup,
 * a transcript-path walk, a legacy-key resolution.
 *
 * Each case asserts the same two things the RPC cases do. The deterministic half
 * -- the answer, and zero `dbReadAllEntries` calls -- is the one to trust; the
 * timing half is a ratio against the whole-map read measured in this process, so
 * a loaded runner slows both sides equally.
 */
describe(`the remaining whole-store callers at ${SESSION_COUNT} sessions`, () => {
  /**
   * The whole-map baseline, measured ONCE for this block.
   *
   * Every ratio here is against the same number, and that number costs six
   * whole-store reads of 10,002 rows to produce. Taking it per test multiplied
   * the suite's runtime by the number of cases for no extra signal -- the
   * baseline does not change between them, because the implementation it
   * measures is the one this lane replaced and nothing in these tests touches
   * it.
   */
  let wholeMapBaselineMs = 0;
  beforeEach(async () => {
    wholeMapBaselineMs = await getWholeMapBaselineMs();
  });

  test("the cron reaper selects its expired runs without reading a namespace", async () => {
    const storePath = storePathFor("main");
    const cutoff = 1_700_999_000_001;

    const spy = vi.spyOn(sessionsDb, "dbReadAllEntries");
    const selected = listExpiredCronRunEntries(storePath, cutoff).filter((row) => isCronRunSessionKey(row.sessionKey));
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();

    // Exactly the one cron run the fixture seeds for this agent, and none of the
    // 3,334 ordinary sessions beside it.
    expect(selected.map((row) => row.sessionKey)).toEqual(["agent:main:cron:nightly:run:abc"]);

    const median = await medianMs(() => listExpiredCronRunEntries(storePath, cutoff));
    expect(median).toBeLessThan(wholeMapBaselineMs / 10);
    expect(median).toBeLessThan(POINT_QUERY_CEILING_MS);
  });

  test("subagent capability resolution is a point read on the tool-policy path", async () => {
    const resolve = () => resolveStoredSubagentCapabilities("agent:main:subagent:worker:child", { cfg });

    const spy = vi.spyOn(sessionsDb, "dbReadAllEntries");
    resolve();
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();

    const median = await medianMs(resolve);
    expect(median).toBeLessThan(wholeMapBaselineMs / 10);
    expect(median).toBeLessThan(POINT_QUERY_CEILING_MS);
  });

  test("a transcript path resolves to its session without walking the namespaces", async () => {
    // A derived transcript name, which is what production writes: the sessionId
    // IS the basename, so the indexed arm finds the row.
    const sessionId = "00000000-0000-4000-8000-000000000000";
    const transcript = path.join(stateDir, "agents", "main", "sessions", `${sessionId}.jsonl`);

    const spy = vi.spyOn(sessionsDb, "dbReadAllEntries");
    const key = resolveSessionKeyForTranscriptFile(transcript);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
    expect(key).toBe("agent:main:sess-0");

    clearSessionTranscriptKeyCache();
    const median = await medianMs(() => {
      clearSessionTranscriptKeyCache();
      return resolveSessionKeyForTranscriptFile(transcript);
    });
    expect(median).toBeLessThan(wholeMapBaselineMs / 10);
    expect(median).toBeLessThan(PAGE_CEILING_MS);
  });

  test("a loadSessionMeta miss is one indexed row, not every agent directory", async () => {
    // Touch the namespace first, because this fixture imports each agent's
    // legacy JSON lazily on first access and `resolveSessionEntryAnyNamespace`
    // takes no store path, so it cannot trigger that import itself. On a real
    // instance every namespace is migrated at boot before anything asks; here
    // the count stands in for the boot.
    expect(countSessionEntries(storePathFor("codex"))).toBeGreaterThan(0);

    const spy = vi.spyOn(sessionsDb, "dbReadAllEntries");
    // A key with no agent prefix: the arm that used to read every namespace.
    const found = resolveSessionEntryAnyNamespace("bare-codex");
    const missing = resolveSessionEntryAnyNamespace("no-such-session-key");
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();

    expect(found?.namespace).toBe("codex");
    expect(found?.entry.sessionId).toBe("bare-codex");
    expect(missing).toBeUndefined();

    const median = await medianMs(() => resolveSessionEntryAnyNamespace("bare-codex"));
    expect(median).toBeLessThan(wholeMapBaselineMs / 10);
    expect(median).toBeLessThan(POINT_QUERY_CEILING_MS);
  });

  test("the gateway's legacy-key resolution reads candidates, not the store", async () => {
    const spy = vi.spyOn(sessionsDb, "dbReadAllEntries");
    const target = resolveGatewaySessionStoreTarget({ cfg, key: "agent:main:sess-7" });
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();

    expect(target.canonicalKey).toBe("agent:main:sess-7");
    expect(target.storeKeys).toEqual(["agent:main:sess-7"]);

    const median = await medianMs(() => resolveGatewaySessionStoreTarget({ cfg, key: "agent:main:sess-7" }));
    expect(median).toBeLessThan(wholeMapBaselineMs / 10);
    expect(median).toBeLessThan(POINT_QUERY_CEILING_MS);
  });

  test("a bounded multi-key write touches its keys and leaves the rest alone", async () => {
    const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sessions-rpc-scale-write-"));
    const isolatedStateDir = path.join(isolatedRoot, "state");
    fs.mkdirSync(isolatedStateDir, { recursive: true });
    const isolatedDbPath = path.join(isolatedStateDir, "sessions.db");
    try {
      closeSessionsDb();
      process.env.PLAYER_ONE_STATE_DIR = isolatedStateDir;
      setSessionsDbPathForTests(isolatedDbPath);
      seedStore(isolatedStateDir);
      const storePath = storePathFor("main", isolatedStateDir);
      const before = countSessionEntries(storePath);

      const spy = vi.spyOn(sessionsDb, "dbReadAllEntries");
      await updateSessionStoreKeys({
        storePath,
        caller: "test",
        sessionKeys: ["agent:main:sess-11"],
        mutate: (store) => {
          store["agent:main:sess-11"] = {
            ...store["agent:main:sess-11"],
            subject: "touched by the bounded writer",
          } as SessionEntry;
        },
      });
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();

      // The whole point: a bounded map must never reach the whole-map save, which
      // would have left this store holding one row.
      expect(countSessionEntries(storePath)).toBe(before);
      expect(getSessionEntry(storePath, "agent:main:sess-11")?.subject).toBe("touched by the bounded writer");
    } finally {
      closeSessionsDb();
      process.env.PLAYER_ONE_STATE_DIR = stateDir;
      setSessionsDbPathForTests(sharedDbPath);
      fs.rmSync(isolatedRoot, { recursive: true, force: true });
    }
  });
});
