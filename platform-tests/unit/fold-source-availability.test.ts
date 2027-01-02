/**
 * #700 -- a discovered Fold source whose project no longer exists on the
 * endpoint is still offered as connectable and 404s on every search.
 *
 * The reproduction is the issue's own fixture: two discovered sources on one
 * endpoint, one of which vanishes from the endpoint between two sweeps. On
 * tenant-1a2b3c4e nine of 55 rows were in that state, and linking one of them put
 * `[fold:roll-check-probe] error: Fold API POST /projects/e1e9b993-.../search
 * failed (404)` on every context_search the project ran.
 *
 * Everything here drives the real path: the real catalogue sync, the real
 * source policy, the real fan-out provider. Only `fetch` is doubled, so the
 * endpoint's answers are the fixture and nothing else is.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../runtime/src/infra/domain-events/publishers.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  emitContextConnectionsUpdated: vi.fn(),
}));

/** Endpoint URLs whose credential RESOLUTION throws, as a broken vault read
 *  does. Not the same as having no credential: one is a fact about the
 *  endpoint, the other is a failure to establish one. */
const credentialMocks = vi.hoisted(() => ({ throwFor: new Set<string>() }));

vi.mock("../../runtime/src/knowledge/fold-endpoint-credentials.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../runtime/src/knowledge/fold-endpoint-credentials.js")>();
  return {
    ...actual,
    resolveFoldEndpointCredential: async (descriptor: { url: string; tokenVar: string; label?: string }) => {
      if (credentialMocks.throwFor.has(descriptor.url)) {
        throw new Error("vault read failed: broker unavailable");
      }
      return actual.resolveFoldEndpointCredential(descriptor);
    },
  };
});

import {
  getFoldSource,
  listFoldSources,
  listMissingFoldSources,
  removeStaleMissingFoldSources,
  setFoldSourceAvailability,
} from "../../runtime/src/context-sources/store.js";
import {
  listSources,
  reconcileFoldSourceAvailability,
  syncSources,
} from "../../runtime/src/context-sources/service.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import {
  closeOrchestrationDb as closeDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";
import { resolveEffectiveContextSources } from "../../runtime/src/knowledge/context-source-resolver.js";
import {
  FOLD_SOURCE_UNREACHABLE_TRUST_MS,
  describeUnavailableFoldSource,
  searchFoldSource,
} from "../../runtime/src/search/context-search-providers.js";
import { resolveContextSearchSources } from "../../runtime/src/search/context-search-scope.js";

const ENDPOINT = "https://fold.invalid";
/** A second registered endpoint, so an unreadable one can be told from the
 *  whole instance being unreadable. */
const SECOND_ENDPOINT = "https://fold-two.invalid";

type FixtureProject = { id: string; slug: string; name: string; extra?: Record<string, unknown> };

/** The endpoint's live project list. Removing an entry is how a project
 *  "vanishes" between two sweeps. */
let liveProjects: FixtureProject[];
/** When true the endpoint answers nothing at all -- the outage case, which
 *  must never be mistaken for every project having been deleted. */
let endpointDown: boolean;

