import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import {
  MEMORY_SPACE_BASELINE_VERSION,
  MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY,
} from "../memory-spaces/provider.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { ENGRAM_PERIODIC_CLEANUP_MIN_INTERVAL_MS, ENGRAM_PERIODIC_CLEANUP_PENDING_KEY } from "./policy.js";
import {
  cancelActiveEngram,
  clearEngramCircuitCooldown,
  clearEngramMemorySpaceCooldown,
  deleteEngramMemory,
  claimNextEngram,
  enqueueEngram,
  extendEngramHealthCheckDeadline,
  faultEngramQueueItem,
  finishEngramRun,
  getActiveEngramBySession,
  getEngramCoordinatorSettings,
  getEngramMemorySettings,
  getEngramRun,
  importLegacyEngramSettings,
  isEngramBaselineMaintenanceDue,
  listActiveEngramQueueItems,
  listEngramQueue,
  listEngramRuns,
  listEngramHealthChecksDue,
  listEngramMissedHealthChecks,
  markEngramRunning,
  markEngramHealthCheckSent,
  prepareEngramLaunch,
  recordEngramCheckpoint,
  recordEngramBaselineMaintenance,
  recordEngramFailureEpisode,
  ENGRAM_MEMORY_PARK_MAX_COOLDOWN_MS,
  ENGRAM_SYSTEMIC_FAILURE_WINDOW_MS,
  engramMemoryParkCooldownMs,
  recordEngramMemorySpaceCooldown,
  recordEngramProbationarySuccess,
  recordEngramSuspiciousFailure,
  recoverEngramLeases,
  recoverExpiredEngramLaunches,
  recoverExpiredEngramLeases,
  reenableEngramCircuit,
  syncEngramMemoryInventory,
  updateEngramCoordinatorSettings,
  updateEngramMemorySettings,
} from "./store.js";

const openDatabases: DatabaseSync[] = [];
const BASE_TIME = Date.parse("2026-07-21T12:00:00.000Z");
const ESTABLISHED_CLEANUP_TIME = new Date(BASE_TIME - 30 * 24 * 60 * 60_000).toISOString();
const LOCAL_PERMANENT_FAILURE = {
  scope: "memory_space",
  permanence: "permanent",
  category: "contract",
  code: "memory_contract_invalid",
  reason: "WRITE.md is missing a valid filing contract.",
  remediation: "Repair WRITE.md, then re-enable sleep for this Memory Space.",
} as const;

function createDb(): DatabaseSync {
  const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
  migratePlayerOneDb(db);
  openDatabases.push(db);
  return db;
}

function markInitialCleanupComplete(db: DatabaseSync, slugs: readonly string[]): void {
  if (slugs.length === 0) {
    return;
  }
  const placeholders = slugs.map(() => "?").join(", ");
  db.prepare(
    `UPDATE engram_memory_settings
        SET initial_cleanup_pending = 0, last_cleanup_completed_at = ?
      WHERE slug IN (${placeholders})`,
  ).run(ESTABLISHED_CLEANUP_TIME, ...slugs);
}

function seedSpaces(db: DatabaseSync, slugs: readonly string[], initialCleanupPending = false): void {
  importLegacyEngramSettings(
    slugs.map((slug) => ({
      slug,
      title: slug,
      sleepEnabled: true,
      thresholdFiles: 10,
      thresholdMinutes: 60,
    })),
    db,
  );
  if (!initialCleanupPending) {
    markInitialCleanupComplete(db, slugs);
  }
}

function enqueue(db: DatabaseSync, slug: string, priority = 1) {
  return enqueueEngram({ slug, triggerKind: "automatic", reason: "files", priority }, db);
}

function prepare(
  db: DatabaseSync,
  queueId: string,
  owner: string,
  sessionKey: string,
  leaseExpiresAt: number,
  pendingSnapshot: string[] = ["inbox/one.md", "inbox/two.md"],
) {
  return prepareEngramLaunch(
    {
      queueId,
      leaseOwner: owner,
      sessionKey,
      targetBinding: {
        memoryId: `memory:${sessionKey}`,
        bindingVersion: 1,
        rootFingerprint: `root:${sessionKey}`,
        workspaceId: `workspace:${sessionKey}`,
        basePath: null,
        foldSourceId: `fold:${sessionKey}`,
        foldProjectSlug: sessionKey,
        foldProjectId: `fold-project:${sessionKey}`,
        foldEndpointUrl: null,
        layout: "two-zone",
        indexedRoot: "memory",
        excludedRoots: ["memory/nested"],
        zoneRootsExplicit: false,
        zones: [{ path: "inbox", policy: "curated" }],
      },
      pendingSnapshot,
      leaseExpiresAt,
    },
    db,
  );
}

function startRun(
  db: DatabaseSync,
  slug: string,
  runId: string,
  owner = `owner:${slug}`,
  leaseMs = 60_000,
  pendingSnapshot?: string[],
) {
  enqueue(db, slug);
  const now = Date.now();
  const claimed = claimNextEngram(8, owner, leaseMs, now, db);
  if (!claimed) {
    throw new Error(`Failed to claim ${slug}`);
  }
  prepare(db, claimed.id, owner, `agent:engram:sleep:${slug}:${runId}`, now + leaseMs, pendingSnapshot);
  const run = markEngramRunning(
    {
      queueId: claimed.id,
      runId,
      agentRunId: `agent-run:${runId}`,
      leaseOwner: owner,
    },
    db,
  );
  return { queueId: claimed.id, run };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(BASE_TIME);
});

afterEach(() => {
  for (const db of openDatabases.splice(0)) {
    db.close();
  }
  vi.useRealTimers();
});

describe("a Memory Space's own cooldown (#710)", () => {
  const UNVERIFIED = {
    scope: "memory_space",
    permanence: "unknown",
    category: "completion",
    code: "completion_unverified",
    reason: "The run ended without calling memory_system_sleep_complete.",
    remediation: "Check the run's transcript.",
  } as const;

  it("parks the trigger's space and nothing else", () => {
    const db = createDb();
    seedSpaces(db, ["affiliate-websites", "sibling"]);
    const trigger = startRun(db, "affiliate-websites", "unverified-run");
    const sibling = startRun(db, "sibling", "sibling-run");

    const parked = recordEngramMemorySpaceCooldown(
      {
        triggerQueueId: trigger.queueId,
        reason: "Engram session ended without verified completion",
        failure: UNVERIFIED,
        now: BASE_TIME,
      },
      db,
    );
    expect(parked).toEqual({
      applied: true,
      faultedRunIds: [trigger.run.id],
      cooldownUntil: BASE_TIME + 24 * 60 * 60_000,
      consecutiveParks: 1,
      signature: "completion/completion_unverified",
      sameFailureSlugs: ["affiliate-websites"],
      parkedSpaces: [{ slug: "affiliate-websites", signature: "completion/completion_unverified" }],
      systemic: null,
    });

    // The trigger's run is settled as failed, with its classification, and
    // its queue row is gone: the same settlement a global episode makes.
    expect(getEngramRun(trigger.run.id, db)).toMatchObject({
      status: "failed",
      error: "Engram session ended without verified completion",
      failureScope: "memory_space",
      failurePermanence: "unknown",
      failureCode: "completion_unverified",
    });
    expect(getEngramMemorySettings("affiliate-websites", db)).toMatchObject({
      sleepEnabled: true,
      cooldownUntil: BASE_TIME + 24 * 60 * 60_000,
      faultReason: "Engram session ended without verified completion",
      faultCode: "completion_unverified",
    });

    // The sibling keeps sleeping and the coordinator row is untouched.
    expect(getEngramRun(sibling.run.id, db)?.status).toBe("running");
    expect(listActiveEngramQueueItems(db).map((item) => item.id)).toEqual([sibling.queueId]);
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 0,
      cooldownUntil: null,
      lastFailureAt: null,
    });
    expect(getEngramMemorySettings("sibling", db)).toMatchObject({ cooldownUntil: null, faultAt: null });
  });

  it("does nothing for a trigger that is no longer active", () => {
    const db = createDb();
    seedSpaces(db, ["affiliate-websites"]);
    const trigger = startRun(db, "affiliate-websites", "settled-run");
    finishEngramRun({ runId: trigger.run.id, status: "completed", pendingAfter: 0, now: BASE_TIME }, db);

    expect(
      recordEngramMemorySpaceCooldown(
        { triggerQueueId: trigger.queueId, reason: "late", failure: UNVERIFIED, now: BASE_TIME + 1 },
        db,
      ),
    ).toEqual({
      applied: false,
      faultedRunIds: [],
      cooldownUntil: null,
      consecutiveParks: 0,
      signature: null,
      sameFailureSlugs: [],
      parkedSpaces: [],
      systemic: null,
    });
    expect(getEngramMemorySettings("affiliate-websites", db)?.cooldownUntil).toBeNull();
  });

  it("keeps a parked space out of the queue and the claim until the cooldown lapses", () => {
    const db = createDb();
    seedSpaces(db, ["affiliate-websites", "sibling"]);
    const trigger = startRun(db, "affiliate-websites", "unverified-run");
    const { cooldownUntil } = recordEngramMemorySpaceCooldown(
      { triggerQueueId: trigger.queueId, reason: "unverified", failure: UNVERIFIED, now: BASE_TIME },
      db,
    );

    // A manual trigger on the parked space is refused; the sibling's is not.
    expect(() => enqueue(db, "affiliate-websites")).toThrow("engram_memory_space_cooldown");
    const siblingQueued = enqueue(db, "sibling");

    // A row that reached the queue anyway (queued before the failure) is not
    // claimed while the space is parked, and the sibling's row is.
    db.prepare(
      `INSERT INTO engram_queue (id, slug, trigger_kind, reason, priority, status, queued_at, not_before_at, updated_at)
       VALUES ('parked-row', 'affiliate-websites', 'manual', 'manual', 100, 'queued', ?, ?, ?)`,
    ).run(BASE_TIME, BASE_TIME, BASE_TIME);
    // The sibling's own start interval is a separate gate: satisfy it so the
    // claim below is decided by the cooldown alone.
    db.prepare("UPDATE engram_memory_settings SET last_started_at = NULL WHERE slug = 'sibling'").run();
    expect(claimNextEngram(8, "owner:claim", 60_000, BASE_TIME + 1, db)?.id).toBe(siblingQueued.id);
    expect(claimNextEngram(8, "owner:claim", 60_000, BASE_TIME + 1, db)).toBeNull();

    // Time alone lifts it.
    expect(claimNextEngram(8, "owner:claim", 60_000, cooldownUntil!, db)?.id).toBe("parked-row");
  });

  it("includes the pause deadline, fault signature, and resume guidance in the cooldown refusal", () => {
    const db = createDb();
    seedSpaces(db, ["affiliate-websites"]);
    const trigger = startRun(db, "affiliate-websites", "unverified-run");
    const { cooldownUntil } = recordEngramMemorySpaceCooldown(
      { triggerQueueId: trigger.queueId, reason: "unverified", failure: UNVERIFIED, now: BASE_TIME },
      db,
    );
    const untilIso = new Date(cooldownUntil!).toISOString();

    let refusedMessage = "";
    try {
      enqueue(db, "affiliate-websites");
    } catch (error) {
      refusedMessage = error instanceof Error ? error.message : String(error);
    }
    expect(refusedMessage).toContain("engram_memory_space_cooldown");
    expect(refusedMessage).toContain('"affiliate-websites"');
    expect(refusedMessage).toContain(untilIso);
    expect(refusedMessage).toContain("completion/completion_unverified");
    expect(refusedMessage).toContain("does not lift a per-Space cooldown");
    expect(refusedMessage).toContain("Dashboard or Engram Settings");

    // A parked row without a stored park signature or fault code still names the deadline cleanly.
    db.prepare(
      `UPDATE engram_memory_settings
          SET park_signature = NULL, fault_category = NULL, fault_code = NULL
        WHERE slug = 'affiliate-websites'`,
    ).run();
    let plainCooldownMessage = "";
    try {
      enqueue(db, "affiliate-websites");
    } catch (error) {
      plainCooldownMessage = error instanceof Error ? error.message : String(error);
    }
    expect(plainCooldownMessage).toContain("engram_memory_space_cooldown");
    expect(plainCooldownMessage).toContain(untilIso);
    expect(plainCooldownMessage).not.toContain(" after ");
  });

  it("is cleared by the operator's cooldown clear alongside the global one", () => {
    const db = createDb();
    seedSpaces(db, ["affiliate-websites"]);
    const trigger = startRun(db, "affiliate-websites", "unverified-run");
    recordEngramMemorySpaceCooldown(
      { triggerQueueId: trigger.queueId, reason: "unverified", failure: UNVERIFIED, now: BASE_TIME },
      db,
    );
    expect(getEngramMemorySettings("affiliate-websites", db)?.cooldownUntil).not.toBeNull();

    clearEngramCircuitCooldown(BASE_TIME + 60_000, db);
    expect(getEngramMemorySettings("affiliate-websites", db)?.cooldownUntil).toBeNull();
    expect(() => enqueue(db, "affiliate-websites")).not.toThrow();
  });
});

