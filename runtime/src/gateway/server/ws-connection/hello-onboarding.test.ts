import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Value } from "@sinclair/typebox/value";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OnboardStatus } from "../../../agents/auth-profiles/onboard-status.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../../../agents/auth-profiles/store.js";
import { emitCatalogChanged } from "../../../agents/providers/events.js";
import { createImport, updateImportStatus } from "../../../backup/registry.js";
import { patchRestoreState } from "../../../backup/restore-state.js";
import { noteConfigSourcesChanged } from "../../../config/config-source-key.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../../player-one-db/orchestration-store.js";
import { ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE } from "../../method-scopes.js";
import { SnapshotSchema } from "../../protocol/schema/snapshot.js";
import {
  findPendingPreAccountRestoreImportId,
  invalidateHelloOnboardingCache,
  resolveHelloOnboardingSnapshot,
  scheduleHelloAccountProfileBackfill,
} from "./hello-onboarding.js";

const WRITE_OPERATOR = {
  role: "operator",
  scopes: [READ_SCOPE, WRITE_SCOPE],
  isAppSession: false,
  isLocalRuntimeCapability: false,
};

function fakeStatus(hasCredentials: boolean): OnboardStatus {
  return {
    hasCredentials, // secret-scan-ok: boolean readiness flag
    sources: hasCredentials ? ["profile:anthropic:default"] : [],
    providers: [],
  };
}

beforeEach(() => {
  invalidateHelloOnboardingCache();
});

