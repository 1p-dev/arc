import { Value } from "@sinclair/typebox/value";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OnboardStatus } from "../../../agents/auth-profiles/onboard-status.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../../../agents/auth-profiles/store.js";
import { emitCatalogChanged } from "../../../agents/providers/events.js";
import { noteConfigSourcesChanged } from "../../../config/config-source-key.js";
import { ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE } from "../../method-scopes.js";
import { SnapshotSchema } from "../../protocol/schema/snapshot.js";
import {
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