describe("one Space's fault parks that Space; the same fault in four pauses them all (#775)", () => {
  const DAY = 24 * 60 * 60_000;
  const DEPOSIT_REJECTED = {
    scope: "memory_space",
    permanence: "transient",
    category: "target_access",
    code: "library_deposit_route_rejected",
    reason: "The workspace guard rejected memory/library/inbox.",
    remediation: "Check the Memory Space's zone policy.",
  } as const;
  const CONTRACT_UNREADABLE = {
    scope: "memory_space",
    permanence: "unknown",
    category: "contract",
    code: "write_contract_unreadable",
    reason: "WRITE.md could not be read.",
    remediation: "Check WRITE.md.",
  } as const;

  function park(
    db: DatabaseSync,
    slug: string,
    runId: string,
    failure: typeof DEPOSIT_REJECTED | typeof CONTRACT_UNREADABLE = DEPOSIT_REJECTED,
  ) {
    const trigger = startRun(db, slug, runId);
    const parked = recordEngramMemorySpaceCooldown(
      { triggerQueueId: trigger.queueId, reason: failure.reason, failure, now: Date.now() },
      db,
    );
    return { trigger, parked };
  }

  it("counts distinct Spaces with one signature: three stay parked alone, the fourth pauses every Space", () => {
    const db = createDb();
    seedSpaces(db, ["a", "b", "c", "d", "bystander"]);
    const bystander = startRun(db, "bystander", "bystander-run");

    for (const slug of ["a", "b", "c"]) {
      const { parked } = park(db, slug, `${slug}-run`);
      expect(parked.systemic).toBeNull();
      expect(getEngramMemorySettings(slug, db)).toMatchObject({
        sleepEnabled: true,
        cooldownUntil: BASE_TIME + DAY,
        parkSignature: "target_access/library_deposit_route_rejected",
        parkedAt: BASE_TIME,
        consecutiveParks: 1,
      });
    }
    // Three: the bystander still sleeps and the coordinator row never moved.
    expect(getEngramRun(bystander.run.id, db)?.status).toBe("running");
    expect(getEngramCoordinatorSettings(db)).toMatchObject({ consecutiveFailures: 0, cooldownUntil: null });

    const fourth = park(db, "d", "d-run");

    expect(fourth.parked.sameFailureSlugs).toEqual(["a", "b", "c", "d"]);
    expect(fourth.parked.systemic).toMatchObject({
      basis: "same_failure",
      spaces: ["a", "b", "c", "d"].map((slug) => ({
        slug,
        signature: "target_access/library_deposit_route_rejected",
      })),
      cancelledRunIds: [bystander.run.id],
      circuitTripped: false,
    });
    expect(fourth.parked.systemic?.reason).toContain(
      '4 Memory Spaces failed the same way (target_access/library_deposit_route_rejected) within 48 hours: "a", "b", "c", "d".',
    );
    expect(getEngramRun(fourth.trigger.run.id, db)).toMatchObject({
      status: "failed",
      failureScope: "memory_space",
      failureCode: "library_deposit_route_rejected",
    });
    expect(getEngramRun(bystander.run.id, db)?.status).toBe("cancelled");
    expect(listActiveEngramQueueItems(db)).toEqual([]);
    // The ordinary global path: a day's cooldown, the streak advanced, probation armed.
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 1,
      cooldownUntil: BASE_TIME + DAY,
      probationAfterAt: BASE_TIME + DAY,
      lastFailureReason: expect.stringContaining("target_access/library_deposit_route_rejected"),
    });
  });

  it("pauses every Space when six are parked whatever their signatures; five stay parked alone", () => {
    const db = createDb();
    const slugs = ["a", "b", "c", "d", "e", "f"];
    seedSpaces(db, [...slugs, "bystander"]);
    // Every Space reports the shared fault under its own code, as a model
    // inventing codes would: no signature ever reaches four.
    const failureFor = (slug: string) => ({ ...DEPOSIT_REJECTED, code: `deposit_rejected_${slug}` });
    const parkAs = (slug: string) => {
      const trigger = startRun(db, slug, `${slug}-run`);
      const failure = failureFor(slug);
      return recordEngramMemorySpaceCooldown(
        { triggerQueueId: trigger.queueId, reason: failure.reason, failure, now: Date.now() },
        db,
      );
    };
    const bystander = startRun(db, "bystander", "bystander-run");

    for (const slug of slugs.slice(0, 5)) {
      const parked = parkAs(slug);
      expect(parked.sameFailureSlugs).toEqual([slug]);
      expect(parked.systemic).toBeNull();
    }
    expect(getEngramRun(bystander.run.id, db)?.status).toBe("running");
    expect(getEngramCoordinatorSettings(db)).toMatchObject({ consecutiveFailures: 0, cooldownUntil: null });

    const sixth = parkAs("f");
    expect(sixth.parkedSpaces.map((space) => space.slug)).toEqual(slugs);
    expect(sixth.systemic).toMatchObject({
      basis: "mixed_failures",
      spaces: slugs.map((slug) => ({ slug, signature: `target_access/deposit_rejected_${slug}` })),
      cancelledRunIds: [bystander.run.id],
    });
    expect(sixth.systemic?.reason).toContain("6 Memory Spaces failed within 48 hours in different ways");
    expect(getEngramRun(bystander.run.id, db)?.status).toBe("cancelled");
    expect(getEngramCoordinatorSettings(db)).toMatchObject({ consecutiveFailures: 1, cooldownUntil: BASE_TIME + DAY });
  });

  it("names the shared signature when four failing the same way and six in all both hold", () => {
    const db = createDb();
    seedSpaces(db, ["x", "y", "a", "b", "c", "d"]);
    park(db, "x", "x-run", CONTRACT_UNREADABLE);
    park(db, "y", "y-run", CONTRACT_UNREADABLE);
    park(db, "a", "a-run");
    park(db, "b", "b-run");
    park(db, "c", "c-run");
    const sixth = park(db, "d", "d-run");
    expect(sixth.parked.parkedSpaces).toHaveLength(6);
    expect(sixth.parked.systemic?.basis).toBe("same_failure");
    expect(sixth.parked.systemic?.spaces.map((space) => space.slug)).toEqual(["a", "b", "c", "d"]);
  });

  it("lets the operator lift one parked Space early without touching the others or the global row", () => {
    const db = createDb();
    seedSpaces(db, ["a", "b", "c", "d"]);
    park(db, "a", "a-run");
    park(db, "b", "b-run");
    park(db, "c", "c-run");

    expect(clearEngramMemorySpaceCooldown("b", BASE_TIME + 60_000, db)).toMatchObject({
      slug: "b",
      cooldownUntil: null,
      parkSignature: null,
      parkedAt: null,
      consecutiveParks: 0,
      // The fault stays as diagnostic history.
      faultCode: "library_deposit_route_rejected",
    });
    for (const slug of ["a", "c"]) {
      expect(getEngramMemorySettings(slug, db)).toMatchObject({ cooldownUntil: BASE_TIME + DAY, consecutiveParks: 1 });
    }
    expect(getEngramCoordinatorSettings(db)).toMatchObject({ cooldownUntil: null, probationAfterAt: null });
    expect(() => enqueue(db, "b")).not.toThrow();
    expect(() => enqueue(db, "a")).toThrow("engram_memory_space_cooldown");
    // Lifted, b no longer counts: d makes three, not four.
    const fourth = park(db, "d", "d-run");
    expect(fourth.parked.sameFailureSlugs).toEqual(["a", "c", "d"]);
    expect(fourth.parked.systemic).toBeNull();
    expect(() => clearEngramMemorySpaceCooldown("missing", BASE_TIME, db)).toThrow("engram_memory_space_not_found");
  });

  it("does not count the same Space twice when it fails again the same way", () => {
    const db = createDb();
    seedSpaces(db, ["a", "b", "c"]);
    park(db, "a", "a-run-1");
    vi.setSystemTime(BASE_TIME + DAY + 1);
    const again = park(db, "a", "a-run-2");
    expect(again.parked.sameFailureSlugs).toEqual(["a"]);
    // Its entry moves to the latest park rather than adding a second one.
    expect(getEngramMemorySettings("a", db)).toMatchObject({ parkedAt: BASE_TIME + DAY + 1, consecutiveParks: 2 });

    park(db, "b", "b-run");
    const third = park(db, "c", "c-run");
    // a, b and c: three Spaces, four parks, no pause.
    expect(third.parked.sameFailureSlugs).toEqual(["a", "b", "c"]);
    expect(third.parked.systemic).toBeNull();
    expect(getEngramCoordinatorSettings(db)).toMatchObject({ consecutiveFailures: 0, cooldownUntil: null });
  });

  it("never adds different signatures together, but reads a hyphenated code as the same one", () => {
    const db = createDb();
    seedSpaces(db, ["a", "b", "c", "d", "e"]);
    park(db, "a", "a-run", DEPOSIT_REJECTED);
    park(db, "b", "b-run", CONTRACT_UNREADABLE);
    park(db, "c", "c-run", DEPOSIT_REJECTED);
    const fourth = park(db, "d", "d-run", CONTRACT_UNREADABLE);
    expect(fourth.parked.sameFailureSlugs).toEqual(["b", "d"]);
    expect(fourth.parked.systemic).toBeNull();
    expect(getEngramCoordinatorSettings(db).cooldownUntil).toBeNull();

    const hyphenated = { ...DEPOSIT_REJECTED, code: "library-deposit-route-rejected" };
    const trigger = startRun(db, "e", "e-run");
    const parked = recordEngramMemorySpaceCooldown(
      { triggerQueueId: trigger.queueId, reason: hyphenated.reason, failure: hyphenated, now: Date.now() },
      db,
    );
    expect(parked.signature).toBe("target_access/library_deposit_route_rejected");
    expect(parked.sameFailureSlugs).toEqual(["a", "c", "e"]);
  });

  it("takes a Space out of the count when it next runs usefully, and a success elsewhere clears nothing", () => {
    const db = createDb();
    seedSpaces(db, ["a", "b", "c", "d", "unrelated"]);
    park(db, "a", "a-run");
    park(db, "b", "b-run");
    park(db, "c", "c-run");

    // A Space that never failed this way succeeds: it proves nothing about
    // the signature, so the three entries stand.
    const unrelated = startRun(db, "unrelated", "unrelated-run");
    finishEngramRun({ runId: unrelated.run.id, status: "completed", pendingAfter: 0, now: Date.now() }, db);
    expect(getEngramMemorySettings("a", db)?.parkSignature).toBe("target_access/library_deposit_route_rejected");

    // b's own next pass, after its cooldown, succeeds: b leaves the count and
    // its backoff restarts.
    vi.setSystemTime(BASE_TIME + DAY + 1);
    const retry = startRun(db, "b", "b-retry");
    finishEngramRun({ runId: retry.run.id, status: "completed", pendingAfter: 0, now: Date.now() }, db);
    expect(getEngramMemorySettings("b", db)).toMatchObject({
      parkSignature: null,
      parkedAt: null,
      consecutiveParks: 0,
      faultAt: null,
    });

    const fourth = park(db, "d", "d-run");
    expect(fourth.parked.sameFailureSlugs).toEqual(["a", "c", "d"]);
    expect(fourth.parked.systemic).toBeNull();
    expect(getEngramCoordinatorSettings(db).cooldownUntil).toBeNull();
  });

  it.each([
    { name: "a park just inside the window still counts", at: ENGRAM_SYSTEMIC_FAILURE_WINDOW_MS - 1, count: 4 },
    { name: "a park the window has passed no longer counts", at: ENGRAM_SYSTEMIC_FAILURE_WINDOW_MS, count: 1 },
  ])("$name", ({ at, count }) => {
    const db = createDb();
    seedSpaces(db, ["a", "b", "c", "d"]);
    park(db, "a", "a-run");
    park(db, "b", "b-run");
    park(db, "c", "c-run");
    vi.setSystemTime(BASE_TIME + at);
    const fourth = park(db, "d", "d-run");
    expect(fourth.parked.sameFailureSlugs).toHaveLength(count);
    expect(fourth.parked.systemic === null).toBe(count < 4);
  });

  it("keeps the count across a gateway restart", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "engram-775-"));
    const file = path.join(dir, "1p.db");
    try {
      const before = new (requireNodeSqlite().DatabaseSync)(file);
      migratePlayerOneDb(before);
      seedSpaces(before, ["a", "b", "c", "d"]);
      park(before, "a", "a-run");
      park(before, "b", "b-run");
      park(before, "c", "c-run");
      before.close();

      // A restart is a fresh connection and the boot migration running again.
      const after = new (requireNodeSqlite().DatabaseSync)(file);
      openDatabases.push(after);
      migratePlayerOneDb(after);
      const fourth = park(after, "d", "d-run");
      expect(fourth.parked.sameFailureSlugs).toEqual(["a", "b", "c", "d"]);
      expect(fourth.parked.systemic).not.toBeNull();
      expect(getEngramCoordinatorSettings(after).cooldownUntil).toBe(BASE_TIME + DAY);
    } finally {
      for (const db of openDatabases.splice(0)) {
        db.close();
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("backs off each park in a row, capped at a week, and starts again after a useful run", () => {
    expect([1, 2, 3, 4, 5, 9].map(engramMemoryParkCooldownMs)).toEqual([
      DAY,
      2 * DAY,
      4 * DAY,
      ENGRAM_MEMORY_PARK_MAX_COOLDOWN_MS,
      ENGRAM_MEMORY_PARK_MAX_COOLDOWN_MS,
      ENGRAM_MEMORY_PARK_MAX_COOLDOWN_MS,
    ]);
    const db = createDb();
    seedSpaces(db, ["a"]);
    const cooldowns: number[] = [];
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const { parked } = park(db, "a", `a-run-${attempt}`);
      expect(parked.consecutiveParks).toBe(attempt);
      cooldowns.push(parked.cooldownUntil! - Date.now());
      vi.setSystemTime(parked.cooldownUntil! + 1);
    }
    expect(cooldowns).toEqual([DAY, 2 * DAY, 4 * DAY, 7 * DAY]);

    const useful = startRun(db, "a", "a-useful");
    finishEngramRun({ runId: useful.run.id, status: "partial", pendingAfter: 1, now: Date.now() }, db);
    vi.setSystemTime(Date.now() + 60 * 60_000 + 1);
    const { parked } = park(db, "a", "a-run-after-success");
    expect(parked.consecutiveParks).toBe(1);
    expect(parked.cooldownUntil! - Date.now()).toBe(DAY);
  });

  it("is emptied by the operator's cooldown clear, which also restarts the backoff", () => {
    const db = createDb();
    seedSpaces(db, ["a", "b", "c", "d"]);
    park(db, "a", "a-run");
    park(db, "b", "b-run");
    park(db, "c", "c-run");

    clearEngramCircuitCooldown(BASE_TIME + 60_000, db);
    for (const slug of ["a", "b", "c"]) {
      expect(getEngramMemorySettings(slug, db)).toMatchObject({
        cooldownUntil: null,
        parkSignature: null,
        parkedAt: null,
        consecutiveParks: 0,
      });
    }
    const fourth = park(db, "d", "d-run");
    expect(fourth.parked.sameFailureSlugs).toEqual(["d"]);
    expect(fourth.parked.systemic).toBeNull();
  });

  it.each([
    { name: "a permanent fault", failure: { ...DEPOSIT_REJECTED, permanence: "permanent" } },
    { name: "a system fault", failure: { ...DEPOSIT_REJECTED, scope: "system" } },
  ] as const)("refuses to park $name", ({ failure }) => {
    const db = createDb();
    seedSpaces(db, ["a"]);
    const trigger = startRun(db, "a", "a-run");
    expect(() =>
      recordEngramMemorySpaceCooldown(
        { triggerQueueId: trigger.queueId, reason: failure.reason, failure, now: Date.now() },
        db,
      ),
    ).toThrow("engram_memory_park_requires_local_non_permanent_fault");
    expect(getEngramRun(trigger.run.id, db)?.status).toBe("running");
  });
});

