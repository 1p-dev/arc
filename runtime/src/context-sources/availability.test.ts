/**
 * Focused tests for T-1210: an unanswered Fold availability check retries with
 * short backoff (30 s / 1 / 2 / 5 min) and keeps last-known state until
 * repeated misses instead of marking every source unreachable after one miss.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  closeOrchestrationDb as closeDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { describeUnavailableFoldSource, searchFoldSource } from "../search/context-search-providers.js";
import {
  FOLD_SOURCE_AVAILABILITY_RETRY_DELAYS_MS,
  FOLD_SOURCE_UNREACHABLE_MISS_THRESHOLD,
  classifyFoldSourceAvailability,
  markFoldProjectSourcesMissing,
  recordFoldEndpointAvailabilityReadings,
  retryFoldSourceAvailability,
  sweepFoldSourceAvailability,
  type FoldEndpointProjectReading,
} from "./availability.js";
import { listSources, reconcileFoldSourceAvailability, syncSources } from "./service.js";
import { getFoldSource, listFoldSources, setFoldSourceAvailability } from "./store.js";

vi.mock("../infra/domain-events/publishers.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  emitContextConnectionsUpdated: vi.fn(),
}));

const ENDPOINT = "https://fold.invalid";

type FixtureProject = { id: string; slug: string; name: string };

let directory: string;
let liveProjects: FixtureProject[];
let endpointDown: boolean;

function foldProject(project: FixtureProject) {
  return {
    id: project.id,
    slug: project.slug,
    name: project.name,
    description: null,
    provider: "local",
    root_path: `/srv/${project.slug}`,
    memory_count: 0,
    include: ["**/*"],
    exclude: [],
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "fold-availability-retry-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
  vi.stubEnv("FOLD_URL", ENDPOINT);
  vi.stubEnv("FOLD_TOKEN", "test-token"); // secret-scan-ok: test stand-in
  liveProjects = [
    { id: "project-mem-a", slug: "div-example-memory", name: "Arc Memory" },
    { id: "project-mem-b", slug: "local-memory", name: "Local Memory" },
  ];
  endpointDown = false;

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
    if (endpointDown) {
      throw new TypeError("fetch failed");
    }
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.pathname === "/projects") {
      return json({ projects: liveProjects.map(foldProject), total: liveProjects.length });
    }
    const search = /^\/projects\/([^/]+)\/search$/.exec(url.pathname);
    if (search) {
      const ref = decodeURIComponent(search[1]);
      const found = liveProjects.find((project) => project.id === ref || project.slug === ref);
      return found ? json({ results: [] }) : json({ error: { message: "Resource not found" } }, 404);
    }
    return json({ error: { message: `unexpected ${url.pathname}` } }, 500);
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("T-1210 Fold source availability retry and consecutive-miss guard", () => {
  it("keeps sources searchable when the first check gets no answer and the 30 s retry succeeds", async () => {
    vi.useFakeTimers();
    await syncSources();
    expect(listFoldSources().every((row) => row.availability === "ok")).toBe(true);

    // Boot check misses while Fold is busy with boot reindex jobs.
    endpointDown = true;
    const initial = await reconcileFoldSourceAvailability();
    expect(initial.endpoints).toEqual({ total: 1, answered: 0 });
    expect(initial.counts.unreachable).toBe(0);
    expect(initial.changed).toEqual([]);
    // Sources stay ok and searchable right away -- never blanket-marked unreachable.
    expect(listFoldSources().every((row) => row.availability === "ok")).toBe(true);
    for (const source of listSources()) {
      expect(describeUnavailableFoldSource(source)).toBeNull();
    }

    const log = { info: vi.fn(), warn: vi.fn() };
    const retryPromise = retryFoldSourceAvailability({
      run: () => reconcileFoldSourceAvailability(),
      initialSweep: initial,
      logger: log,
    });

    // Fold finishes its boot reindex before the first retry (30 s).
    endpointDown = false;
    await vi.advanceTimersByTimeAsync(FOLD_SOURCE_AVAILABILITY_RETRY_DELAYS_MS[0]);
    const outcome = await retryPromise;

    expect(outcome.settled).toBe(true);
    expect(outcome.attempts).toBe(1);
    expect(outcome.lastSweep?.endpoints).toEqual({ total: 1, answered: 1 });
    expect(listFoldSources().every((row) => row.availability === "ok")).toBe(true);

    // Live search succeeds against both sources without throwing SourceNotSearchedError.
    for (const source of listSources()) {
      await expect(searchFoldSource(source, "memory check", 5)).resolves.toEqual([]);
    }
  });

  it("retries a brand-new source first seen at a boot that gets no answer the same way", async () => {
    vi.useFakeTimers();
    expect(listSources()).toEqual([]);
    // Seed a brand-new row never checked before (availability_checked_at is NULL).
    getPlayerOneDb()
      .prepare(
        `INSERT INTO fold_sources (id, name, description, config_json, created_at, updated_at,
                                   endpoint_url, fold_project_id, is_manual)
         VALUES (?, ?, NULL, ?, ?, ?, ?, ?, 0)`,
      )
      .run(
        "fold:div-example-memory",
        "Arc Memory",
        JSON.stringify({ slug: "div-example-memory", url: ENDPOINT, tokenVar: "FOLD_TOKEN" }),
        "2026-12-12T08:00:00.000Z",
        "2026-12-12T08:00:00.000Z",
        ENDPOINT,
        "project-mem-a",
      );
    expect(getFoldSource("fold:div-example-memory")?.availabilityCheckedAt).toBeNull();

    endpointDown = true;
    const initial = await reconcileFoldSourceAvailability();
    expect(initial.endpoints).toEqual({ total: 1, answered: 0 });
    expect(getFoldSource("fold:div-example-memory")?.availability).toBe("ok");

    const retryPromise = retryFoldSourceAvailability({
      run: () => reconcileFoldSourceAvailability(),
      initialSweep: initial,
    });

    endpointDown = false;
    await vi.advanceTimersByTimeAsync(30_000);
    const outcome = await retryPromise;

    expect(outcome.settled).toBe(true);
    expect(outcome.attempts).toBe(1);
    expect(getFoldSource("fold:div-example-memory")?.availability).toBe("ok");
    await expect(searchFoldSource(listSources()[0], "boot check", 5)).resolves.toEqual([]);
  });

  it("marks sources unreachable only after repeated misses, keeps the existing message, and recovers on a later retry", async () => {
    vi.useFakeTimers();
    await syncSources();
    endpointDown = true;

    const observedDelays: number[] = [];
    const log = { info: vi.fn(), warn: vi.fn() };

    // Miss 1 (initial boot sweep): rows keep last state.
    const initial = await reconcileFoldSourceAvailability();
    expect(initial.endpoints).toEqual({ total: 1, answered: 0 });
    expect(listFoldSources().every((row) => row.availability === "ok")).toBe(true);

    // Drive retries: miss 2 at 30 s, miss 3 at +1 m (reaches threshold -> unreachable),
    // then Fold recovers before the +2 m retry.
    const retryPromise = retryFoldSourceAvailability({
      run: () => reconcileFoldSourceAvailability(),
      initialSweep: initial,
      logger: log,
      sleep: async (ms, signal) => {
        observedDelays.push(ms);
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, ms);
          signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
      },
    });

    // Retry 1 (30 s): miss 2 (< threshold 3) -> still ok.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(listFoldSources().every((row) => row.availability === "ok")).toBe(true);

    // Retry 2 (1 m): miss 3 (== threshold 3) -> marked unreachable with existing message text.
    await vi.advanceTimersByTimeAsync(60_000);
    const rowsAfterThreshold = listFoldSources();
    expect(rowsAfterThreshold.every((row) => row.availability === "unreachable")).toBe(true);
    expect(rowsAfterThreshold[0]?.availabilityReason).toBe("the endpoint did not answer (fetch failed)");
    const unavailableText = describeUnavailableFoldSource(listSources()[0]);
    expect(unavailableText).toMatch(
      /^its Fold endpoint could not be reached when the source catalogue was last checked: the endpoint did not answer \(fetch failed\), since .+\. It is retried on the next sync, and nothing has been deleted$/,
    );

    // Retry 3 (2 m): endpoint comes back up -> recovers to ok and stops retrying.
    endpointDown = false;
    await vi.advanceTimersByTimeAsync(120_000);
    const outcome = await retryPromise;

    expect(outcome.settled).toBe(true);
    expect(outcome.attempts).toBe(3);
    expect(observedDelays).toEqual([30_000, 60_000, 120_000]);
    expect(listFoldSources().every((row) => row.availability === "ok")).toBe(true);
  });

  it("uses the 30 s / 1 m / 2 m / 5 m backoff schedule and stops cleanly when retries are exhausted or aborted", async () => {
    expect(FOLD_SOURCE_AVAILABILITY_RETRY_DELAYS_MS).toEqual([30_000, 60_000, 120_000, 300_000]);

    const sleeps: number[] = [];
    const log = { info: vi.fn(), warn: vi.fn() };
    const unansweredSweep = {
      changed: [],
      removed: [],
      counts: { ok: 0, missing: 0, unreachable: 0 },
      skipped: 2,
      endpoints: { total: 1, answered: 0 },
      line: "[fold-sources] availability: 0 ok, 0 missing, 0 unreachable, 2 skipped; endpoints 0/1 answered; changed 0",
    };

    const exhausted = await retryFoldSourceAvailability({
      run: async () => unansweredSweep,
      initialSweep: unansweredSweep,
      logger: log,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    expect(exhausted.settled).toBe(false);
    expect(exhausted.attempts).toBe(4);
    expect(sleeps).toEqual([30_000, 60_000, 120_000, 300_000]);
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining("[fold-sources] availability: 1/1 endpoint did not answer after 4 retries"),
    );

    // Abort cancels a pending retry without running again.
    vi.useFakeTimers();
    const controller = new AbortController();
    const run = vi.fn(async () => unansweredSweep);
    const pending = retryFoldSourceAvailability({
      run,
      initialSweep: unansweredSweep,
      signal: controller.signal,
    });
    const rejection = expect(pending).rejects.toThrow("aborted");
    controller.abort();
    await rejection;
    expect(run).not.toHaveBeenCalled();
  });

  it("resets the consecutive-miss count when an endpoint answers", () => {
    const misses = new Map<string, number>();
    const down: FoldEndpointProjectReading = {
      endpointKey: ENDPOINT,
      answered: false,
      projectIds: new Set(),
      projectSlugs: new Set(),
      detail: "fetch failed",
    };
    const up: FoldEndpointProjectReading = {
      endpointKey: ENDPOINT,
      answered: true,
      projectIds: new Set(["project-mem-a"]),
      projectSlugs: new Set(["div-example-memory"]),
    };

    // Two misses stay below threshold 3.
    expect(recordFoldEndpointAvailabilityReadings(misses, [down]).has(ENDPOINT)).toBe(true);
    expect(recordFoldEndpointAvailabilityReadings(misses, [down]).has(ENDPOINT)).toBe(true);
    expect(misses.get(ENDPOINT)).toBe(2);

    // One answer resets the streak.
    expect(recordFoldEndpointAvailabilityReadings(misses, [up]).size).toBe(0);
    expect(misses.has(ENDPOINT)).toBe(false);

    // A later single miss starts fresh at 1 and does not mark unreachable.
    expect(recordFoldEndpointAvailabilityReadings(misses, [down]).has(ENDPOINT)).toBe(true);
    expect(misses.get(ENDPOINT)).toBe(1);

    // Reaching threshold removes the endpoint from deferred.
    for (let i = 1; i < FOLD_SOURCE_UNREACHABLE_MISS_THRESHOLD; i += 1) {
      recordFoldEndpointAvailabilityReadings(misses, [down]);
    }
    expect(misses.get(ENDPOINT)).toBe(FOLD_SOURCE_UNREACHABLE_MISS_THRESHOLD);
    expect(recordFoldEndpointAvailabilityReadings(misses, [down]).has(ENDPOINT)).toBe(false);
  });

  it("does not remove a stale missing row when its endpoint did not answer", async () => {
    await syncSources();
    setFoldSourceAvailability(
      [{ id: "fold:div-example-memory", availability: "missing", reason: "gone" }],
      new Date("2026-01-01T00:00:00.000Z"),
    );

    const sources = listFoldSources();
    const downReading: FoldEndpointProjectReading = {
      endpointKey: ENDPOINT,
      answered: false,
      projectIds: new Set(),
      projectSlugs: new Set(),
      detail: "fetch failed",
    };
    // Pure classification defers unreachable when markUnreachable is false.
    expect(classifyFoldSourceAvailability(sources[0], downReading, { markUnreachable: false })).toBeNull();

    const sweep = sweepFoldSourceAvailability(sources, [downReading], {
      now: new Date("2026-09-10T00:00:00.000Z"),
      defaultEndpointKey: ENDPOINT,
      deferUnreachableEndpoints: new Set([ENDPOINT]),
    });

    expect(sweep.removed).toEqual([]);
    expect(getFoldSource("fold:div-example-memory")?.availability).toBe("missing");
  });

  it("marks the sources of a project Fold answered 404 for missing, on that endpoint only", async () => {
    await syncSources();
    expect(getFoldSource("fold:div-example-memory")?.availability).toBe("ok");

    // Another endpoint's answer is not evidence about this one's rows.
    expect(markFoldProjectSourcesMissing("project-mem-a", "https://other-fold.invalid")).toEqual([]);
    expect(getFoldSource("fold:div-example-memory")?.availability).toBe("ok");

    // The same endpoint, spelt with a trailing slash, marks only that project's row.
    expect(markFoldProjectSourcesMissing("project-mem-a", `${ENDPOINT}/`)).toEqual(["fold:div-example-memory"]);
    expect(getFoldSource("fold:div-example-memory")).toMatchObject({
      availability: "missing",
      availabilityReason: "project-mem-a was not found on its Fold (404)",
    });
    expect(getFoldSource("fold:local-memory")?.availability).toBe("ok");

    // Marking it again changes nothing, and the next sweep that sees the project puts it back.
    expect(markFoldProjectSourcesMissing("project-mem-a", ENDPOINT)).toEqual([]);
    await reconcileFoldSourceAvailability();
    expect(getFoldSource("fold:div-example-memory")?.availability).toBe("ok");
  });
});

