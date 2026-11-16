import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { spaceLocalUnreadableFault } from "../knowledge/memory-space-unreadable-fault.js";
import { MEMORY_SPACE_BASELINE_VERSION } from "../memory-spaces/provider.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { clearEngramCoreBridgeForTest } from "./adapter-registry.js";
import { EngramCoordinator } from "./coordinator.js";
import {
  ENGRAM_SYSTEMIC_FAILURE_SPACE_LIMIT,
  engramMemoryParkCooldownMs,
  getEngramCoordinatorSettings,
  getEngramMemorySettings,
  importLegacyEngramSettings,
  listEngramQueue,
} from "./store.js";
import type { EngramPendingWork, EngramRuntimeAdapter } from "./types.js";

/**
 * A pending-work check that meets a file its Memory Space will not let the
 * gateway read parks that Space alone (#13).
 *
 * An agent with a shell in its own Space can `chmod` a folder there, and the
 * check then fails with an `*_unreadable` code caused by EACCES. Unclassified,
 * that went to the global fail-safe: every Space's runs aborted and the 24 h
 * cooldown, so one agent could stop sleep for every Space (the #342 class). It
 * is now `memory_space` and `transient`: that Space waits out its own
 * backed-off cooldown and is retried, and the systemic counter still pauses
 * everyone when several Spaces fail the same way. A read failure the machine
 * can cause (EIO) still takes the global path.
 */

vi.mock("../player-one-db/database.js", () => ({
  getPlayerOneDb: () => {
    throw new Error("Engram coordinator tests must inject a database");
  },
}));
vi.mock("../infra/resource-governor.js", () => ({
  getResourceGovernorStatus: () => ({
    enabled: false,
    mode: "dark",
    posture: "normal",
    pressureState: null,
    stale: false,
    sinceMs: null,
    restrictions: [],
    decisions: {},
  }),
}));
vi.mock("../infra/resource-monitor.js", () => ({
  getDiskSafeguardStatus: () => ({ active: false }),
}));

const BASE_TIME = Date.parse("2026-07-21T12:00:00.000Z");
const LOCKED = "locked-memory";
const HEALTHY = "travel-memory";
const opened: DatabaseSync[] = [];

function seededDb(slugs: readonly string[]): DatabaseSync {
  const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
  opened.push(db);
  migratePlayerOneDb(db);
  importLegacyEngramSettings(
    slugs.map((slug) => ({
      slug,
      title: slug,
      sleepEnabled: true,
      thresholdFiles: 1,
      thresholdMinutes: 60,
      createdAt: new Date(BASE_TIME - 86_400_000).toISOString(),
    })),
    db,
  );
  const established = db.prepare("UPDATE engram_memory_settings SET initial_cleanup_pending = 0 WHERE slug = ?");
  for (const slug of slugs) {
    established.run(slug);
  }
  return db;
}