describe("Engram coordinator store", () => {
  it("round-trips zone provenance and reads bindings written before it existed", () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory"]);
    const queued = enqueue(db, "legal-memory");
    const claimed = claimNextEngram(1, "owner:binding", 60_000, BASE_TIME, db);
    expect(claimed?.id).toBe(queued.id);
    const prepared = prepare(
      db,
      queued.id,
      "owner:binding",
      "agent:engram:sleep:legal-memory:binding",
      BASE_TIME + 60_000,
    );

    expect(prepared.targetBinding?.excludedRoots).toEqual(["memory/nested"]);
    expect(prepared.targetBinding?.zoneRootsExplicit).toBe(false);
    const persisted = db.prepare("SELECT target_binding_json FROM engram_queue WHERE id = ?").get(queued.id) as {
      target_binding_json: string;
    };
    expect(JSON.parse(persisted.target_binding_json)).toMatchObject({
      excludedRoots: ["memory/nested"],
      zoneRootsExplicit: false,
    });

    const legacyBinding = JSON.parse(persisted.target_binding_json) as Record<string, unknown>;
    delete legacyBinding.zoneRootsExplicit;
    db.prepare("UPDATE engram_queue SET target_binding_json = ? WHERE id = ?").run(
      JSON.stringify(legacyBinding),
      queued.id,
    );
    expect(listEngramQueue({}, db).items[0]?.targetBinding).not.toHaveProperty("zoneRootsExplicit");
  });

  it("imports legacy state once, keeping each space's own schedule and fault fields", () => {
    const db = createDb();
    const legacy = {
      slug: "travel-memory",
      title: "Travel",
      sleepEnabled: false,
      thresholdFiles: 7,
      thresholdMinutes: 90,
      createdAt: "2026-07-01T00:00:00.000Z",
      lastSleepAt: "2026-07-20T01:00:00.000Z",
      lastStartedAt: "2026-07-20T00:55:00.000Z",
      faultAt: "2026-07-20T01:05:00.000Z",
      faultReason: "Inbox could not be moved",
    };
    const expected = {
      slug: legacy.slug,
      title: legacy.title,
      sleepEnabled: legacy.sleepEnabled,
      thresholdFiles: legacy.thresholdFiles,
      thresholdMinutes: legacy.thresholdMinutes,
      discoveredAt: legacy.createdAt,
      lastSleepAt: legacy.lastSleepAt,
      lastStartedAt: legacy.lastStartedAt,
      faultAt: legacy.faultAt,
      faultReason: legacy.faultReason,
      initialCleanupPending: true,
    };

    expect(importLegacyEngramSettings([legacy], db)).toEqual({ imported: 1, discovered: 1 });
    expect(getEngramMemorySettings(legacy.slug, db)).toMatchObject(expected);

    expect(
      importLegacyEngramSettings(
        [{ ...legacy, title: "Changed", lastSleepAt: null, faultAt: null, faultReason: null }],
        db,
      ),
    ).toEqual({ imported: 0, discovered: 1 });
    expect(getEngramMemorySettings(legacy.slug, db)).toMatchObject(expected);
    // An operator-owned schedule is never overwritten by a later import.
    updateEngramMemorySettings(legacy.slug, { thresholdFiles: 21, thresholdMinutes: 1_440 }, db);
    expect(importLegacyEngramSettings([legacy], db)).toEqual({ imported: 0, discovered: 1 });
    expect(getEngramMemorySettings(legacy.slug, db)).toMatchObject({
      thresholdFiles: 21,
      thresholdMinutes: 1_440,
    });
    expect(() => {
      db.exec("BEGIN IMMEDIATE");
      db.exec("ROLLBACK");
    }).not.toThrow();
  });

  it("keeps first cleanup pending until a first-cleanup run attests success", () => {
    const db = createDb();
    seedSpaces(db, ["initial-memory"], true);

    const first = startRun(db, "initial-memory", "initial-incomplete", undefined, 60_000, ["inbox:first.md"]);
    expect(getActiveEngramBySession(first.run.sessionKey, db)?.pendingSnapshot).toEqual([
      "inbox:first.md",
      MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY,
    ]);
    finishEngramRun(
      {
        runId: first.run.id,
        status: "partial",
        pendingAfter: 1,
        pendingSnapshotAfter: [MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY],
        cleanupCompleted: false,
      },
      db,
    );
    expect(getEngramMemorySettings("initial-memory", db)).toMatchObject({
      initialCleanupPending: true,
      lastSleepAt: null,
      successfulRunsSinceCleanup: 0,
      lastCleanupCompletedAt: null,
    });

    vi.setSystemTime(BASE_TIME + 60 * 60_000);
    const retry = startRun(db, "initial-memory", "initial-success", undefined, 60_000, []);
    expect(getActiveEngramBySession(retry.run.sessionKey, db)?.pendingSnapshot).toEqual([
      MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY,
    ]);
    finishEngramRun(
      {
        runId: retry.run.id,
        status: "completed",
        pendingAfter: 0,
        pendingSnapshotAfter: [],
        cleanupCompleted: true,
      },
      db,
    );
    expect(getEngramMemorySettings("initial-memory", db)).toMatchObject({
      initialCleanupPending: false,
      lastSleepAt: new Date(BASE_TIME + 60 * 60_000).toISOString(),
      successfulRunsSinceCleanup: 0,
      lastCleanupCompletedAt: new Date(BASE_TIME + 60 * 60_000).toISOString(),
    });

    vi.setSystemTime(BASE_TIME + 2 * 60 * 60_000);
    const ordinary = startRun(db, "initial-memory", "post-initial", undefined, 60_000, ["inbox:ordinary.md"]);
    expect(getActiveEngramBySession(ordinary.run.sessionKey, db)?.pendingSnapshot).toEqual(["inbox:ordinary.md"]);
    expect(ordinary.run.cleanupPendingBefore).toBe(false);
  });

  it("gates versioned baseline maintenance by identity and a daily recheck", () => {
    const db = createDb();
    seedSpaces(db, ["baseline-memory"]);
    const identity = {
      memoryId: "memory-id",
      bindingVersion: 3,
    };
    let memory = getEngramMemorySettings("baseline-memory", db)!;

    expect(
      isEngramBaselineMaintenanceDue({
        memory,
        space: identity,
        desiredVersion: MEMORY_SPACE_BASELINE_VERSION,
        now: BASE_TIME,
      }),
    ).toBe(true);

    memory = recordEngramBaselineMaintenance(
      {
        slug: memory.slug,
        checkedVersion: MEMORY_SPACE_BASELINE_VERSION,
        status: "repaired",
        identity: {
          id: identity.memoryId,
          bindingVersion: identity.bindingVersion,
          rootFingerprint: "root-fingerprint",
        },
        now: BASE_TIME,
      },
      db,
    );
    expect(memory).toMatchObject({
      baselineMaintenanceVersion: MEMORY_SPACE_BASELINE_VERSION,
      baselineCheckedVersion: MEMORY_SPACE_BASELINE_VERSION,
      baselineMemoryId: identity.memoryId,
      baselineBindingVersion: identity.bindingVersion,
      baselineRootFingerprint: "root-fingerprint",
      baselineStatus: "repaired",
      baselineCode: null,
      baselineReason: null,
    });
    expect(
      isEngramBaselineMaintenanceDue({
        memory,
        space: identity,
        desiredVersion: MEMORY_SPACE_BASELINE_VERSION,
        now: BASE_TIME + 60_000,
      }),
    ).toBe(false);
    expect(
      isEngramBaselineMaintenanceDue({
        memory,
        space: { ...identity, bindingVersion: 4 },
        desiredVersion: MEMORY_SPACE_BASELINE_VERSION,
        now: BASE_TIME + 60_000,
      }),
    ).toBe(true);
    expect(
      isEngramBaselineMaintenanceDue({
        memory,
        space: identity,
        desiredVersion: MEMORY_SPACE_BASELINE_VERSION,
        now: BASE_TIME + 24 * 60 * 60_000,
      }),
    ).toBe(true);
  });

  it("records deferred baseline checks without advancing the applied version", () => {
    const db = createDb();
    seedSpaces(db, ["deferred-baseline"]);
    const deferred = recordEngramBaselineMaintenance(
      {
        slug: "deferred-baseline",
        checkedVersion: MEMORY_SPACE_BASELINE_VERSION,
        status: "deferred",
        identity: { id: "memory-id", bindingVersion: 1, rootFingerprint: "root" },
        code: "memory_layout_ambiguous",
        reason: "More than one inbox layout is present.",
        now: BASE_TIME,
      },
      db,
    );

    expect(deferred).toMatchObject({
      baselineMaintenanceVersion: 0,
      baselineCheckedVersion: MEMORY_SPACE_BASELINE_VERSION,
      baselineStatus: "deferred",
      baselineCode: "memory_layout_ambiguous",
      baselineReason: "More than one inbox layout is present.",
    });
    updateEngramMemorySettings("deferred-baseline", { sleepEnabled: false }, db);
    const reenabled = updateEngramMemorySettings("deferred-baseline", { sleepEnabled: true }, db);
    expect(reenabled.baselineNextCheckAt).toBeNull();
  });

  it("retains a Memory Space fault until a verified run clears it", () => {
    const db = createDb();
    importLegacyEngramSettings(
      [
        {
          slug: "faulted",
          sleepEnabled: true,
          thresholdFiles: 10,
          thresholdMinutes: 60,
          faultAt: "2026-07-20T01:00:00.000Z",
          faultReason: "Move failed",
        },
      ],
      db,
    );

    expect(updateEngramMemorySettings("faulted", { thresholdFiles: 20 }, db)).toMatchObject({
      sleepEnabled: true,
      faultAt: "2026-07-20T01:00:00.000Z",
      faultReason: "Move failed",
    });
    expect(updateEngramMemorySettings("faulted", { sleepEnabled: false }, db)).toMatchObject({
      sleepEnabled: false,
      faultReason: "Move failed",
    });
    expect(updateEngramMemorySettings("faulted", { sleepEnabled: true }, db)).toMatchObject({
      sleepEnabled: true,
      faultAt: "2026-07-20T01:00:00.000Z",
      faultReason: "Move failed",
    });
  });

  it("re-times queued work when the operator changes the start interval", () => {
    const db = createDb();
    importLegacyEngramSettings(
      [
        {
          slug: "paced",
          sleepEnabled: true,
          thresholdFiles: 1,
          thresholdMinutes: 60,
          lastStartedAt: "2026-07-21T11:30:00.000Z",
        },
      ],
      db,
    );
    const queued = enqueueEngram(
      {
        slug: "paced",
        triggerKind: "automatic",
        reason: "files",
        priority: 1,
        notBeforeAt: Date.parse("2026-07-21T12:30:00.000Z"),
      },
      db,
    );

    updateEngramCoordinatorSettings({ minStartIntervalMinutes: 120 }, db);
    expect(listEngramQueue({}, db).items[0]).toMatchObject({
      id: queued.id,
      notBeforeAt: Date.parse("2026-07-21T13:30:00.000Z"),
    });
    expect(claimNextEngram(1, "coordinator-a", 1_000, Date.parse("2026-07-21T13:00:00.000Z"), db)).toBeNull();

    updateEngramCoordinatorSettings({ minStartIntervalMinutes: 60 }, db);
    expect(listEngramQueue({}, db).items[0]?.notBeforeAt).toBe(Date.parse("2026-07-21T12:30:00.000Z"));
  });

  it("reapplies the current concurrency cap inside the durable claim transaction", () => {
    const db = createDb();
    seedSpaces(db, ["first", "second"]);
    updateEngramCoordinatorSettings({ maxConcurrent: 1 }, db);
    enqueue(db, "first", 2);
    enqueue(db, "second", 1);

    expect(claimNextEngram(8, "coordinator-a", 60_000, BASE_TIME, db)?.slug).toBe("first");
    expect(claimNextEngram(8, "coordinator-b", 60_000, BASE_TIME, db)).toBeNull();
  });

  it("reapplies the current one-hour start floor inside the durable claim transaction", () => {
    const db = createDb();
    importLegacyEngramSettings(
      [
        {
          slug: "paced",
          sleepEnabled: true,
          thresholdFiles: 1,
          thresholdMinutes: 60,
          lastStartedAt: new Date(BASE_TIME - 30 * 60_000).toISOString(),
        },
        {
          slug: "ready",
          sleepEnabled: true,
          thresholdFiles: 1,
          thresholdMinutes: 60,
        },
      ],
      db,
    );
    enqueueEngram(
      {
        slug: "paced",
        triggerKind: "automatic",
        reason: "files",
        priority: 100,
        notBeforeAt: BASE_TIME,
      },
      db,
    );
    enqueueEngram(
      {
        slug: "ready",
        triggerKind: "automatic",
        reason: "files",
        priority: 1,
        notBeforeAt: BASE_TIME,
      },
      db,
    );

    expect(claimNextEngram(2, "coordinator-a", 60_000, BASE_TIME, db)?.slug).toBe("ready");
    expect(claimNextEngram(2, "coordinator-b", 60_000, BASE_TIME + 30 * 60_000, db)?.slug).toBe("paced");
  });

  it("syncs newly discovered Memory Spaces without overwriting DB-owned settings", () => {
    const db = createDb();
    importLegacyEngramSettings(
      [
        {
          slug: "existing",
          title: "Old title",
          sleepEnabled: false,
          thresholdFiles: 7,
          thresholdMinutes: 90,
          createdAt: "2026-06-01T00:00:00.000Z",
        },
      ],
      db,
    );

    const inventory = [
      {
        slug: "existing",
        title: "Current title",
        sleepEnabled: true,
        thresholdFiles: 100,
        thresholdMinutes: 120,
        createdAt: "2026-07-01T00:00:00.000Z",
      },
      {
        slug: "new-space",
        title: "New space",
        sleepEnabled: true,
        thresholdFiles: 12,
        thresholdMinutes: 75,
        createdAt: "2026-07-20T00:00:00.000Z",
      },
      {
        slug: "undated",
        title: "Undated",
        sleepEnabled: true,
        thresholdFiles: 5,
        thresholdMinutes: 60,
      },
    ];

    expect(syncEngramMemoryInventory(inventory, db)).toEqual({
      inserted: 2,
      updated: 1,
      discovered: 3,
    });
    expect(getEngramMemorySettings("existing", db)).toMatchObject({
      title: "Current title",
      sleepEnabled: false,
      thresholdFiles: 7,
      thresholdMinutes: 90,
      discoveredAt: "2026-06-01T00:00:00.000Z",
    });
    expect(getEngramMemorySettings("new-space", db)).toMatchObject({
      title: "New space",
      sleepEnabled: true,
      thresholdFiles: 12,
      thresholdMinutes: 75,
      discoveredAt: "2026-07-20T00:00:00.000Z",
    });
    expect(getEngramMemorySettings("undated", db)?.discoveredAt).toBeNull();
    expect(syncEngramMemoryInventory(inventory, db)).toEqual({
      inserted: 0,
      updated: 0,
      discovered: 3,
    });
  });

  it("tombstones missing inventory rows so re-registration preserves safety history", () => {
    const db = createDb();
    seedSpaces(db, ["old-space"]);
    const { queueId } = startRun(db, "old-space", "old-run");
    cancelActiveEngram(queueId, "test history", db);

    syncEngramMemoryInventory(
      [
        {
          slug: "renamed-space",
          title: "Renamed",
          sleepEnabled: true,
          thresholdFiles: 4,
          thresholdMinutes: 30,
        },
      ],
      db,
    );

    expect(getEngramMemorySettings("old-space", db)).not.toBeNull();
    expect(getEngramMemorySettings("renamed-space", db)?.title).toBe("Renamed");
    expect(getEngramRun("old-run", db)?.status).toBe("cancelled");

    const queued = enqueue(db, "renamed-space");
    syncEngramMemoryInventory([], db);
    expect(getEngramMemorySettings("renamed-space", db)).not.toBeNull();
    expect(listEngramQueue({}, db).items.some((item) => item.id === queued.id)).toBe(false);

    syncEngramMemoryInventory(
      [
        {
          slug: "old-space",
          title: "Registered again",
          sleepEnabled: false,
          thresholdFiles: 8,
          thresholdMinutes: 90,
        },
      ],
      db,
    );
    expect(getEngramMemorySettings("old-space", db)).toMatchObject({
      title: "Registered again",
      sleepEnabled: true,
      thresholdFiles: 10,
      thresholdMinutes: 60,
      lastStartedAt: new Date(BASE_TIME).toISOString(),
    });
    expect(getEngramRun("old-run", db)?.status).toBe("cancelled");
  });

  it("will not enqueue or claim work for a disabled Memory Space", () => {
    const db = createDb();
    seedSpaces(db, ["disabled-space"]);
    const queued = enqueue(db, "disabled-space");
    updateEngramMemorySettings("disabled-space", { sleepEnabled: false }, db);

    expect(claimNextEngram(1, "coordinator-a", 1_000, BASE_TIME, db)).toBeNull();
    expect(listEngramQueue({}, db).items).toContainEqual(expect.objectContaining({ id: queued.id, status: "queued" }));
    expect(() => enqueue(db, "disabled-space")).toThrow("engram_memory_space_sleep_disabled");
  });

  it("claims, prepares and starts a run under one live lease owner", () => {
    const db = createDb();
    seedSpaces(db, ["one"]);
    enqueue(db, "one");
    const claimed = claimNextEngram(1, "coordinator-a", 1_000, BASE_TIME, db);

    expect(claimed).toMatchObject({
      status: "launching",
      attempts: 1,
      leaseOwner: "coordinator-a",
      leaseExpiresAt: BASE_TIME + 1_000,
      updatedAt: BASE_TIME,
    });
    expect(() =>
      prepare(db, claimed!.id, "coordinator-b", "agent:engram:sleep:one:session", BASE_TIME + 2_000),
    ).toThrow("engram_queue_claim_lost");

    const prepared = prepare(db, claimed!.id, "coordinator-a", "agent:engram:sleep:one:session", BASE_TIME + 2_000);
    expect(prepared).toMatchObject({
      sessionKey: "agent:engram:sleep:one:session",
      startedAt: BASE_TIME,
      pendingSnapshot: ["inbox/one.md", "inbox/two.md"],
      leaseExpiresAt: BASE_TIME + 2_000,
    });
    expect(getEngramMemorySettings("one", db)?.lastStartedAt).toBe(new Date(BASE_TIME).toISOString());
    expect(getActiveEngramBySession(prepared.sessionKey!, db)?.status).toBe("launching");

    expect(() =>
      markEngramRunning(
        {
          queueId: claimed!.id,
          runId: "run-one",
          agentRunId: "agent-run-one",
          leaseOwner: "coordinator-b",
        },
        db,
      ),
    ).toThrow("engram_queue_claim_lost");
    expect(getEngramRun("run-one", db)).toBeNull();

    expect(
      markEngramRunning(
        {
          queueId: claimed!.id,
          runId: "run-one",
          agentRunId: "agent-run-one",
          leaseOwner: "coordinator-a",
        },
        db,
      ),
    ).toMatchObject({
      id: "run-one",
      queueId: claimed!.id,
      status: "running",
      pendingBefore: 2,
      sessionKey: prepared.sessionKey,
    });
    expect(listEngramQueue({}, db).items[0]).toMatchObject({
      status: "running",
      agentRunId: "agent-run-one",
      lastCheckpointAt: BASE_TIME,
      nextHealthCheckAt: BASE_TIME + 10 * 60_000,
      healthCheckDeadline: null,
      // The reply deadline plus its grace. Setting the lease to the deadline
      // exactly let the expired-lease sweep win every tie and report a missed
      // reply in its own generic words (old tracker #627).
      leaseExpiresAt: BASE_TIME + 15 * 60_000 + 30_000,
    });
  });

  it("keeps the health watchdog fixed at ten minutes plus a five-minute reply window", () => {
    const db = createDb();
    seedSpaces(db, ["health-settings"]);
    const { queueId } = startRun(db, "health-settings", "health-settings-run", "owner");
    expect(listEngramQueue({}, db).items[0]).toMatchObject({
      nextHealthCheckAt: BASE_TIME + 10 * 60_000,
      leaseExpiresAt: BASE_TIME + 15 * 60_000 + 30_000,
    });

    expect(() => updateEngramCoordinatorSettings({ healthCheckIntervalMinutes: 11 }, db)).toThrow(
      "engram_health_check_interval_fixed",
    );
    expect(() => updateEngramCoordinatorSettings({ healthReplyMinutes: 6 }, db)).toThrow(
      "engram_health_reply_window_fixed",
    );

    vi.setSystemTime(BASE_TIME + 10 * 60_000);
    markEngramHealthCheckSent({ queueId, leaseOwner: "owner" }, db);
    expect(listEngramQueue({}, db).items[0]).toMatchObject({
      nextHealthCheckAt: null,
      healthCheckDeadline: BASE_TIME + 15 * 60_000,
      leaseExpiresAt: BASE_TIME + 15 * 60_000 + 30_000,
    });
  });

  it("opens the global cooldown atomically and trips the circuit on the seventh failure", () => {
    const db = createDb();
    seedSpaces(db, ["manual"]);
    enqueueEngram({ slug: "manual", triggerKind: "manual", reason: "manual", priority: 100 }, db);

    const first = recordEngramSuspiciousFailure({ reason: "First failure", now: BASE_TIME }, db);
    expect(first).toMatchObject({
      circuitTripped: false,
      settings: {
        enabled: true,
        consecutiveFailures: 1,
        cooldownUntil: BASE_TIME + 24 * 60 * 60_000,
        probationAfterAt: BASE_TIME + 24 * 60 * 60_000,
        lastFailureReason: "First failure",
      },
    });
    expect(claimNextEngram(2, "owner", 1_000, BASE_TIME + 1, db)).toBeNull();

    for (let failure = 2; failure <= 7; failure += 1) {
      const transition = recordEngramSuspiciousFailure({ reason: `Failure ${failure}`, now: BASE_TIME + failure }, db);
      expect(transition.circuitTripped).toBe(failure === 7);
    }
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      enabled: false,
      consecutiveFailures: 7,
      lastFailureReason: "Failure 7",
      circuitDisabledAt: BASE_TIME + 7,
      circuitDisabledReason: "Failure 7",
    });

    // A safety-locked circuit keeps its streak through a cooldown clear, so the
    // lock can only be escaped through the explicit re-enable below.
    expect(clearEngramCircuitCooldown(BASE_TIME + 10, db)).toMatchObject({
      enabled: false,
      consecutiveFailures: 7,
      cooldownUntil: null,
      probationAfterAt: BASE_TIME + 10,
    });
    expect(() => updateEngramCoordinatorSettings({ enabled: true }, db)).toThrow("engram_circuit_reenable_required");
    expect(reenableEngramCircuit(BASE_TIME + 11, db)).toMatchObject({
      enabled: true,
      consecutiveFailures: 0,
      cooldownUntil: null,
      circuitDisabledAt: null,
      circuitDisabledReason: null,
      probationAfterAt: BASE_TIME + 11,
      lastFailureReason: "Failure 7",
    });
    expect(recordEngramProbationarySuccess({ runStartedAt: BASE_TIME + 12, now: BASE_TIME + 13 }, db)).toMatchObject({
      accepted: true,
      settings: { consecutiveFailures: 0, probationAfterAt: null },
    });
    expect(() => updateEngramCoordinatorSettings({ minStartIntervalMinutes: 59 }, db)).toThrow(
      "min_start_interval_minutes_out_of_range",
    );
    expect(() => updateEngramCoordinatorSettings({ healthCheckIntervalMinutes: 9 }, db)).toThrow(
      "engram_health_check_interval_fixed",
    );
    expect(() => updateEngramCoordinatorSettings({ healthReplyMinutes: 4 }, db)).toThrow(
      "engram_health_reply_window_fixed",
    );
  });

  it("accepts only a run started after the latest cooldown or operator clear as probation", () => {
    const db = createDb();
    recordEngramSuspiciousFailure({ reason: "Suspicious", now: BASE_TIME, cooldownMs: 1_000 }, db);

    expect(recordEngramProbationarySuccess({ runStartedAt: BASE_TIME - 1, now: BASE_TIME + 1_000 }, db)).toMatchObject({
      accepted: false,
      settings: { consecutiveFailures: 1 },
    });
    // Below the circuit limit an operator clear also settles the streak: it is
    // the only control that can, and leaving it non-zero stranded a warning the
    // operator could not clear.
    expect(clearEngramCircuitCooldown(BASE_TIME + 1_100, db).consecutiveFailures).toBe(0);
    expect(
      recordEngramProbationarySuccess({ runStartedAt: BASE_TIME + 1_100, now: BASE_TIME + 1_200 }, db).accepted,
    ).toBe(false);
    expect(
      recordEngramProbationarySuccess({ runStartedAt: BASE_TIME + 1_101, now: BASE_TIME + 1_200 }, db),
    ).toMatchObject({ accepted: true, settings: { consecutiveFailures: 0 } });
  });

  it("settles runs atomically and advances last sleep only after useful completion", () => {
    const db = createDb();
    importLegacyEngramSettings(
      [
        {
          slug: "work",
          sleepEnabled: true,
          thresholdFiles: 10,
          thresholdMinutes: 60,
          lastSleepAt: "2026-07-19T00:00:00.000Z",
        },
      ],
      db,
    );
    markInitialCleanupComplete(db, ["work"]);
    startRun(db, "work", "failed-run");

    expect(
      finishEngramRun({ runId: "failed-run", status: "failed", pendingAfter: null, error: "Provider failed" }, db),
    ).toMatchObject({ status: "failed" });
    expect(getEngramMemorySettings("work", db)).toMatchObject({
      sleepEnabled: true,
      lastSleepAt: "2026-07-19T00:00:00.000Z",
      faultReason: "Provider failed",
    });

    vi.setSystemTime(BASE_TIME + 60 * 60_000);
    startRun(db, "work", "partial-run");
    expect(
      finishEngramRun({ runId: "partial-run", status: "partial", pendingAfter: 1, summary: { moved: 2 } }, db),
    ).toMatchObject({ status: "partial", pendingAfter: 1, summary: { moved: 2 } });
    expect(getEngramMemorySettings("work", db)?.lastSleepAt).toBe(new Date(BASE_TIME + 60 * 60_000).toISOString());
    expect(getEngramMemorySettings("work", db)).toMatchObject({
      sleepEnabled: true,
      faultAt: null,
      faultReason: null,
    });
    expect(listEngramQueue({}, db)).toMatchObject({ items: [], total: 0, hasMore: false });
    expect(listEngramRuns({ limit: 1 }, db)).toMatchObject({
      total: 2,
      hasMore: true,
      limit: 1,
      offset: 0,
      daily: [],
    });
  });

  it("attaches periodic cleanup to the fifteenth useful run and resets cadence on success", () => {
    const db = createDb();
    seedSpaces(db, ["cadence-memory"]);
    db.prepare(
      `UPDATE engram_memory_settings
          SET successful_runs_since_cleanup = 14,
              last_cleanup_attempt_at = ?
        WHERE slug = 'cadence-memory'`,
    ).run(new Date(BASE_TIME - ENGRAM_PERIODIC_CLEANUP_MIN_INTERVAL_MS).toISOString());

    const { run } = startRun(db, "cadence-memory", "fifteenth-run", undefined, 60_000, ["inbox:fifteenth.md"]);

    expect(getActiveEngramBySession(run.sessionKey, db)?.pendingSnapshot).toEqual([
      "inbox:fifteenth.md",
      ENGRAM_PERIODIC_CLEANUP_PENDING_KEY,
    ]);
    expect(getEngramMemorySettings("cadence-memory", db)).toMatchObject({
      successfulRunsSinceCleanup: 14,
      lastCleanupAttemptAt: new Date(BASE_TIME).toISOString(),
      lastCleanupCompletedAt: ESTABLISHED_CLEANUP_TIME,
    });

    const finished = finishEngramRun(
      {
        runId: run.id,
        status: "completed",
        pendingAfter: 0,
        pendingSnapshotAfter: [],
        cleanupCompleted: true,
      },
      db,
    );

    expect(finished).toMatchObject({
      cleanupPendingBefore: true,
      cleanupPendingAfter: false,
      cleanupCompleted: true,
    });
    expect(getEngramMemorySettings("cadence-memory", db)).toMatchObject({
      successfulRunsSinceCleanup: 0,
      lastCleanupAttemptAt: new Date(BASE_TIME).toISOString(),
      lastCleanupCompletedAt: new Date(BASE_TIME).toISOString(),
    });
  });

  it("keeps incomplete periodic cleanup due but does not retry it before fourteen days", () => {
    const db = createDb();
    seedSpaces(db, ["cadence-memory"]);
    db.prepare(
      `UPDATE engram_memory_settings
          SET successful_runs_since_cleanup = 14
        WHERE slug = 'cadence-memory'`,
    ).run();
    const first = startRun(db, "cadence-memory", "incomplete-cleanup", undefined, 60_000, [
      "inbox:cleared.md",
      "inbox:remaining.md",
    ]);

    const incomplete = finishEngramRun(
      {
        runId: first.run.id,
        status: "partial",
        pendingAfter: 2,
        pendingSnapshotAfter: ["inbox:remaining.md", ENGRAM_PERIODIC_CLEANUP_PENDING_KEY],
        cleanupCompleted: false,
      },
      db,
    );
    expect(incomplete).toMatchObject({
      cleanupPendingBefore: true,
      cleanupPendingAfter: true,
      cleanupCompleted: false,
    });
    expect(getEngramMemorySettings("cadence-memory", db)).toMatchObject({
      successfulRunsSinceCleanup: 15,
      lastCleanupAttemptAt: new Date(BASE_TIME).toISOString(),
      lastCleanupCompletedAt: ESTABLISHED_CLEANUP_TIME,
    });

    const earlyDb = createDb();
    seedSpaces(earlyDb, ["cadence-memory"]);
    earlyDb
      .prepare(
        `UPDATE engram_memory_settings
          SET successful_runs_since_cleanup = 15,
              last_cleanup_attempt_at = ?
        WHERE slug = 'cadence-memory'`,
      )
      .run(new Date(BASE_TIME).toISOString());
    vi.setSystemTime(BASE_TIME + ENGRAM_PERIODIC_CLEANUP_MIN_INTERVAL_MS - 1);
    const early = enqueue(earlyDb, "cadence-memory");
    const earlyClaim = claimNextEngram(1, "owner:early", 60_000, Date.now(), earlyDb)!;
    const earlyPrepared = prepare(
      earlyDb,
      earlyClaim.id,
      "owner:early",
      `agent:engram:sleep:cadence-memory:${early.id}`,
      Date.now() + 60_000,
      ["inbox:early.md"],
    );
    expect(earlyPrepared.pendingSnapshot).toEqual(["inbox:early.md"]);

    const retryDb = createDb();
    seedSpaces(retryDb, ["cadence-memory"]);
    retryDb
      .prepare(
        `UPDATE engram_memory_settings
          SET successful_runs_since_cleanup = 15,
              last_cleanup_attempt_at = ?
        WHERE slug = 'cadence-memory'`,
      )
      .run(new Date(BASE_TIME).toISOString());
    vi.setSystemTime(BASE_TIME + ENGRAM_PERIODIC_CLEANUP_MIN_INTERVAL_MS);
    const retry = startRun(retryDb, "cadence-memory", "cleanup-retry", undefined, 60_000, ["inbox:retry.md"]);
    expect(getActiveEngramBySession(retry.run.sessionKey, retryDb)?.pendingSnapshot).toEqual([
      "inbox:retry.md",
      ENGRAM_PERIODIC_CLEANUP_PENDING_KEY,
    ]);
  });

  it("rejects periodic cleanup without ordinary pending work", () => {
    const db = createDb();
    seedSpaces(db, ["cadence-memory"]);
    const queued = enqueue(db, "cadence-memory");
    const claimed = claimNextEngram(1, "owner:periodic-only", 60_000, BASE_TIME, db);
    expect(claimed?.id).toBe(queued.id);

    expect(() =>
      prepare(
        db,
        queued.id,
        "owner:periodic-only",
        "agent:engram:sleep:cadence-memory:periodic-only",
        BASE_TIME + 60_000,
        [ENGRAM_PERIODIC_CLEANUP_PENDING_KEY],
      ),
    ).toThrowError("engram_periodic_cleanup_requires_pending_work");
  });

  it("gives first-sleep cleanup precedence over periodic cadence", () => {
    const db = createDb();
    seedSpaces(db, ["new-memory"], true);
    db.prepare(
      `UPDATE engram_memory_settings
          SET successful_runs_since_cleanup = 14
        WHERE slug = 'new-memory'`,
    ).run();

    const { run } = startRun(db, "new-memory", "first-sleep", undefined, 60_000, [
      MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY,
      "inbox:first.md",
    ]);
    expect(getActiveEngramBySession(run.sessionKey, db)?.pendingSnapshot).toEqual([
      MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY,
      "inbox:first.md",
    ]);
    finishEngramRun(
      {
        runId: run.id,
        status: "completed",
        pendingAfter: 0,
        pendingSnapshotAfter: [],
        cleanupCompleted: true,
      },
      db,
    );
    expect(getEngramMemorySettings("new-memory", db)).toMatchObject({
      successfulRunsSinceCleanup: 0,
      lastCleanupCompletedAt: new Date(BASE_TIME).toISOString(),
      initialCleanupPending: false,
    });
  });

  it("records exact admitted and cleared work with daily duration and status totals", () => {
    const db = createDb();
    seedSpaces(db, ["history-space"], true);
    const first = startRun(db, "history-space", "first-history-run", undefined, 60_000, [
      "inbox:cleared.md",
      "inbox:remaining.md",
      "zone:drop:drop/admitted.txt",
      MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY,
    ]);

    expect(
      finishEngramRun(
        {
          runId: first.run.id,
          status: "partial",
          pendingAfter: 2,
          pendingSnapshotAfter: ["inbox:remaining.md", MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY],
          cleanupCompleted: false,
          now: BASE_TIME + 45_000,
        },
        db,
      ),
    ).toMatchObject({
      durationMs: 45_000,
      inboxItemsAdmitted: ["cleared.md", "remaining.md"],
      inboxItemsCleared: ["cleared.md"],
      inboxItemsRemaining: ["remaining.md"],
      organizeOnceItemsAdmitted: ["drop/admitted.txt"],
      organizeOnceItemsCleared: ["drop/admitted.txt"],
      cleanupPendingBefore: true,
      cleanupPendingAfter: true,
    });

    vi.setSystemTime(BASE_TIME + 60 * 60_000);
    const second = startRun(db, "history-space", "second-history-run", undefined, 60_000, [
      "inbox:second.md",
      ENGRAM_PERIODIC_CLEANUP_PENDING_KEY,
    ]);
    finishEngramRun(
      {
        runId: second.run.id,
        status: "completed",
        pendingAfter: 0,
        pendingSnapshotAfter: [],
        cleanupCompleted: true,
        now: BASE_TIME + 60 * 60_000 + 15_000,
      },
      db,
    );

    const history = listEngramRuns({ slug: "history-space" }, db);
    expect(history.items[0]).toMatchObject({
      id: "second-history-run",
      cleanupPendingBefore: true,
      cleanupPendingAfter: false,
      inboxItemsRemaining: [],
    });
    expect(history.daily).toEqual([
      {
        date: "2026-07-21",
        runs: 2,
        inboxItemsAdmitted: 3,
        inboxItemsCleared: 2,
        totalDurationMs: 60_000,
        averageDurationMs: 30_000,
        maxDurationMs: 45_000,
        terminalStatusCounts: {
          completed: 1,
          partial: 1,
          faulted: 0,
          failed: 0,
          timed_out: 0,
          cancelled: 0,
        },
        latestFinishedAt: BASE_TIME + 60 * 60_000 + 15_000,
      },
    ]);
    expect(listEngramRuns({}, db).daily).toEqual([]);
  });

  it("prunes the oldest detailed run and UTC day during terminal settlement", () => {
    const db = createDb();
    seedSpaces(db, ["bounded-history"]);
    const dayMs = 24 * 60 * 60 * 1000;
    const firstFinishedAt = BASE_TIME - 200 * dayMs;
    const insertRun = db.prepare(
      `INSERT INTO engram_runs
        (id, slug, trigger_kind, reason, status, queued_at, started_at, finished_at,
         session_key, history_aggregated)
       VALUES (?, 'bounded-history', 'automatic', 'files', 'completed', ?, ?, ?, ?, 1)`,
    );
    const insertDay = db.prepare(
      `INSERT INTO engram_run_history_daily
        (slug, day, run_count, total_duration_ms, max_duration_ms,
         completed_runs, latest_finished_at)
       VALUES ('bounded-history', ?, 1, 1000, 1000, 1, ?)`,
    );
    db.exec("BEGIN IMMEDIATE");
    for (let index = 0; index < 200; index += 1) {
      const finishedAt = firstFinishedAt + index * dayMs;
      insertRun.run(
        `retained-${index}`,
        finishedAt - 2_000,
        finishedAt - 1_000,
        finishedAt,
        `agent:engram:sleep:bounded-history:${index}`,
      );
      insertDay.run(new Date(finishedAt).toISOString().slice(0, 10), finishedAt);
    }
    db.exec("COMMIT");

    const current = startRun(db, "bounded-history", "newest-run");
    finishEngramRun(
      {
        runId: current.run.id,
        status: "completed",
        pendingAfter: 0,
        pendingSnapshotAfter: [],
        now: BASE_TIME + 1_000,
      },
      db,
    );

    expect(
      db
        .prepare("SELECT COUNT(*) AS count FROM engram_runs WHERE slug = 'bounded-history' AND status <> 'running'")
        .get(),
    ).toEqual({ count: 200 });
    expect(getEngramRun("retained-0", db)).toBeNull();
    expect(getEngramRun("newest-run", db)?.status).toBe("completed");
    expect(
      db.prepare("SELECT COUNT(*) AS count FROM engram_run_history_daily WHERE slug = 'bounded-history'").get(),
    ).toEqual({ count: 200 });
    expect(
      db
        .prepare("SELECT 1 FROM engram_run_history_daily WHERE slug = 'bounded-history' AND day = ?")
        .get(new Date(firstFinishedAt).toISOString().slice(0, 10)),
    ).toBeUndefined();
  });

  it("atomically faults only one permanently broken Memory Space", () => {
    const db = createDb();
    seedSpaces(db, ["broken-memory", "healthy-memory"]);
    const broken = startRun(db, "broken-memory", "broken-run");
    const healthy = startRun(db, "healthy-memory", "healthy-run");

    expect(
      finishEngramRun(
        {
          runId: broken.run.id,
          status: "faulted",
          pendingAfter: null,
          error: LOCAL_PERMANENT_FAILURE.reason,
          failure: LOCAL_PERMANENT_FAILURE,
          disableSpace: true,
          now: BASE_TIME,
        },
        db,
      ),
    ).toMatchObject({
      status: "faulted",
      failureScope: "memory_space",
      failurePermanence: "permanent",
      failureCategory: "contract",
      failureCode: "memory_contract_invalid",
    });
    expect(getEngramMemorySettings("broken-memory", db)).toMatchObject({
      sleepEnabled: false,
      faultScope: "memory_space",
      faultPermanence: "permanent",
      faultCategory: "contract",
      faultCode: "memory_contract_invalid",
    });
    expect(getEngramRun(healthy.run.id, db)?.status).toBe("running");
    expect(listActiveEngramQueueItems(db)).toEqual([
      expect.objectContaining({ id: healthy.queueId, slug: "healthy-memory" }),
    ]);
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 0,
      cooldownUntil: null,
    });
  });

  it("persists a classified global failure and clears stale classification after success", () => {
    const db = createDb();
    seedSpaces(db, ["work", "sibling"]);
    const work = startRun(db, "work", "transient-run");
    startRun(db, "sibling", "sibling-run");
    const transientFailure = {
      ...LOCAL_PERMANENT_FAILURE,
      permanence: "transient" as const,
      category: "target_access",
      code: "memory_target_temporarily_unavailable",
      reason: "The target could not be read during a transient storage interruption.",
      remediation: "Wait for storage recovery, then allow the coordinator to retry.",
    };

    recordEngramFailureEpisode(
      {
        triggerQueueId: work.queueId,
        reason: transientFailure.reason,
        status: "failed",
        failure: transientFailure,
        now: BASE_TIME,
      },
      db,
    );
    expect(getEngramRun(work.run.id, db)).toMatchObject({
      status: "failed",
      failureScope: "memory_space",
      failurePermanence: "transient",
      failureCategory: "target_access",
      failureCode: "memory_target_temporarily_unavailable",
    });
    expect(getEngramCoordinatorSettings(db).consecutiveFailures).toBe(1);

    const retryAt = BASE_TIME + 60 * 60_000;
    clearEngramCircuitCooldown(retryAt, db);
    vi.setSystemTime(retryAt);
    const retry = startRun(db, "work", "successful-retry");
    finishEngramRun({ runId: retry.run.id, status: "completed", pendingAfter: 0, now: retryAt }, db);
    expect(getEngramMemorySettings("work", db)).toMatchObject({
      faultAt: null,
      faultReason: null,
      faultScope: null,
      faultPermanence: null,
      faultCategory: null,
      faultCode: null,
    });
  });

  it("schedules periodic health checks and accepts only owner-held checkpoints", () => {
    const db = createDb();
    seedSpaces(db, ["health"]);
    const { queueId } = startRun(db, "health", "health-run", "health-owner");
    const firstCheckAt = BASE_TIME + 10 * 60_000;

    expect(() => recordEngramCheckpoint({ queueId, leaseOwner: "health-owner", now: BASE_TIME + 1 }, db)).toThrow(
      "engram_checkpoint_claim_lost",
    );
    expect(listEngramHealthChecksDue(firstCheckAt - 1, 10, db)).toEqual([]);
    expect(listEngramHealthChecksDue(firstCheckAt, 10, db).map((item) => item.id)).toEqual([queueId]);
    expect(() => markEngramHealthCheckSent({ queueId, leaseOwner: "wrong", now: firstCheckAt }, db)).toThrow(
      "engram_health_check_claim_lost",
    );

    const awaitingReply = markEngramHealthCheckSent({ queueId, leaseOwner: "health-owner", now: firstCheckAt }, db);
    const deadline = firstCheckAt + 5 * 60_000;
    expect(awaitingReply).toMatchObject({
      nextHealthCheckAt: null,
      healthCheckDeadline: deadline,
      // The lease outlives the deadline it protects, so the health supervisor
      // gets to speak before the lease sweep does.
      leaseExpiresAt: deadline + 30_000,
    });
    expect(listEngramMissedHealthChecks(deadline - 1, 10, db)).toEqual([]);
    expect(listEngramMissedHealthChecks(deadline, 10, db).map((item) => item.id)).toEqual([queueId]);
    expect(() => recordEngramCheckpoint({ queueId, leaseOwner: "health-owner", now: deadline }, db)).toThrow(
      "engram_checkpoint_claim_lost",
    );

    const checkpointAt = deadline - 1;
    const checkpointed = recordEngramCheckpoint({ queueId, leaseOwner: "health-owner", now: checkpointAt }, db);
    expect(checkpointed).toMatchObject({
      lastCheckpointAt: checkpointAt,
      nextHealthCheckAt: checkpointAt + 10 * 60_000,
      healthCheckDeadline: null,
      leaseExpiresAt: checkpointAt + 15 * 60_000 + 30_000,
    });
    expect(() => recordEngramCheckpoint({ queueId, leaseOwner: "wrong", now: checkpointAt }, db)).toThrow(
      "engram_checkpoint_claim_lost",
    );
  });

  it("lets the health supervisor see a missed reply before the lease sweep does", () => {
    // old tracker #627: the lease used to expire at the same instant as the
    // reply deadline, and `healthTick` runs the sweep first, so every missed
    // reply was reported in the sweep's generic words and the supervisor's
    // accurate branch was unreachable. The grace reverses that order.
    const db = createDb();
    seedSpaces(db, ["silent"]);
    const { queueId } = startRun(db, "silent", "silent-run", "health-owner");
    const firstCheckAt = BASE_TIME + 10 * 60_000;
    const deadline = firstCheckAt + 5 * 60_000;
    markEngramHealthCheckSent({ queueId, leaseOwner: "health-owner", now: firstCheckAt }, db);

    // At the deadline the supervisor owns it and the sweep takes nothing.
    expect(listEngramMissedHealthChecks(deadline, 10, db).map((item) => item.id)).toEqual([queueId]);
    expect(recoverExpiredEngramLeases(deadline, db, "health-owner")).toEqual({
      requeuedQueueIds: [],
      faultedRunIds: [],
      orphanedQueueIds: [],
      failureEvents: [],
    });
    expect(getEngramRun("silent-run", db)?.status).toBe("running");

    // Once the grace lapses the sweep still recovers it, and now says what
    // kind of failure it was instead of leaving the classification NULL.
    const failure = {
      scope: "system",
      permanence: "transient",
      category: "health_supervision",
      code: "run_lease_expired",
      reason: "Engram run missed its health-check deadline",
      remediation:
        'No Memory Space action is needed. The run for "silent" was stopped because its lease lapsed before it could be confirmed healthy.',
    };
    expect(recoverExpiredEngramLeases(deadline + 30_000, db, "health-owner")).toEqual({
      requeuedQueueIds: [],
      faultedRunIds: ["silent-run"],
      orphanedQueueIds: [],
      failureEvents: [
        {
          slug: "silent",
          reason: "Engram run missed its health-check deadline",
          runId: "silent-run",
          failure,
        },
      ],
    });
    expect(getEngramRun("silent-run", db)).toMatchObject({
      status: "timed_out",
      error: "Engram run missed its health-check deadline",
      failureScope: "system",
      failurePermanence: "transient",
      failureCode: "run_lease_expired",
    });
    expect(getEngramMemorySettings("silent", db)).toMatchObject({
      sleepEnabled: true,
      faultReason: "Engram run missed its health-check deadline",
    });
    expect(listActiveEngramQueueItems(db)).toEqual([]);
  });

  it("extends a lapsed reply deadline for a run the supervisor has judged alive", () => {
    // old tracker #627: the deadline has normally already passed when the
    // coordinator decides, from the session's own activity, to hold the window
    // open. A run whose check is not outstanding cannot be extended.
    const db = createDb();
    seedSpaces(db, ["alive"]);
    const { queueId } = startRun(db, "alive", "alive-run", "health-owner");
    expect(() => extendEngramHealthCheckDeadline({ queueId, leaseOwner: "health-owner", now: BASE_TIME }, db)).toThrow(
      "engram_health_check_claim_lost",
    );

    const firstCheckAt = BASE_TIME + 10 * 60_000;
    const deadline = firstCheckAt + 5 * 60_000;
    markEngramHealthCheckSent({ queueId, leaseOwner: "health-owner", now: firstCheckAt }, db);

    const lapsedBy = 7_000;
    const extended = extendEngramHealthCheckDeadline(
      { queueId, leaseOwner: "health-owner", now: deadline + lapsedBy },
      db,
    );
    expect(extended).toMatchObject({
      nextHealthCheckAt: null,
      healthCheckDeadline: deadline + lapsedBy + 5 * 60_000,
      leaseExpiresAt: deadline + lapsedBy + 5 * 60_000 + 30_000,
    });
    expect(listEngramMissedHealthChecks(deadline + lapsedBy, 10, db)).toEqual([]);
    expect(() => extendEngramHealthCheckDeadline({ queueId, leaseOwner: "wrong", now: deadline }, db)).toThrow(
      "engram_health_check_claim_lost",
    );
  });

  it("does not blame this coordinator for a run left behind by a previous one", () => {
    // Passing no owner made `foreignOwner` permanently false, so a restart
    // leftover was reported as this coordinator's own missed deadline.
    const db = createDb();
    seedSpaces(db, ["restarted"]);
    const { queueId } = startRun(db, "restarted", "restarted-run", "old-owner");
    const lease = (
      db.prepare("SELECT lease_expires_at AS at FROM engram_queue WHERE id = ?").get(queueId) as {
        at: number;
      }
    ).at;

    const recovered = recoverExpiredEngramLeases(lease + 1, db, "new-owner");
    expect(recovered.failureEvents).toEqual([
      {
        slug: "restarted",
        reason: "Engram run interrupted by gateway restart",
        runId: "restarted-run",
        failure: expect.objectContaining({
          scope: "system",
          permanence: "transient",
          code: "gateway_restart",
        }),
      },
    ]);
    expect(getEngramRun("restarted-run", db)?.status).toBe("failed");
  });

  it("rolls back terminal history when the corresponding active queue row is missing", () => {
    const db = createDb();
    seedSpaces(db, ["broken"]);
    const { queueId } = startRun(db, "broken", "broken-run");
    db.prepare("DELETE FROM engram_queue WHERE id = ?").run(queueId);

    expect(() => finishEngramRun({ runId: "broken-run", status: "completed", pendingAfter: 0 }, db)).toThrow(
      "engram_queue_settlement_lost",
    );
    expect(getEngramRun("broken-run", db)?.status).toBe("running");
    expect(getEngramMemorySettings("broken", db)?.lastSleepAt).toBeNull();
    expect(db.prepare("SELECT COUNT(*) AS count FROM engram_run_history_daily").get()).toEqual({
      count: 0,
    });
  });

  // old tracker #644. An accepted fault used to leave these columns NULL, so a
  // reader could not tell "the run cleared nothing" from "nobody wrote it
  // down" -- and the first reading of the customer's data took the NULLs at
  // face value. The run reported what was still pending; record it.
  it("records what was still pending when a run's own fault is settled", () => {
    const db = createDb();
    seedSpaces(db, ["probe"]);
    const work = startRun(db, "probe", "probe-run", "owner:probe", 60_000, ["inbox/a.md", "inbox/b.md"]);

    recordEngramFailureEpisode(
      {
        triggerQueueId: work.queueId,
        reason: "Engram reported completion without a verified reduction in pending work.",
        status: "failed",
        // What the run said was still pending: `a` cleared, `b` left, plus one
        // that arrived while it worked.
        pendingSnapshotAfter: ["inbox/b.md", "inbox/arrived.md"],
        now: BASE_TIME,
      },
      db,
    );

    const run = getEngramRun(work.run.id, db);
    expect(run).toMatchObject({ status: "failed", pendingBefore: 2, pendingAfter: 2 });
    expect(run?.inboxItemsCleared).toEqual(["a.md"]);
    expect(run?.inboxItemsRemaining).toEqual(["b.md"]);
  });

  it("still records nothing when the fault had no snapshot to offer", () => {
    const db = createDb();
    seedSpaces(db, ["swept"]);
    const work = startRun(db, "swept", "swept-run", "owner:swept", 60_000, ["inbox/a.md"]);

    recordEngramFailureEpisode(
      {
        triggerQueueId: work.queueId,
        reason: "Engram run missed its health-check deadline",
        status: "timed_out",
        now: BASE_TIME,
      },
      db,
    );

    // A lease sweep knows nothing about what the run had done. NULL here is
    // honest; it is only dishonest when the run DID report and we dropped it.
    const run = getEngramRun(work.run.id, db);
    expect(run).toMatchObject({ status: "timed_out", pendingAfter: null });
    expect(run?.inboxItemsCleared ?? null).toBeNull();
  });

  it("faults a running queue by updating its actual run record", () => {
    const db = createDb();
    seedSpaces(db, ["legal"]);
    const { queueId } = startRun(db, "legal", "actual-run");

    expect(faultEngramQueueItem(queueId, "Workspace move failed", "timed_out", db)).toMatchObject({
      id: "actual-run",
      queueId,
      status: "timed_out",
      error: "Workspace move failed",
    });
    expect(listEngramRuns({}, db).items.map((run) => run.id)).toEqual(["actual-run"]);
    expect(getEngramMemorySettings("legal", db)).toMatchObject({
      sleepEnabled: true,
      faultReason: "Workspace move failed",
      lastSleepAt: null,
    });
  });

  it("cancels running and launching siblings without faulting Memory Spaces", () => {
    const db = createDb();
    seedSpaces(db, ["running-sibling", "launching-sibling"]);
    const running = startRun(db, "running-sibling", "running-sibling-run", "owner");

    enqueue(db, "launching-sibling");
    const launching = claimNextEngram(2, "owner", 60_000, BASE_TIME, db)!;
    prepare(db, launching.id, "owner", "agent:engram:sleep:launching-sibling:run", BASE_TIME + 60_000);

    expect(listActiveEngramQueueItems(db).map((item) => item.id)).toEqual([running.queueId, launching.id]);
    expect(cancelActiveEngram(running.queueId, "Cancelled after sibling failure", db)).toMatchObject({
      id: "running-sibling-run",
      status: "cancelled",
      error: "Cancelled after sibling failure",
    });
    expect(cancelActiveEngram(launching.id, "Cancelled after sibling failure", db)).toMatchObject({
      id: `engram-cancel:${launching.id}`,
      status: "cancelled",
      sessionKey: "agent:engram:sleep:launching-sibling:run",
      error: "Cancelled after sibling failure",
    });
    expect(cancelActiveEngram(launching.id, "Already gone", db)).toBeNull();
    expect(listActiveEngramQueueItems(db)).toEqual([]);
    expect(getEngramMemorySettings("running-sibling", db)).toMatchObject({
      sleepEnabled: true,
      faultAt: null,
      faultReason: null,
    });
    expect(getEngramMemorySettings("launching-sibling", db)).toMatchObject({
      sleepEnabled: true,
      faultAt: null,
      faultReason: null,
    });
    expect(getEngramCoordinatorSettings(db).consecutiveFailures).toBe(0);
  });

  it("rolls back the whole failure episode if the circuit transition cannot persist", () => {
    const db = createDb();
    seedSpaces(db, ["trigger", "sibling"]);
    const trigger = startRun(db, "trigger", "trigger-run", "owner");
    const sibling = startRun(db, "sibling", "sibling-run", "owner");
    db.exec(`
      CREATE TRIGGER fail_engram_circuit_transition
      BEFORE UPDATE OF consecutive_failures ON engram_coordinator_settings
      WHEN NEW.consecutive_failures > OLD.consecutive_failures
      BEGIN
        SELECT RAISE(ABORT, 'simulated circuit persistence failure');
      END
    `);

    expect(() =>
      recordEngramFailureEpisode(
        {
          triggerQueueId: trigger.queueId,
          reason: "Completion made no verified progress",
          status: "failed",
          now: BASE_TIME,
        },
        db,
      ),
    ).toThrow(/simulated circuit persistence failure/);
    expect(getEngramRun("trigger-run", db)?.status).toBe("running");
    expect(getEngramRun("sibling-run", db)?.status).toBe("running");
    expect(listActiveEngramQueueItems(db).map((item) => item.id)).toEqual(
      expect.arrayContaining([trigger.queueId, sibling.queueId]),
    );
    expect(getEngramMemorySettings("trigger", db)?.faultReason).toBeNull();
    expect(getEngramCoordinatorSettings(db).consecutiveFailures).toBe(0);

    db.exec("DROP TRIGGER fail_engram_circuit_transition");
    expect(
      recordEngramFailureEpisode(
        {
          triggerQueueId: trigger.queueId,
          reason: "Completion made no verified progress",
          status: "failed",
          now: BASE_TIME,
        },
        db,
      ),
    ).toMatchObject({
      applied: true,
      faultedRunIds: ["trigger-run"],
      cancelledRunIds: ["sibling-run"],
      settings: { consecutiveFailures: 1 },
    });
    expect(getEngramRun("trigger-run", db)?.status).toBe("failed");
    expect(getEngramRun("sibling-run", db)?.status).toBe("cancelled");
    expect(listActiveEngramQueueItems(db)).toEqual([]);
  });

  it("atomically settles recovered launches, active siblings and the circuit", () => {
    const db = createDb();
    seedSpaces(db, ["expired-launch", "active-sibling"]);
    enqueue(db, "expired-launch");
    const prepared = claimNextEngram(2, "old-owner", 100, BASE_TIME, db)!;
    prepare(db, prepared.id, "old-owner", "agent:engram:sleep:expired-launch:old", BASE_TIME + 100);
    const sibling = startRun(db, "active-sibling", "active-sibling-run", "owner", 60_000);
    db.exec(`
      CREATE TRIGGER fail_recovered_engram_circuit_transition
      BEFORE UPDATE OF consecutive_failures ON engram_coordinator_settings
      WHEN NEW.consecutive_failures > OLD.consecutive_failures
      BEGIN
        SELECT RAISE(ABORT, 'simulated recovered circuit persistence failure');
      END
    `);

    expect(() => recoverExpiredEngramLaunches(BASE_TIME + 101, db)).toThrow(
      /simulated recovered circuit persistence failure/,
    );
    expect(listActiveEngramQueueItems(db)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: prepared.id, status: "launching" }),
        expect.objectContaining({ id: sibling.queueId, status: "running" }),
      ]),
    );
    expect(getEngramRun(`engram-launch:${prepared.id}`, db)).toBeNull();
    expect(getEngramRun("active-sibling-run", db)?.status).toBe("running");
    expect(getEngramCoordinatorSettings(db).consecutiveFailures).toBe(0);

    db.exec("DROP TRIGGER fail_recovered_engram_circuit_transition");
    expect(recoverExpiredEngramLaunches(BASE_TIME + 101, db)).toEqual({
      requeuedQueueIds: [],
      faultedRunIds: [`engram-launch:${prepared.id}`],
      orphanedQueueIds: [],
      failureEvents: [
        {
          slug: "expired-launch",
          reason: "Prepared Engram launch lease expired before ownership was confirmed",
          runId: `engram-launch:${prepared.id}`,
          failure: expect.objectContaining({ scope: "system", code: "launch_lease_expired" }),
        },
      ],
    });
    expect(getEngramRun(`engram-launch:${prepared.id}`, db)?.status).toBe("timed_out");
    expect(getEngramRun("active-sibling-run", db)?.status).toBe("cancelled");
    expect(listActiveEngramQueueItems(db)).toEqual([]);
    expect(getEngramMemorySettings("expired-launch", db)?.faultReason).toBe(
      "Prepared Engram launch lease expired before ownership was confirmed",
    );
    expect(getEngramMemorySettings("active-sibling", db)?.faultReason).toBeNull();
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 1,
      cooldownUntil: BASE_TIME + 101 + 24 * 60 * 60_000,
    });
  });

  it("immediately recovers leases owned by a previous gateway process", () => {
    const db = createDb();
    seedSpaces(db, ["unprepared", "prepared", "running"]);
    updateEngramCoordinatorSettings({ maxConcurrent: 3 }, db);

    enqueue(db, "unprepared");
    const unprepared = claimNextEngram(3, "old-owner", 1_000, BASE_TIME, db)!;

    enqueue(db, "prepared");
    const prepared = claimNextEngram(3, "old-owner", 100, BASE_TIME, db)!;
    prepare(db, prepared.id, "old-owner", "agent:engram:sleep:prepared:old", BASE_TIME + 100);

    enqueue(db, "running");
    const running = claimNextEngram(3, "old-owner", 100, BASE_TIME, db)!;
    prepare(db, running.id, "old-owner", "agent:engram:sleep:running:old", BASE_TIME + 100);
    markEngramRunning(
      {
        queueId: running.id,
        runId: "interrupted-run",
        agentRunId: "agent-run-interrupted",
        leaseOwner: "old-owner",
      },
      db,
    );

    const recovery = recoverEngramLeases("new-owner", BASE_TIME + 101, db);
    expect(recovery).toEqual({
      requeuedQueueIds: [unprepared.id],
      faultedRunIds: [`engram-launch:${prepared.id}`, "interrupted-run"],
      orphanedQueueIds: [],
      failureEvents: [
        {
          slug: "prepared",
          reason: "Prepared Engram launch interrupted by gateway restart",
          runId: `engram-launch:${prepared.id}`,
          failure: expect.objectContaining({ scope: "system", code: "gateway_restart" }),
        },
        {
          slug: "running",
          reason: "Engram run interrupted by gateway restart",
          runId: "interrupted-run",
          failure: expect.objectContaining({ scope: "system", code: "gateway_restart" }),
        },
      ],
    });
    expect(listEngramQueue({}, db).items).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: unprepared.id, status: "queued", leaseOwner: null })]),
    );
    expect(getActiveEngramBySession("agent:engram:sleep:prepared:old", db)).toBeNull();
    expect(getEngramRun(`engram-launch:${prepared.id}`, db)?.status).toBe("failed");
    expect(getEngramRun("interrupted-run", db)?.status).toBe("failed");
    expect(getEngramMemorySettings("prepared", db)).toMatchObject({
      sleepEnabled: true,
      faultReason: "Prepared Engram launch interrupted by gateway restart",
    });
    expect(getEngramMemorySettings("running", db)).toMatchObject({
      sleepEnabled: true,
      faultReason: "Engram run interrupted by gateway restart",
    });

    expect(getEngramCoordinatorSettings(db).consecutiveFailures).toBe(1);
    expect(claimNextEngram(3, "new-owner", 500, BASE_TIME + 101, db)).toBeNull();
    clearEngramCircuitCooldown(BASE_TIME + 102, db);
    const reclaimed = claimNextEngram(3, "new-owner", 500, BASE_TIME + 102, db);
    expect(reclaimed?.id).toBe(unprepared.id);
    expect(reclaimed).toMatchObject({
      status: "launching",
      attempts: 2,
      leaseOwner: "new-owner",
      leaseExpiresAt: BASE_TIME + 602,
    });
  });

  it("returns bounded queue pages with stable totals", () => {
    const db = createDb();
    seedSpaces(db, ["one", "two", "three"]);
    enqueue(db, "one", 3);
    enqueue(db, "two", 2);
    enqueue(db, "three", 1);

    expect(listEngramQueue({ limit: 2 }, db)).toMatchObject({
      total: 3,
      hasMore: true,
      limit: 2,
      offset: 0,
    });
    expect(listEngramQueue({ limit: 2, offset: 2 }, db)).toMatchObject({
      total: 3,
      hasMore: false,
      limit: 2,
      offset: 2,
    });
    expect(listEngramQueue({ limit: 1_000 }, db).limit).toBe(200);
  });
});