describe("a source searched with a key of its own", () => {
  const ID = "fold:local-memory";
  const OWN_KEY = { source: "vault", provider: "player-one", id: "item-1" };

  /** Not in the list the instance's own key gets, as a project only the source's key can see. */
  function giveItsOwnKey(credentialRef: unknown): void {
    getPlayerOneDb()
      .prepare("UPDATE fold_sources SET config_json = ?, fold_project_id = ? WHERE id = ?")
      .run(
        JSON.stringify({ slug: "private", url: ENDPOINT, tokenVar: "FOLD_TOKEN", credentialRef }),
        "project-private",
        ID,
      );
  }

  it.each([
    ["an object", OWN_KEY],
    ["a string", "vault:item-1"],
  ])("is not judged by the instance's project list, with its key stored as %s", async (_form, credentialRef) => {
    await syncSources();
    giveItsOwnKey(credentialRef);

    const sweep = await reconcileFoldSourceAvailability();

    expect(getFoldSource(ID)?.availability).toBe("ok");
    expect(sweep.changed).toEqual([]);
    expect(markFoldProjectSourcesMissing("project-private", ENDPOINT)).toEqual([]);
    expect(getFoldSource(ID)?.availability).toBe("ok");
  });

  it.each([
    { availability: "missing", endpoint: "answers" },
    { availability: "missing", endpoint: "is silent" },
    { availability: "unreachable", endpoint: "answers" },
    { availability: "unreachable", endpoint: "is silent" },
  ] as const)(
    "loses an old $availability mark in the next pass and is not cleaned up, when the endpoint $endpoint",
    async ({ availability, endpoint }) => {
      await syncSources();
      giveItsOwnKey(OWN_KEY);
      setFoldSourceAvailability([{ id: ID, availability, reason: "old" }], new Date("2026-01-01T00:00:00.000Z"));
      endpointDown = endpoint === "is silent";

      const sweep = await reconcileFoldSourceAvailability({ now: new Date("2026-03-01T00:00:00.000Z") });

      expect(sweep.removed).toEqual([]);
      expect(getFoldSource(ID)).toMatchObject({ availability: "ok", availabilityReason: null });
    },
  );
});