function osError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: operation refused`), { code });
}

/** What the provider throws for a zone folder the gateway may not read, as its fault boundary classifies it. */
function unreadableZone(slug: string, cause: string): Error {
  const error = new Error("engram_pending_zone_unreadable:user", { cause: osError(cause) });
  return spaceLocalUnreadableFault(slug, error) ?? error;
}

/** Every Space in `failing` fails its check with `failure(slug)` while it is listed there; the others have one note. */
function adapterFor(slugs: readonly string[], failing: Set<string>, failure: (slug: string) => Error) {
  const inspectPending = vi.fn(async (slug: string): Promise<EngramPendingWork> => {
    if (failing.has(slug)) {
      throw failure(slug);
    }
    return { hasWork: true, inboxFiles: 1, pendingKeys: [`inbox:${slug}.md`], hasZoneWork: false };
  });
  const adapter: EngramRuntimeAdapter = {
    listMemorySpaces: () =>
      slugs.map((slug) => ({
        slug,
        memoryId: `memory:${slug}`,
        bindingVersion: 1,
        title: slug,
        sleepEnabled: true,
        thresholdFiles: 1,
        thresholdMinutes: 60,
      })),
    maintainBaseline: vi.fn(async (slug: string) => ({
      version: MEMORY_SPACE_BASELINE_VERSION,
      status: "healthy" as const,
      identity: { id: `memory:${slug}`, bindingVersion: 1, rootFingerprint: `root:${slug}` },
      layout: "modern" as const,
      paths: { system: "system", inbox: "memory/inbox", library: "memory/library" },
      createdDirectories: [],
      code: null,
      reason: null,
    })),
    resolveTargetBinding: vi.fn(() => {
      throw new Error("no launch in these tests");
    }),
    inspectPending,
    launch: vi.fn().mockRejectedValue(new Error("no launch in these tests")),
    injectHealthCheck: vi.fn().mockResolvedValue({ inputId: "health:1" }),
    sessionActivityAt: vi.fn(async () => Date.now()),
    waitForRun: () => new Promise(() => {}),
  };
  return { adapter, inspectPending };
}

function coordinatorWith(db: DatabaseSync, adapter: EngramRuntimeAdapter) {
  const notifyOperator = vi.fn().mockResolvedValue(undefined);
  const clock = { now: BASE_TIME };
  const coordinator = new EngramCoordinator({
    db,
    getRuntimeAdapter: () => adapter,
    notifyOperator,
    now: () => clock.now,
  });
  /** One scan at `now`, on the coordinator's clock and the store's (`Date.now`) as well. */
  const scan = (now: number) => {
    clock.now = now;
    vi.setSystemTime(now);
    return (coordinator as unknown as { scanAndQueue(now: number): Promise<void> }).scanAndQueue(now);
  };
  const notices = (kind: string) =>
    notifyOperator.mock.calls.map(([notice]) => notice).filter((notice) => notice.kind === kind);
  return { notifyOperator, notices, scan };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(BASE_TIME);
  // The scan's slice clock stands still, so it never yields between Spaces.
  vi.spyOn(performance, "now").mockReturnValue(0);
});

afterEach(() => {
  for (const db of opened.splice(0)) {
    db.close();
  }
  clearEngramCoreBridgeForTest();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("a pending-work check that meets a file the gateway may not read", () => {
  it.each(["EACCES", "EPERM", "ENAMETOOLONG"])(
    "parks only its own Space when the cause is %s, and the scan goes on",
    async (cause) => {
      const db = seededDb([LOCKED, HEALTHY]);
      const { adapter, inspectPending } = adapterFor([LOCKED, HEALTHY], new Set([LOCKED]), (slug) =>
        unreadableZone(slug, cause),
      );
      const { notices, scan } = coordinatorWith(db, adapter);

      await scan(BASE_TIME);

      expect(inspectPending.mock.calls.map(([slug]) => slug)).toEqual([LOCKED, HEALTHY]);
      expect(getEngramCoordinatorSettings(db)).toMatchObject({ consecutiveFailures: 0, cooldownUntil: null });
      expect(getEngramMemorySettings(LOCKED, db)).toMatchObject({
        sleepEnabled: true,
        faultAt: null,
        cooldownUntil: BASE_TIME + engramMemoryParkCooldownMs(1),
      });
      expect(getEngramMemorySettings(HEALTHY, db)).toMatchObject({ cooldownUntil: null });
      expect(listEngramQueue({}, db).items).toEqual([expect.objectContaining({ slug: HEALTHY, status: "queued" })]);
      expect(notices("memory_cooldown")).toEqual([
        expect.objectContaining({
          slug: LOCKED,
          consecutiveParks: 1,
          failure: expect.objectContaining({
            scope: "memory_space",
            permanence: "transient",
            category: "target_access",
            code: "memory_space_unreadable",
          }),
        }),
      ]);
    },
  );

  it("leaves a parked Space as it is while its cooldown runs, and parks it for longer once it lapses", async () => {
    const db = seededDb([LOCKED]);
    const { adapter } = adapterFor([LOCKED], new Set([LOCKED]), (slug) => unreadableZone(slug, "EACCES"));
    const { notices, scan } = coordinatorWith(db, adapter);

    await scan(BASE_TIME);
    const firstCooldown = getEngramMemorySettings(LOCKED, db)?.cooldownUntil ?? 0;
    for (let minute = 1; minute <= 5; minute += 1) {
      await scan(BASE_TIME + minute * 60_000);
    }

    expect(getEngramMemorySettings(LOCKED, db)?.cooldownUntil).toBe(firstCooldown);
    expect(notices("memory_cooldown")).toHaveLength(1);

    await scan(firstCooldown + 60_000);

    expect(getEngramMemorySettings(LOCKED, db)?.cooldownUntil).toBe(
      firstCooldown + 60_000 + engramMemoryParkCooldownMs(2),
    );
    expect(notices("memory_cooldown").map((notice) => notice.consecutiveParks)).toEqual([1, 2]);
    expect(getEngramCoordinatorSettings(db)).toMatchObject({ consecutiveFailures: 0, cooldownUntil: null });
  });

  it("is retried once fixed: the next check after the cooldown queues the Space's work", async () => {
    const db = seededDb([LOCKED]);
    const failing = new Set([LOCKED]);
    const { adapter } = adapterFor([LOCKED], failing, (slug) => unreadableZone(slug, "EACCES"));
    const { scan } = coordinatorWith(db, adapter);

    await scan(BASE_TIME);
    failing.clear();
    const cooldownUntil = getEngramMemorySettings(LOCKED, db)?.cooldownUntil ?? 0;
    await scan(cooldownUntil + 60_000);

    expect(listEngramQueue({}, db).items).toEqual([expect.objectContaining({ slug: LOCKED, status: "queued" })]);
  });

  it("pauses every Space when enough Spaces fail the same way, as the systemic counter does for runs", async () => {
    const slugs = Array.from({ length: ENGRAM_SYSTEMIC_FAILURE_SPACE_LIMIT }, (_, index) => `locked-${index}`);
    const db = seededDb([...slugs, HEALTHY]);
    const { adapter } = adapterFor([...slugs, HEALTHY], new Set(slugs), (slug) => unreadableZone(slug, "EACCES"));
    const { notices, scan } = coordinatorWith(db, adapter);

    await scan(BASE_TIME);

    expect(notices("systemic_fault")).toEqual([
      expect.objectContaining({ basis: "same_failure", signature: "target_access/memory_space_unreadable" }),
    ]);
    expect(getEngramCoordinatorSettings(db).cooldownUntil).not.toBeNull();
  });

  it("still takes the global path when the read failed for a reason the machine can cause (EIO)", async () => {
    const db = seededDb([LOCKED, HEALTHY]);
    const { adapter } = adapterFor([LOCKED, HEALTHY], new Set([LOCKED]), (slug) => unreadableZone(slug, "EIO"));
    const { notices, scan } = coordinatorWith(db, adapter);

    await scan(BASE_TIME);

    expect(getEngramCoordinatorSettings(db).cooldownUntil).not.toBeNull();
    expect(getEngramMemorySettings(LOCKED, db)).toMatchObject({ cooldownUntil: null });
    expect(notices("memory_cooldown")).toEqual([]);
  });
});