let directory: string;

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
    ...project.extra,
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "fold-source-availability-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
  vi.stubEnv("FOLD_URL", ENDPOINT);
  vi.stubEnv("FOLD_TOKEN", "test-token");
  liveProjects = [
    { id: "project-live", slug: "live-catalogue", name: "Live catalogue" },
    { id: "project-gone", slug: "roll-check-probe", name: "Roll check probe" },
  ];
  endpointDown = false;
  credentialMocks.throwFor.clear();

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
    if (endpointDown) {
      throw new TypeError("fetch failed");
    }
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.pathname === "/projects") {
      return json({ projects: liveProjects.map(foldProject), total: liveProjects.length });
    }
    const single = /^\/projects\/([^/]+)$/.exec(url.pathname);
    if (single) {
      const ref = decodeURIComponent(single[1]);
      const found = liveProjects.find((project) => project.id === ref || project.slug === ref);
      return found ? json(foldProject(found)) : json({ error: { message: "Project not found" } }, 404);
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
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

/** The policy facts the fan-out and the management list read, built the way
 *  the runtime builds them: from the stored rows, with no probe. */
function policySources() {
  return listSources().map((source) => ({
    id: source.id,
    type: source.type,
    custom: source.isManual === true,
    instanceEndpoint: true,
    availability: source.availability,
  }));
}

describe("#700 a discovered source whose project vanished from the endpoint", () => {
  it("is marked missing by the sweep that already lists the endpoint's projects", async () => {
    await syncSources();
    expect(listFoldSources().map((source) => source.id).toSorted()).toEqual([
      "fold:live-catalogue",
      "fold:roll-check-probe",
    ]);
    expect(getFoldSource("fold:roll-check-probe")?.availability).toBe("ok");

    // The project is deleted on the Fold side between two sweeps.
    liveProjects = liveProjects.filter((project) => project.slug !== "roll-check-probe");
    await syncSources();

    const gone = getFoldSource("fold:roll-check-probe");
    expect(gone?.availability).toBe("missing");
    expect(gone?.availabilityReason).toMatch(/not in the endpoint's project list/i);
    expect(gone?.availabilityCheckedAt).toBeTruthy();
    // The surviving row is untouched, which is the control that the sweep is
    // discriminating rather than blanket-marking.
    expect(getFoldSource("fold:live-catalogue")?.availability).toBe("ok");
    // Nothing is deleted by the reconcile itself.
    expect(listFoldSources()).toHaveLength(2);
  });

  it("is no longer offered as a connectable source for a project", async () => {
    await syncSources();
    liveProjects = liveProjects.filter((project) => project.slug !== "roll-check-probe");
    await syncSources();

    const visible = resolveEffectiveContextSources({
      sources: policySources(),
      memoryBindings: [],
      workspaceBindings: [],
      selection: { kind: "management-visible" },
    });
    expect(visible.allowedSourceIds).toEqual(["fold:live-catalogue"]);
    expect(visible.rejected).toEqual([
      expect.objectContaining({ sourceId: "fold:roll-check-probe", reason: "source_unavailable" }),
    ]);
  });

  it("is skipped by the fan-out with a named line instead of a 404 per search", async () => {
    await syncSources();
    liveProjects = liveProjects.filter((project) => project.slug !== "roll-check-probe");
    await syncSources();

    const source = listSources().find((candidate) => candidate.id === "fold:roll-check-probe")!;
    const fetchCallsBefore = vi.mocked(globalThis.fetch).mock.calls.length;
    await expect(searchFoldSource(source, "anything", 5)).rejects.toMatchObject({
      name: "SourceNotSearchedError",
      message: expect.stringMatching(/no longer exists on its Fold endpoint/i),
    });
    // The point of persisting the state: the search asked Fold nothing.
    expect(vi.mocked(globalThis.fetch).mock.calls.length).toBe(fetchCallsBefore);

    // Control: the live source is still searched, so the skip is not blanket.
    const live = listSources().find((candidate) => candidate.id === "fold:live-catalogue")!;
    await expect(searchFoldSource(live, "anything", 5)).resolves.toEqual([]);
    expect(vi.mocked(globalThis.fetch).mock.calls.length).toBeGreaterThan(fetchCallsBefore);
  });

  it("does not judge a source that carries its own captured credential", async () => {
    await syncSources();
    // Fold scopes /projects per credential. A row searched with a captured
    // token can name a project this instance's own token cannot see, so the
    // endpoint's list says nothing about it.
    getPlayerOneDb()
      .prepare("UPDATE fold_sources SET config_json = ?, fold_project_id = ? WHERE id = ?")
      .run(
        JSON.stringify({ slug: "private", url: ENDPOINT, tokenVar: "FOLD_TOKEN", credentialRef: "vault:secret" }),
        "not-in-the-list",
        "fold:roll-check-probe",
      );
    await reconcileFoldSourceAvailability();
    expect(getFoldSource("fold:roll-check-probe")?.availability).toBe("ok");

    // Control: the same row without the captured credential is marked.
    getPlayerOneDb()
      .prepare("UPDATE fold_sources SET config_json = ? WHERE id = ?")
      .run(
        JSON.stringify({ slug: "private", url: ENDPOINT, tokenVar: "FOLD_TOKEN" }),
        "fold:roll-check-probe",
      );
    await reconcileFoldSourceAvailability();
    expect(getFoldSource("fold:roll-check-probe")?.availability).toBe("missing");
  });

  it("keeps working when the stored project id is stale but the slug still resolves", async () => {
    await syncSources();
    // F4's other half: the row's fold_project_id is not a live project, but the
    // slug is. The search really runs, so the row is not missing. Driven
    // through the reconcile rather than the catalogue sync, because the sync
    // would repair the identity from the endpoint's own list first.
    getPlayerOneDb()
      .prepare("UPDATE fold_sources SET fold_project_id = ? WHERE id = ?")
      .run("00000000-0000-4000-8000-000000000001", "fold:live-catalogue");
    await reconcileFoldSourceAvailability();
    expect(getFoldSource("fold:live-catalogue")?.availability).toBe("ok");
  });
});

describe("#700 an endpoint that did not answer", () => {
  it("keeps sources ok and searchable after one miss, and marks them unreachable only after repeated misses (T-1210)", async () => {
    await syncSources();
    endpointDown = true;

    // One missed answer never flips previously healthy sources to unreachable.
    const firstMiss = await reconcileFoldSourceAvailability();
    expect(firstMiss.endpoints).toEqual({ total: 1, answered: 0 });
    expect(firstMiss.changed).toEqual([]);
    expect(listFoldSources().every((row) => row.availability === "ok")).toBe(true);
    // Search still attempts the source rather than refusing it as unreachable.
    const sourceBeforeThreshold = listSources().find((candidate) => candidate.id === "fold:live-catalogue")!;
    expect(describeUnavailableFoldSource(sourceBeforeThreshold)).toBeNull();

    // Repeated misses (3 consecutive unanswered checks) mark rows unreachable, never missing, and delete nothing.
    await reconcileFoldSourceAvailability();
    expect(listFoldSources().every((row) => row.availability === "ok")).toBe(true);
    await reconcileFoldSourceAvailability();

    const rows = listFoldSources();
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.availability === "unreachable")).toBe(true);
    expect(rows[0]?.availabilityReason).toMatch(/endpoint did not answer/i);

    // And it recovers on the next sweep that reaches the endpoint.
    endpointDown = false;
    await reconcileFoldSourceAvailability();
    expect(listFoldSources().every((row) => row.availability === "ok")).toBe(true);
  });
});