describe("resolveHelloOnboardingSnapshot", () => {
  it("returns hasCredentials and onboarded for operator connects with write scope", async () => {
    const result = await resolveHelloOnboardingSnapshot(WRITE_OPERATOR, {
      hasCredentials: () => true,
      isOnboarded: async () => false,
    });
    expect(result).toEqual({ hasCredentials: true, onboarded: false });
  });

  it("allows operator.admin scope to satisfy the write-scope gate", async () => {
    const result = await resolveHelloOnboardingSnapshot(
      {
        role: "operator",
        scopes: [ADMIN_SCOPE],
        isAppSession: false,
        isLocalRuntimeCapability: false,
      },
      {
        hasCredentials: () => false,
        isOnboarded: () => true,
      },
    );
    expect(result).toEqual({ hasCredentials: false, onboarded: true });
  });

  it.each([
    {
      label: "node connections",
      params: { role: "node", scopes: [], isAppSession: false, isLocalRuntimeCapability: false },
    },
    {
      label: "sandboxed Arc app sessions",
      params: { role: "operator", scopes: [WRITE_SCOPE], isAppSession: true, isLocalRuntimeCapability: false },
    },
    {
      label: "local-runtime capability sockets",
      params: { role: "operator", scopes: [ADMIN_SCOPE], isAppSession: false, isLocalRuntimeCapability: true },
    },
    {
      label: "read-only operators without write scope",
      params: { role: "operator", scopes: [READ_SCOPE], isAppSession: false, isLocalRuntimeCapability: false },
    },
  ])("omits onboarding state for $label without reading disk", async ({ params }) => {
    const hasCredentials = vi.fn(() => true);
    const isOnboarded = vi.fn(() => true);
    const result = await resolveHelloOnboardingSnapshot(params, { hasCredentials, isOnboarded });
    expect(result).toBeUndefined();
    expect(hasCredentials).not.toHaveBeenCalled();
    expect(isOnboarded).not.toHaveBeenCalled();
  });

  it("omits onboarding state instead of failing handshake when projection throws or rejects", async () => {
    const syncThrow = await resolveHelloOnboardingSnapshot(WRITE_OPERATOR, {
      hasCredentials: () => {
        throw new Error("auth store unreadable");
      },
      isOnboarded: () => true,
    });
    expect(syncThrow).toBeUndefined();

    const asyncReject = await resolveHelloOnboardingSnapshot(WRITE_OPERATOR, {
      hasCredentials: () => true,
      isOnboarded: async () => {
        throw new Error("workspace-state unreadable");
      },
    });
    expect(asyncReject).toBeUndefined();
  });

  it("caches onboard status across handshakes and clears it on auth, catalog, config, or explicit change", async () => {
    let hasCreds = false;
    const readOnboardStatus = vi.fn((_dir: string) => fakeStatus(hasCreds));
    const deps = {
      stateDir: () => "/tmp/test-state-a",
      readOnboardStatus,
      isOnboarded: async () => true,
    };

    // First handshake populates cache; second hits cache without re-reading.
    expect(await resolveHelloOnboardingSnapshot(WRITE_OPERATOR, deps)).toEqual({
      hasCredentials: false,
      onboarded: true,
    });
    expect(await resolveHelloOnboardingSnapshot(WRITE_OPERATOR, deps)).toEqual({
      hasCredentials: false,
      onboarded: true,
    });
    expect(readOnboardStatus).toHaveBeenCalledTimes(1);

    // Auth-profile store mutation invalidates cache.
    hasCreds = true;
    clearRuntimeAuthProfileStoreSnapshots();
    expect(await resolveHelloOnboardingSnapshot(WRITE_OPERATOR, deps)).toEqual({
      hasCredentials: true,
      onboarded: true,
    });
    expect(readOnboardStatus).toHaveBeenCalledTimes(2);

    // Provider catalog mutation invalidates cache.
    hasCreds = false;
    emitCatalogChanged("providers.delete");
    expect(await resolveHelloOnboardingSnapshot(WRITE_OPERATOR, deps)).toEqual({
      hasCredentials: false,
      onboarded: true,
    });
    expect(readOnboardStatus).toHaveBeenCalledTimes(3);

    // Committed config write invalidates cache.
    hasCreds = true;
    noteConfigSourcesChanged();
    expect(await resolveHelloOnboardingSnapshot(WRITE_OPERATOR, deps)).toEqual({
      hasCredentials: true,
      onboarded: true,
    });
    expect(readOnboardStatus).toHaveBeenCalledTimes(4);

    // Explicit invalidation clears cache.
    hasCreds = false;
    invalidateHelloOnboardingCache();
    expect(await resolveHelloOnboardingSnapshot(WRITE_OPERATOR, deps)).toEqual({
      hasCredentials: false,
      onboarded: true,
    });
    expect(readOnboardStatus).toHaveBeenCalledTimes(5);

    // Different stateDir does not reuse the previous directory's entry.
    await resolveHelloOnboardingSnapshot(WRITE_OPERATOR, {
      ...deps,
      stateDir: () => "/tmp/test-state-b",
    });
    expect(readOnboardStatus).toHaveBeenCalledTimes(6);
  });

  it("grants canRestoreBeforeAccount and pendingRestoreImportId only to signed-in admins with no credentials", async () => {
    const adminParams = {
      role: "operator",
      scopes: [ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE],
      deviceId: "dev-owner-1",
      isAppSession: false,
      isLocalRuntimeCapability: false,
    };

    expect(
      await resolveHelloOnboardingSnapshot(adminParams, {
        hasCredentials: () => false,
        isOnboarded: () => false,
        isAdminDevice: (id) => id === "dev-owner-1",
        findPendingRestoreImportId: () => "imp-held-1",
      }),
    ).toEqual({
      hasCredentials: false,
      onboarded: false,
      canRestoreBeforeAccount: true,
      pendingRestoreImportId: "imp-held-1",
    });

    // Already has an account (or hosted trial/plan): never offers pre-account restore.
    expect(
      await resolveHelloOnboardingSnapshot(adminParams, {
        hasCredentials: () => true,
        isOnboarded: () => false,
        isAdminDevice: () => true,
        findPendingRestoreImportId: () => "imp-held-1",
      }),
    ).toEqual({ hasCredentials: true, onboarded: false });

    // Non-owner user (not admin): gets nothing new.
    expect(
      await resolveHelloOnboardingSnapshot(adminParams, {
        hasCredentials: () => false,
        isOnboarded: () => false,
        isAdminDevice: () => false,
        findPendingRestoreImportId: () => "imp-held-1",
      }),
    ).toEqual({ hasCredentials: false, onboarded: false });

    // Missing admin scope, platform caller, or CLI connection: gets nothing new.
    for (const restricted of [
      { ...adminParams, scopes: [READ_SCOPE, WRITE_SCOPE] },
      { ...adminParams, isPlatformCaller: true },
      { ...adminParams, isPlatformToken: true },
      { ...adminParams, isLocalHostOperator: true },
    ]) {
      expect(
        await resolveHelloOnboardingSnapshot(restricted, {
          hasCredentials: () => false,
          isOnboarded: () => false,
          isAdminDevice: () => true,
          findPendingRestoreImportId: () => "imp-held-1",
        }),
      ).toEqual({ hasCredentials: false, onboarded: false });
    }
  });

  it("omits canRestoreBeforeAccount with only an empty linked router when no restore is waiting, keeps both fields when a restore is waiting, and twin without a router still offers restore", async () => {
    const adminParams = {
      role: "operator",
      scopes: [ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE],
      deviceId: "dev-owner-1",
      isAppSession: false,
      isLocalRuntimeCapability: false,
    };
    const emptyRouterStatus: OnboardStatus = {
      hasCredentials: false,
      sources: [],
      providers: [
        {
          id: "cliproxy:default",
          provider: "cliproxy",
          source: "profile",
          type: "api_key",
          providerSwitchedOff: false,
          routerKeyLinked: true,
        },
      ],
    };

    // Empty linked router, no waiting restore -> omit both fields.
    expect(
      await resolveHelloOnboardingSnapshot(adminParams, {
        isOnboarded: () => false,
        isAdminDevice: (id) => id === "dev-owner-1",
        findPendingRestoreImportId: () => undefined,
        stateDir: () => "/tmp/test-state-empty-router-no-restore",
        readOnboardStatus: () => emptyRouterStatus,
      }),
    ).toEqual({ hasCredentials: false, onboarded: false });

    // Twin: same empty linked router with a waiting restore -> return both fields so Go live stays reachable.
    expect(
      await resolveHelloOnboardingSnapshot(adminParams, {
        isOnboarded: () => false,
        isAdminDevice: (id) => id === "dev-owner-1",
        findPendingRestoreImportId: () => "imp-held-1",
        stateDir: () => "/tmp/test-state-empty-router-waiting-restore",
        readOnboardStatus: () => emptyRouterStatus,
      }),
    ).toEqual({
      hasCredentials: false,
      onboarded: false,
      canRestoreBeforeAccount: true,
      pendingRestoreImportId: "imp-held-1",
    });

    // Twin: same admin and no waiting restore, differing only in having no linked router -> offers restore as today.
    expect(
      await resolveHelloOnboardingSnapshot(adminParams, {
        isOnboarded: () => false,
        isAdminDevice: (id) => id === "dev-owner-1",
        findPendingRestoreImportId: () => undefined,
        stateDir: () => "/tmp/test-state-no-router",
        readOnboardStatus: () => ({
          hasCredentials: false,
          sources: [],
          providers: [],
        }),
      }),
    ).toEqual({
      hasCredentials: false,
      onboarded: false,
      canRestoreBeforeAccount: true,
    });
  });

  it("finds a pending pre-account restore only while awaiting restart or holding unreleased items", () => {
    const tmp = mkdtempSync(join(tmpdir(), "hello-onboarding-restore-"));
    try {
      setOrchestrationDbPathForTests(join(tmp, "orchestration.db"));
      expect(findPendingPreAccountRestoreImportId()).toBeUndefined();

      // Applied restore with zero held items does not hijack `/` forever.
      const emptyHold = createImport("impempty1", "admin-1");
      updateImportStatus(emptyHold.id, "applied");
      patchRestoreState(emptyHold.id, {
        phase: "done",
        hold: { importId: emptyHold.id, createdAt: "2026-12-25T17:00:00.000Z", items: [], releasedAt: null },
      });
      expect(findPendingPreAccountRestoreImportId()).toBeUndefined();

      // Applied restore with an unreleased hold surfaces its import id.
      const held = createImport("impheld1", "admin-1");
      updateImportStatus(held.id, "applied");
      patchRestoreState(held.id, {
        phase: "done",
        hold: {
          importId: held.id,
          createdAt: "2026-12-25T17:01:00.000Z",
          items: [{ kind: "scheduledTask", id: "task-1", name: "Morning digest" }],
          releasedAt: null,
        },
      });
      expect(findPendingPreAccountRestoreImportId()).toBe(held.id);

      // A restore awaiting restart surfaces even before any hold is reconciled.
      const restarting = createImport("imprestart1", "admin-1");
      updateImportStatus(restarting.id, "awaiting_restart");
      expect(findPendingPreAccountRestoreImportId()).toBe(restarting.id);

      // Once awaiting_restart moves to cancelled and Go live releases the hold, nothing surfaces.
      updateImportStatus(restarting.id, "cancelled");
      patchRestoreState(held.id, {
        hold: {
          importId: held.id,
          createdAt: "2026-12-25T17:01:00.000Z",
          items: [{ kind: "scheduledTask", id: "task-1", name: "Morning digest" }],
          releasedAt: "2026-12-25T17:02:00.000Z",
        },
      });
      expect(findPendingPreAccountRestoreImportId()).toBeUndefined();
    } finally {
      closeOrchestrationDb();
      setOrchestrationDbPathForTests(null);
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("scheduleHelloAccountProfileBackfill", () => {
  it("runs off the handshake critical path, reuses cached status, and coalesces concurrent connects", async () => {
    const status = fakeStatus(true);
    const readOnboardStatus = vi.fn(() => status);
    const stateDir = () => "/tmp/test-state-backfill";

    // Populate the cache during handshake.
    await resolveHelloOnboardingSnapshot(WRITE_OPERATOR, {
      stateDir,
      readOnboardStatus,
      isOnboarded: async () => true,
    });
    expect(readOnboardStatus).toHaveBeenCalledTimes(1);

    const scheduled: Array<() => void> = [];
    let releaseBackfill!: () => void;
    const backfill = vi.fn(
      async () =>
        new Promise<void>((resolve) => {
          releaseBackfill = resolve;
        }),
    );
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    scheduleHelloAccountProfileBackfill(log, {
      stateDir,
      readOnboardStatus,
      backfill,
      schedule: (fn) => scheduled.push(fn),
    });
    // Second concurrent connect while the first backfill is still scheduled/in-flight is coalesced.
    scheduleHelloAccountProfileBackfill(log, {
      stateDir,
      readOnboardStatus,
      backfill,
      schedule: (fn) => scheduled.push(fn),
    });

    expect(scheduled).toHaveLength(1);
    expect(backfill).not.toHaveBeenCalled();

    scheduled[0]();
    await Promise.resolve();

    expect(readOnboardStatus).toHaveBeenCalledTimes(1);
    expect(backfill).toHaveBeenCalledTimes(1);
    expect(backfill).toHaveBeenCalledWith("/tmp/test-state-backfill", status, log);

    releaseBackfill();
    await Promise.resolve();
    await Promise.resolve();

    // After completion, a subsequent connect can schedule again.
    scheduleHelloAccountProfileBackfill(log, {
      stateDir,
      readOnboardStatus,
      backfill: async () => {
        throw new Error("provider endpoint down");
      },
      schedule: (fn) => scheduled.push(fn),
    });
    expect(scheduled).toHaveLength(2);
    scheduled[1]();
    await Promise.resolve();
    await Promise.resolve();
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("provider endpoint down"));
  });
});

describe("SnapshotSchema onboarding field", () => {
  const baseSnapshot = {
    presence: [],
    health: {},
    stateVersion: { presence: 1, health: 1 },
    uptimeMs: 100,
  };

  it("accepts a snapshot with valid onboarding booleans and without onboarding", () => {
    expect(Value.Check(SnapshotSchema, baseSnapshot)).toBe(true);
    expect(
      Value.Check(SnapshotSchema, {
        ...baseSnapshot,
        onboarding: { hasCredentials: true, onboarded: true },
      }),
    ).toBe(true);
    expect(
      Value.Check(SnapshotSchema, {
        ...baseSnapshot,
        onboarding: {
          hasCredentials: false,
          onboarded: false,
          canRestoreBeforeAccount: true,
          pendingRestoreImportId: "imp-123",
        },
      }),
    ).toBe(true);
  });

  it("rejects malformed or extra fields on snapshot.onboarding", () => {
    expect(
      Value.Check(SnapshotSchema, {
        ...baseSnapshot,
        onboarding: { hasCredentials: true },
      }),
    ).toBe(false);
    expect(
      Value.Check(SnapshotSchema, {
        ...baseSnapshot,
        onboarding: { hasCredentials: true, onboarded: true, extra: 1 },
      }),
    ).toBe(false);
  });
});