describe("deleteEngramMemory", () => {
  it("removes the coordinator row so a deleted Memory Space leaves nothing behind", () => {
    const db = createDb();
    seedSpaces(db, ["alpha", "beta"]);
    expect(getEngramMemorySettings("alpha", db)).not.toBeNull();

    const result = deleteEngramMemory("alpha", "The Memory Space was deleted.", Date.now(), db);

    expect(result).toMatchObject({
      slug: "alpha",
      memorySettingsDeleted: true,
      queueItemSettled: false,
      cancelledRunId: null,
    });
    // The row is the whole point: before old tracker #643 it survived the
    // delete forever, still marked sleep-enabled.
    expect(getEngramMemorySettings("alpha", db)).toBeNull();
    const remaining = db.prepare("SELECT count(*) AS n FROM engram_memory_settings WHERE slug = ?").get("alpha") as {
      n: number;
    };
    expect(remaining.n).toBe(0);
    // Neighbours are untouched.
    expect(getEngramMemorySettings("beta", db)).not.toBeNull();
  });

  it("settles a queued row instead of letting the cascade drop it silently", () => {
    const db = createDb();
    seedSpaces(db, ["alpha"]);
    const queued = enqueue(db, "alpha");
    expect(listEngramQueue({ limit: 10 }, db).items).toHaveLength(1);

    const result = deleteEngramMemory("alpha", "The Memory Space was deleted.", Date.now(), db);

    expect(result.queueItemSettled).toBe(true);
    expect(result.memorySettingsDeleted).toBe(true);
    expect(listEngramQueue({ limit: 10 }, db).items).toHaveLength(0);

    // Settled, not vanished: the queue row leaves a cancelled run behind it.
    // `engram_queue.slug` is ON DELETE CASCADE, so deleting the settings row
    // alone would have removed this row with no record that it ever existed.
    const runs = listEngramRuns({ limit: 10 }, db).items;
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ slug: "alpha", status: "cancelled" });
    expect(runs[0].queueId).toBe(queued.id);
    expect(result.cancelledRunId).toBe(runs[0].id);
  });

  it("settles a running row and closes its open run", () => {
    const db = createDb();
    seedSpaces(db, ["alpha"]);
    const { run } = startRun(db, "alpha", "run-alpha");
    expect(getEngramRun(run.id, db)?.status).toBe("running");

    const result = deleteEngramMemory("alpha", "The Memory Space was deleted.", Date.now(), db);

    expect(result.queueItemSettled).toBe(true);
    expect(result.cancelledRunId).toBe(run.id);
    // The open run is closed rather than left running forever with no queue
    // row and no Memory Space behind it.
    const settled = getEngramRun(run.id, db);
    expect(settled?.status).toBe("cancelled");
    expect(settled?.finishedAt).not.toBeNull();
    expect(listActiveEngramQueueItems(db)).toHaveLength(0);
    expect(getEngramMemorySettings("alpha", db)).toBeNull();
  });

  it("reports no deletion for a slug that was never registered", () => {
    const db = createDb();
    seedSpaces(db, ["alpha"]);

    const result = deleteEngramMemory("ghost", "The Memory Space was deleted.", Date.now(), db);

    expect(result.memorySettingsDeleted).toBe(false);
    expect(result.queueItemSettled).toBe(false);
    expect(getEngramMemorySettings("alpha", db)).not.toBeNull();
  });
});