describe("#700 an unreachable reading is trusted only while it is fresh", () => {
  it("skips a source the sweep has just watched fail, and tries a stale one anyway", async () => {
    await syncSources();
    const source = listSources().find((candidate) => candidate.id === "fold:live-catalogue")!;

    const fresh = { ...source, availability: "unreachable" as const, availabilityReason: "the endpoint did not answer" };
    // Fresh: one whole fan-out of requests to an endpoint we have just watched
    // fail is worth saving.
    expect(
      describeUnavailableFoldSource(
        { ...fresh, availabilityCheckedAt: new Date(Date.now() - 60_000).toISOString() },
        Date.now(),
      ),
    ).toMatch(/could not be reached/i);
    // Stale: the sweep may not run again for days, and a reader must not go on
    // asserting an outage it stopped checking for. Try it; its own failure is
    // the honest answer.
    expect(
      describeUnavailableFoldSource(
        { ...fresh, availabilityCheckedAt: new Date(Date.now() - 2 * FOLD_SOURCE_UNREACHABLE_TRUST_MS).toISOString() },
        Date.now(),
      ),
    ).toBeNull();
    // A missing row is a durable fact about the catalogue and never expires.
    expect(
      describeUnavailableFoldSource(
        {
          ...source,
          availability: "missing",
          availabilityReason: "gone",
          availabilityCheckedAt: new Date(0).toISOString(),
        },
        Date.now(),
      ),
    ).toMatch(/no longer exists/i);
  });
});