describe("availability sweep abort propagation and error.cause detail", () => {
  it("forwards AbortSignal to FoldClient.listProjects and aborts without mutating sources", async () => {
    await syncSources();
    const controller = new AbortController();
    let seenSignal: AbortSignal | undefined;
    vi.mocked(globalThis.fetch).mockImplementationOnce(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          seenSignal = init?.signal ?? undefined;
          seenSignal?.addEventListener("abort", () => reject(seenSignal?.reason ?? new Error("aborted")), {
            once: true,
          });
        }),
    );

    const pending = reconcileFoldSourceAvailability({ signal: controller.signal });
    await vi.waitFor(() => expect(seenSignal).toBeDefined());
    controller.abort(new Error("gateway stopping"));

    await expect(pending).rejects.toThrow(/gateway stopping|aborted/i);
    expect(seenSignal?.aborted).toBe(true);
    expect(getFoldSource("fold:div-example-memory")?.availability).toBe("ok");
  });

  it("stores a short error code without addresses when Fold fetch fails", async () => {
    await syncSources();
    vi.mocked(globalThis.fetch).mockImplementation(async () => {
      const cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:8765"), { code: "ECONNREFUSED" });
      throw new TypeError("fetch failed", { cause });
    });

    for (let i = 0; i < FOLD_SOURCE_UNREACHABLE_MISS_THRESHOLD; i += 1) {
      await reconcileFoldSourceAvailability();
    }

    const row = getFoldSource("fold:div-example-memory");
    expect(row?.availability).toBe("unreachable");
    expect(row?.availabilityReason).toBe("the endpoint did not answer (fetch failed (ECONNREFUSED))");
    expect(row?.availabilityReason).not.toContain("127.0.0.1");
    expect(row?.availabilityReason).not.toContain("8765");
  });

  it("keeps address userinfo, unknown codes, and HTTP error bodies out of the stored reason", async () => {
    await syncSources();

    // 1. Address with user and password wrapped around a nested cause.
    vi.mocked(globalThis.fetch).mockImplementation(async () => {
      const inner = Object.assign(new Error("connect ETIMEDOUT 10.0.0.8:8765"), { code: "ETIMEDOUT" });
      const middle = new Error(
        "GET https://alice:pass-fixture-99@fold.invalid/projects?token=query-fixture-99 failed", // secret-scan-ok: synthetic fixture
        { cause: inner },
      );
      throw new TypeError("fetch failed", { cause: middle });
    });

    for (let i = 0; i < FOLD_SOURCE_UNREACHABLE_MISS_THRESHOLD; i += 1) {
      await reconcileFoldSourceAvailability();
    }

    const nestedRow = getFoldSource("fold:div-example-memory");
    expect(nestedRow?.availabilityReason).toBe("the endpoint did not answer (fetch failed (ETIMEDOUT))");
    expect(nestedRow?.availabilityReason).not.toContain("alice");
    expect(nestedRow?.availabilityReason).not.toContain("pass-fixture-99");
    expect(nestedRow?.availabilityReason).not.toContain("query-fixture-99");
    expect(nestedRow?.availabilityReason).not.toContain("10.0.0.8");

    // Recover before the next failure mode.
    vi.mocked(globalThis.fetch).mockImplementation(async () =>
      json({ projects: liveProjects.map(foldProject), total: liveProjects.length }),
    );
    await reconcileFoldSourceAvailability();
    expect(getFoldSource("fold:div-example-memory")?.availability).toBe("ok");

    // 2. Address with username alone and an unknown error code fall back to "fetch failed".
    vi.mocked(globalThis.fetch).mockImplementation(async () => {
      throw Object.assign(
        new Error("GET https://alice@fold.invalid/projects failed"), // secret-scan-ok: synthetic fixture
        { code: "CUSTOM_FIXTURE_CODE" },
      );
    });

    for (let i = 0; i < FOLD_SOURCE_UNREACHABLE_MISS_THRESHOLD; i += 1) {
      await reconcileFoldSourceAvailability();
    }

    const userOnlyRow = getFoldSource("fold:div-example-memory");
    expect(userOnlyRow?.availabilityReason).toBe("the endpoint did not answer (fetch failed)");
    expect(userOnlyRow?.availabilityReason).not.toContain("alice");
    expect(userOnlyRow?.availabilityReason).not.toContain("fold.invalid");
    expect(userOnlyRow?.availabilityReason).not.toContain("CUSTOM_FIXTURE_CODE");

    // Recover before checking HTTP error responses.
    vi.mocked(globalThis.fetch).mockImplementation(async () =>
      json({ projects: liveProjects.map(foldProject), total: liveProjects.length }),
    );
    await reconcileFoldSourceAvailability();

    // 3. HTTP error body carrying a token stores only the HTTP status.
    vi.mocked(globalThis.fetch).mockImplementation(async () =>
      json(
        {
          error: {
            message: "upstream rejected Bearer fold_fixture1_0123456789abcdef0123456789abcdef", // secret-scan-ok: synthetic fixture
          },
        },
        503,
      ),
    );

    for (let i = 0; i < FOLD_SOURCE_UNREACHABLE_MISS_THRESHOLD; i += 1) {
      await reconcileFoldSourceAvailability();
    }

    const httpRow = getFoldSource("fold:div-example-memory");
    expect(httpRow?.availabilityReason).toBe("the endpoint did not answer (HTTP 503)");
    expect(httpRow?.availabilityReason).not.toContain("upstream rejected");
    expect(httpRow?.availabilityReason).not.toContain("fold_fixture1");

    // Recover before checking timeout wording.
    vi.mocked(globalThis.fetch).mockImplementation(async () =>
      json({ projects: liveProjects.map(foldProject), total: liveProjects.length }),
    );
    await reconcileFoldSourceAvailability();

    // 4. Request timeout stores "request timed out".
    vi.mocked(globalThis.fetch).mockImplementation(async () => {
      throw new Error("Fold API GET /projects timed out (30000ms backstop)");
    });

    for (let i = 0; i < FOLD_SOURCE_UNREACHABLE_MISS_THRESHOLD; i += 1) {
      await reconcileFoldSourceAvailability();
    }

    expect(getFoldSource("fold:div-example-memory")?.availabilityReason).toBe(
      "the endpoint did not answer (request timed out)",
    );
  });

  it("normalizes older stored unreachable reasons on read without changing SQLite and keeps current or missing reasons", async () => {
    await syncSources();
    const db = getPlayerOneDb();
    const setRaw = db.prepare("UPDATE fold_sources SET availability = ?, availability_reason = ? WHERE id = ?");
    const readRaw = db.prepare("SELECT availability_reason FROM fold_sources WHERE id = ?");

    const legacyReasons = [
      "the endpoint did not answer (fetch failed (cause: connect ECONNREFUSED 127.0.0.1:8765))",
      "the endpoint did not answer (credential resolution failed: vault read failed)",
      "endpoint did not answer",
    ];
    for (const raw of legacyReasons) {
      setRaw.run("unreachable", raw, "fold:div-example-memory");
      expect(getFoldSource("fold:div-example-memory")?.availabilityReason).toBe("the endpoint did not answer");
      expect(listFoldSources().find((row) => row.id === "fold:div-example-memory")?.availabilityReason).toBe(
        "the endpoint did not answer",
      );
      const stored = readRaw.get("fold:div-example-memory") as { availability_reason: string | null } | undefined;
      expect(stored?.availability_reason).toBe(raw);
    }

    const validShortReasons = [
      "the endpoint did not answer",
      "the endpoint did not answer (fetch failed)",
      "the endpoint did not answer (fetch failed (ECONNREFUSED))",
      "the endpoint did not answer (HTTP 503)",
      "the endpoint did not answer (request timed out)",
      "the endpoint did not answer (credential resolution failed)",
      "the endpoint did not answer (no credential for this endpoint)",
    ];
    for (const reason of validShortReasons) {
      setRaw.run("unreachable", reason, "fold:div-example-memory");
      expect(getFoldSource("fold:div-example-memory")?.availabilityReason).toBe(reason);
    }

    const missingReason = "project-mem-a was not found on its Fold (404)";
    setRaw.run("missing", missingReason, "fold:div-example-memory");
    expect(getFoldSource("fold:div-example-memory")).toMatchObject({
      availability: "missing",
      availabilityReason: missingReason,
    });
  });
});
