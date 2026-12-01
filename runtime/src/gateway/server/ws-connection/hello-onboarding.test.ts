import { Value } from "@sinclair/typebox/value";
import { describe, expect, it, vi } from "vitest";
import { ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE } from "../../method-scopes.js";
import { SnapshotSchema } from "../../protocol/schema/snapshot.js";
import { resolveHelloOnboardingSnapshot } from "./hello-onboarding.js";

describe("resolveHelloOnboardingSnapshot", () => {
  it("returns hasCredentials and onboarded for operator connects with write scope", () => {
    const result = resolveHelloOnboardingSnapshot(
      {
        role: "operator",
        scopes: [READ_SCOPE, WRITE_SCOPE],
        isAppSession: false,
        isLocalRuntimeCapability: false,
      },
      {
        hasCredentials: () => true,
        isOnboarded: () => false,
      },
    );
    expect(result).toEqual({ hasCredentials: true, onboarded: false });
  });

  it("allows operator.admin scope to satisfy the write-scope gate", () => {
    const result = resolveHelloOnboardingSnapshot(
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
  ])("omits onboarding state for $label without reading disk", ({ params }) => {
    const hasCredentials = vi.fn(() => true);
    const isOnboarded = vi.fn(() => true);
    const result = resolveHelloOnboardingSnapshot(params, { hasCredentials, isOnboarded });
    expect(result).toBeUndefined();
    expect(hasCredentials).not.toHaveBeenCalled();
    expect(isOnboarded).not.toHaveBeenCalled();
  });

  it("omits onboarding state instead of failing handshake when projection throws", () => {
    const result = resolveHelloOnboardingSnapshot(
      {
        role: "operator",
        scopes: [WRITE_SCOPE],
        isAppSession: false,
        isLocalRuntimeCapability: false,
      },
      {
        hasCredentials: () => {
          throw new Error("auth store unreadable");
        },
        isOnboarded: () => true,
      },
    );
    expect(result).toBeUndefined();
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