describe("#700 stale rows are removed, on a window", () => {
  it("keeps a row missing for less than the window and removes one past it", async () => {
    await syncSources();
    const now = new Date("2026-09-10T00:00:00.000Z");
    setFoldSourceAvailability(
      [
        { id: "fold:roll-check-probe", availability: "missing", reason: "gone" },
        { id: "fold:live-catalogue", availability: "missing", reason: "gone" },
      ],
      new Date("2026-09-01T00:00:00.000Z"),
    );
    // One of them is re-observed six days later, which restamps nothing --
    // the timestamp says when the row entered the state, not when we last
    // looked -- so both are nine days old here.
    getPlayerOneDb()
      .prepare("UPDATE fold_sources SET availability_checked_at = ? WHERE id = ?")
      .run("2026-09-05T00:00:00.000Z", "fold:live-catalogue");

    const removed = removeStaleMissingFoldSources(now, 7 * 24 * 60 * 60 * 1000);
    expect(removed).toEqual(["fold:roll-check-probe"]);
    expect(listFoldSources().map((row) => row.id)).toEqual(["fold:live-catalogue"]);
  });

  it("never removes a row that backs a Memory Space or Workspace", async () => {
    await syncSources();
    setFoldSourceAvailability(
      [{ id: "fold:roll-check-probe", availability: "missing", reason: "gone" }],
      new Date("2026-01-01T00:00:00.000Z"),
    );
    const now = new Date("2026-09-10T00:00:00.000Z");
    const week = 7 * 24 * 60 * 60 * 1000;
    // The row is a resource's binding, not a standalone catalogue entry:
    // deleting it would break the resource rather than tidy up after it.
    expect(removeStaleMissingFoldSources(now, week, () => new Set(["fold:roll-check-probe"]))).toEqual([]);
    expect(listMissingFoldSources(new Set(["fold:roll-check-probe"]))).toEqual([]);
    expect(listFoldSources()).toHaveLength(2);
    // Control: unprotected, the same row goes.
    expect(removeStaleMissingFoldSources(now, week)).toEqual(["fold:roll-check-probe"]);
  });

  it("never removes an unreachable row", async () => {
    await syncSources();
    setFoldSourceAvailability(
      [{ id: "fold:roll-check-probe", availability: "unreachable", reason: "endpoint did not answer" }],
      new Date("2026-01-01T00:00:00.000Z"),
    );
    expect(removeStaleMissingFoldSources(new Date("2026-09-10T00:00:00.000Z"), 7 * 24 * 60 * 60 * 1000)).toEqual([]);
    expect(listFoldSources()).toHaveLength(2);
  });
});

describe("#700 rows written before the column exists", () => {
  it("default to ok, so nothing changes until a sweep has looked", async () => {
    // Open the store first: the one-shot legacy import refuses to run against
    // a non-empty destination, and this case seeds the table by hand.
    expect(listSources()).toEqual([]);
    // The upgrade case: a row created by an older build, read by this one.
    getPlayerOneDb()
      .prepare(
        `INSERT INTO fold_sources (id, name, description, config_json, created_at, updated_at,
                                   endpoint_url, fold_project_id, is_manual)
         VALUES (?, ?, NULL, ?, ?, ?, ?, ?, 0)`,
      )
      .run(
        "fold:legacy",
        "Legacy row",
        JSON.stringify({ slug: "legacy", url: ENDPOINT, tokenVar: "FOLD_TOKEN" }),
        "2026-08-14T00:00:00.000Z",
        "2026-08-14T00:00:00.000Z",
        ENDPOINT,
        "legacy-project",
      );
    const row = getFoldSource("fold:legacy");
    expect(row?.availability).toBe("ok");
    expect(row?.availabilityCheckedAt).toBeNull();

    const scope = resolveContextSearchSources("agent-1", listSources(), undefined, {
      kind: "management-visible",
    });
    expect(scope.allowedSourceIds).toContain("fold:legacy");
  });
});

describe("#700 what the sweep says about itself", () => {
  // F4 of the 0.3.187 shakedown: the summary was logged only when something
  // had changed, so a healthy tenant logged nothing at all and a sweep that
  // had silently stopped running read exactly like a quiet one. The line is
  // now unconditional; only the per-source ids wait for a change.
  it("says the counts, the endpoints and changed 0 on a run where nothing moved", async () => {
    await syncSources();
    const first = await reconcileFoldSourceAvailability();
    expect(first.changed).toEqual([]);

    const quiet = await reconcileFoldSourceAvailability();
    expect(quiet.changed).toEqual([]);
    expect(quiet.removed).toEqual([]);
    expect(quiet.line).toBe(
      "[fold-sources] availability: 2 ok, 0 missing, 0 unreachable, 0 skipped; endpoints 1/1 answered; changed 0",
    );
    // The counts add up to the table, which is what makes "2 ok" evidence
    // that the sweep read every row rather than an unknown subset.
    expect(quiet.counts.ok + quiet.counts.missing + quiet.counts.unreachable + quiet.skipped).toBe(
      listFoldSources().length,
    );
  });

  it("names the sources on the run that moved them, and stops naming them on the next", async () => {
    await syncSources();
    liveProjects = liveProjects.filter((project) => project.slug !== "roll-check-probe");

    const changed = await reconcileFoldSourceAvailability();
    expect(changed.line).toBe(
      "[fold-sources] availability: 1 ok, 1 missing, 0 unreachable, 0 skipped; endpoints 1/1 answered; " +
        "changed 1 (fold:roll-check-probe)",
    );

    // The state is unchanged on the next pass, so the counts still report the
    // missing row while the per-source detail goes quiet.
    const quiet = await reconcileFoldSourceAvailability();
    expect(quiet.line).toBe(
      "[fold-sources] availability: 1 ok, 1 missing, 0 unreachable, 0 skipped; endpoints 1/1 answered; changed 0",
    );
  });

  it("says what it removed, and counts the rows it had nothing to say about", async () => {
    await syncSources();
    // One row already missing past the window, one row carrying its own
    // captured credential -- which the sweep must not judge, and so must not
    // count as ok either. The missing row is still counted as missing on the
    // pass that removes it: the counts say what the pass classified, and
    // `removed` says what it then deleted.
    setFoldSourceAvailability(
      [{ id: "fold:roll-check-probe", availability: "missing", reason: "gone" }],
      new Date("2026-01-01T00:00:00.000Z"),
    );
    getPlayerOneDb()
      .prepare("UPDATE fold_sources SET config_json = ? WHERE id = ?")
      .run(
        JSON.stringify({ slug: "live-catalogue", url: ENDPOINT, tokenVar: "FOLD_TOKEN", credentialRef: "vault:secret" }),
        "fold:live-catalogue",
      );
    liveProjects = liveProjects.filter((project) => project.slug !== "roll-check-probe");

    const sweep = await reconcileFoldSourceAvailability({ now: new Date("2026-09-10T00:00:00.000Z") });
    expect(sweep.line).toBe(
      "[fold-sources] availability: 0 ok, 1 missing, 0 unreachable, 1 skipped; endpoints 1/1 answered; " +
        "changed 0; removed 1 stale (fold:roll-check-probe)",
    );
  });

  it("says how many endpoints answered, so an outage is not a quiet healthy run", async () => {
    await syncSources();
    endpointDown = true;

    // First miss reports 0/1 endpoints answered while deferring the unreachable flip.
    const first = await reconcileFoldSourceAvailability();
    expect(first.endpoints).toEqual({ total: 1, answered: 0 });
    expect(first.line).toContain("endpoints 0/1 answered");
    expect(first.line).toContain("0 ok, 0 missing, 0 unreachable, 2 skipped");

    // Once repeated misses (3 consecutive) reach the threshold, the sweep marks and counts them unreachable.
    await reconcileFoldSourceAvailability();
    const sweep = await reconcileFoldSourceAvailability();
    expect(sweep.endpoints).toEqual({ total: 1, answered: 0 });
    expect(sweep.line).toContain("endpoints 0/1 answered");
    expect(sweep.line).toContain("0 ok, 0 missing, 2 unreachable");
  });
});

describe("#700 an endpoint whose credential resolver throws", () => {
  /** A row on the second endpoint, seeded after the store is open so the
   *  one-shot legacy import (which refuses a non-empty destination) has run. */
  function seedSecondEndpointSource(): void {
    getPlayerOneDb()
      .prepare(
        `INSERT INTO fold_sources (id, name, description, config_json, created_at, updated_at,
                                   endpoint_url, fold_project_id, is_manual)
         VALUES (?, ?, NULL, ?, ?, ?, ?, ?, 0)`,
      )
      .run(
        "fold:second-endpoint",
        "Second endpoint project",
        JSON.stringify({ slug: "second-endpoint", url: SECOND_ENDPOINT, tokenVar: "FOLD_TOKEN_TWO" }),
        "2026-09-01T00:00:00.000Z",
        "2026-09-01T00:00:00.000Z",
        SECOND_ENDPOINT,
        "project-second",
      );
  }

  /** Register the second endpoint and break its credential resolution. */
  function breakSecondEndpointCredential(): void {
    vi.stubEnv("FOLD_ENDPOINTS", JSON.stringify([{ url: SECOND_ENDPOINT, tokenVar: "FOLD_TOKEN_TWO" }]));
    credentialMocks.throwFor.add(SECOND_ENDPOINT);
  }

  it("did not answer: its rows go unreachable after repeated misses, and it counts as unanswered", async () => {
    // Coordinator's ruling, 2026-09-04: a resolver that throws is an endpoint
    // that did not answer, exactly as no credential is, and never a deletion.
    // Before this, the throw came out of `resolveFoldEndpoints` and ended the
    // whole sweep: nothing marked, no summary, one warn line.
    await syncSources();
    seedSecondEndpointSource();
    breakSecondEndpointCredential();

    const first = await reconcileFoldSourceAvailability();
    expect(first.endpoints).toEqual({ total: 2, answered: 1 });
    expect(first.line).toBe(
      "[fold-sources] availability: 2 ok, 0 missing, 0 unreachable, 1 skipped; endpoints 1/2 answered; changed 0",
    );
    // One miss keeps the last state instead of dropping the source immediately.
    expect(getFoldSource("fold:second-endpoint")?.availability).toBe("ok");

    await reconcileFoldSourceAvailability();
    const sweep = await reconcileFoldSourceAvailability();

    expect(sweep.endpoints).toEqual({ total: 2, answered: 1 });
    expect(sweep.line).toBe(
      "[fold-sources] availability: 2 ok, 0 missing, 1 unreachable, 0 skipped; endpoints 1/2 answered; " +
        "changed 1 (fold:second-endpoint)",
    );
    const row = getFoldSource("fold:second-endpoint");
    expect(row?.availability).toBe("unreachable");
    expect(row?.availabilityReason).toBe("the endpoint did not answer (credential resolution failed)");
    expect(row?.availabilityReason).not.toContain("vault read failed");
    // Never missing, and never removed: we could not ask.
    expect(sweep.removed).toEqual([]);
    expect(listFoldSources()).toHaveLength(3);
    // The control that the marking is per endpoint: the endpoint that did
    // answer is judged normally, on the same pass.
    expect(getFoldSource("fold:live-catalogue")?.availability).toBe("ok");
    expect(getFoldSource("fold:roll-check-probe")?.availability).toBe("ok");
  });

  it("does not take the catalogue sync down with it either", async () => {
    await syncSources();
    seedSecondEndpointSource();
    breakSecondEndpointCredential();

    // Same resolver, same throw, the other caller: the endpoint that answers
    // is still synced; repeated unanswered syncs (3 consecutive) mark the second endpoint unreachable.
    await expect(syncSources()).resolves.toMatchObject({ synced: 2 });
    await expect(syncSources()).resolves.toMatchObject({ synced: 2 });
    await expect(syncSources()).resolves.toMatchObject({ synced: 2 });
    expect(getFoldSource("fold:second-endpoint")?.availability).toBe("unreachable");
  });
});

describe("a repository project's origin reaches the source config, and no secret does", () => {
  it("stores the owner, repository and branch beside the provider and root, and nothing else the answer carried", async () => {
    liveProjects = [
      {
        id: "project-repo",
        slug: "player-one",
        name: "Player One repository",
        extra: {
          provider: "github",
          root_path: "/data/repos/player-one/player-one-player-one",
          remote_owner: "player-one",
          remote_repo: "player-one",
          remote_branch: "main",
          // A hostile or future answer: none of this may be stored.
          access_token: "ghp_fixture-secret",
          webhook_secret: "whsec_fixture-secret",
          connected_account_id: "account-1",
        },
      },
    ];
    await syncSources();
    const config = getFoldSource("fold:player-one")?.config as Record<string, unknown>;
    expect(config).toMatchObject({
      slug: "player-one",
      projectId: "project-repo",
      provider: "github",
      rootPath: "/data/repos/player-one/player-one-player-one",
      remoteOwner: "player-one",
      remoteRepo: "player-one",
      remoteBranch: "main",
    });
    expect(Object.keys(config).toSorted()).toEqual(
      ["projectId", "provider", "remoteBranch", "remoteOwner", "remoteRepo", "rootPath", "slug", "tokenVar", "url"].toSorted(),
    );
    expect(JSON.stringify(config)).not.toContain("fixture-secret");
  });

  it("stores no origin for a local project", async () => {
    liveProjects = [{ id: "project-local", slug: "notes", name: "Notes" }];
    await syncSources();
    const config = getFoldSource("fold:notes")?.config as Record<string, unknown>;
    expect(config).not.toHaveProperty("remoteOwner");
    expect(config).not.toHaveProperty("remoteRepo");
    expect(config).not.toHaveProperty("remoteBranch");
  });
});
