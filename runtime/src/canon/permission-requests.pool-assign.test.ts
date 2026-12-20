import { describe, expect, it, vi } from "vitest";
import { applyPoolAssignRequest } from "../agents/routing/pool-assign-request.js";
import type { AccountPool } from "../agents/routing/pools-store.js";
import { PermissionRequestStaleError } from "../permission-requests/registry.js";
import {
  describePermissionChangeAsked,
  describePermissionRequestOutcome,
  normalizePermissionRequestChange,
  PERMISSION_REQUEST_KINDS,
} from "./permission-requests.js";

describe("pool-assign permission request (cross-payer confirm card)", () => {
  const validRaw = {
    kind: "pool-assign",
    poolId: "client-x",
    poolName: "Client X",
    payerSummary: "Client X (client-x)",
    targetKind: "session",
    targetId: "agent:main:aa:chat-1",
    coversChildren: true,
    projectId: "proj-studio",
    projectName: "Studio",
  };

  it("is registered in PERMISSION_REQUEST_KINDS and validates cleanly", () => {
    expect(PERMISSION_REQUEST_KINDS).toContain("pool-assign");
    const norm = normalizePermissionRequestChange(validRaw);
    expect(norm.ok).toBe(true);
    if (!norm.ok) {
      return;
    }
    expect(norm.change).toEqual(validRaw);
    const asked = describePermissionChangeAsked(norm.change);
    expect(asked).toContain("Client X");
    expect(asked).toContain("paid by Client X (client-x)");
    expect(asked).toContain("project Studio's allowed pools");
    expect(asked).toContain("this task and its children");

    const approved = describePermissionRequestOutcome(
      { requester: "Main", target: "Main", self: true },
      norm.change,
      "approved",
    );
    expect(approved).toContain("Client X");
    expect(approved).toContain("this task and its children");
  });

  it("rejects malformed poolId, missing payerSummary, or non-boolean coversChildren", () => {
    expect(normalizePermissionRequestChange({ ...validRaw, poolId: "BAD SPACE" }).ok).toBe(false);
    expect(normalizePermissionRequestChange({ ...validRaw, payerSummary: "" }).ok).toBe(false);
    expect(normalizePermissionRequestChange({ ...validRaw, coversChildren: "yes" }).ok).toBe(false);
  });

  it("applies approved assignment and fails stale if pool was deleted or renamed", async () => {
    const writeSessionPool = vi.fn(async () => {});
    const writeAgentPool = vi.fn();
    const livePool: AccountPool = {
      id: "client-x",
      name: "Client X",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
    };

    const norm = normalizePermissionRequestChange(validRaw);
    if (!norm.ok || norm.change.kind !== "pool-assign") {
      throw new Error("expected valid pool-assign");
    }

    await applyPoolAssignRequest(norm.change, {
      readPool: () => livePool,
      writeSessionPool,
      writeAgentPool,
    });
    expect(writeSessionPool).toHaveBeenCalledWith("agent:main:aa:chat-1", "client-x", true);
    expect(writeAgentPool).not.toHaveBeenCalled();

    // coversChildren: false ("this chat/task only") is persisted onto the session entry (P1-4).
    await applyPoolAssignRequest(
      { ...norm.change, coversChildren: false },
      { readPool: () => livePool, writeSessionPool, writeAgentPool },
    );
    expect(writeSessionPool).toHaveBeenLastCalledWith("agent:main:aa:chat-1", "client-x", false);

    // Deleted pool -> stale error, nothing written.
    await expect(
      applyPoolAssignRequest(norm.change, {
        readPool: () => undefined,
        writeSessionPool,
        writeAgentPool,
      }),
    ).rejects.toBeInstanceOf(PermissionRequestStaleError);

    // Renamed pool -> stale error, nothing written.
    await expect(
      applyPoolAssignRequest(norm.change, {
        readPool: () => ({ ...livePool, name: "Different Company" }),
        writeSessionPool,
        writeAgentPool,
      }),
    ).rejects.toBeInstanceOf(PermissionRequestStaleError);
  });

  it("validates, describes, and applies targetKind='project' with stale checks", async () => {
    const projectRaw = {
      kind: "pool-assign",
      poolId: "g1",
      poolName: "G1",
      payerSummary: "G1 (g1)",
      targetKind: "project",
      targetId: "proj-local-one",
      coversChildren: true,
      projectId: "proj-local-one",
      projectName: "Example Org",
      defaultPoolId: "g1",
      allowedPools: ["g1"],
      allowedPoolNames: { g1: "G1" },
      allowedPoolPayers: { g1: "G1 (g1)" },
      previousAllowedPools: ["default"],
    };

    const norm = normalizePermissionRequestChange(projectRaw);
    expect(norm.ok).toBe(true);
    if (!norm.ok || norm.change.kind !== "pool-assign") {
      throw new Error("expected valid project pool-assign");
    }
    expect(norm.change).toEqual(projectRaw);

    const asked = describePermissionChangeAsked(norm.change);
    expect(asked).toContain("Example Org");
    expect(asked).toContain("G1");
    expect(asked).toContain("paid by G1 (g1)");
    expect(asked).toContain("from default to G1 (paid by G1 (g1))");
    expect(asked).not.toContain("restrict");

    const approved = describePermissionRequestOutcome(
      { requester: "Main", target: "Main", self: true },
      norm.change,
      "approved",
    );
    expect(approved).toContain("Example Org");
    expect(approved).toContain("G1");

    // Reject project pool-assign with neither defaultPoolId nor allowedPools.
    expect(
      normalizePermissionRequestChange({
        ...projectRaw,
        defaultPoolId: undefined,
        allowedPools: undefined,
      }).ok,
    ).toBe(false);

    const g1Pool: AccountPool = {
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: ["anthropic:g1"],
      strategy: { kind: "inherit" },
    };
    const assignProjectPools = vi.fn(() => ({ ok: true as const }));
    await applyPoolAssignRequest(norm.change, {
      readPool: (id) => (id === "g1" ? g1Pool : undefined),
      getProject: (id) => (id === "proj-local-one" ? { id, name: "Example Org" } : null),
      assignProjectPools,
    });
    expect(assignProjectPools).toHaveBeenCalledWith({
      projectId: "proj-local-one",
      defaultPoolId: "g1",
      allowedPools: ["g1"],
    });

    // Missing project -> stale error, nothing written.
    assignProjectPools.mockClear();
    await expect(
      applyPoolAssignRequest(norm.change, {
        readPool: (id) => (id === "g1" ? g1Pool : undefined),
        getProject: () => null,
        assignProjectPools,
      }),
    ).rejects.toBeInstanceOf(PermissionRequestStaleError);
    expect(assignProjectPools).not.toHaveBeenCalled();

    // Renamed allowed pool -> stale error, nothing written.
    await expect(
      applyPoolAssignRequest(norm.change, {
        readPool: (id) => (id === "g1" ? { ...g1Pool, name: "Other Co" } : undefined),
        getProject: (id) => (id === "proj-local-one" ? { id, name: "Example Org" } : null),
        assignProjectPools,
      }),
    ).rejects.toBeInstanceOf(PermissionRequestStaleError);
    expect(assignProjectPools).not.toHaveBeenCalled();
  });

  it("names every pool's own payer on mixed-payer lists, avoids 'restrict' on widening, and warns on Default Project (P2 / P3)", () => {
    // Mixed-payer allowedPools only (no defaultPoolId).
    const allowedOnly = normalizePermissionRequestChange({
      kind: "pool-assign",
      poolId: "studio",
      poolName: "Studio Pool",
      payerSummary: "Studio Pool (studio)",
      targetKind: "project",
      targetId: "proj-local-one",
      coversChildren: true,
      projectId: "proj-local-one",
      projectName: "Example Org",
      allowedPools: ["studio", "g1"],
      allowedPoolNames: { studio: "Studio Pool", g1: "G1" },
      allowedPoolPayers: { studio: "Studio Pool (studio)", g1: "G1 (g1)" },
      previousAllowedPools: ["default"],
    });
    expect(allowedOnly.ok).toBe(true);
    if (!allowedOnly.ok) {
      return;
    }
    const allowedOnlyText = describePermissionChangeAsked(allowedOnly.change);
    expect(allowedOnlyText).toContain("Studio Pool (paid by Studio Pool (studio))");
    expect(allowedOnlyText).toContain("G1 (paid by G1 (g1))");
    expect(allowedOnlyText).toContain("from default to");
    expect(allowedOnlyText).not.toContain("restrict");

    // Widening default + allowed pools from default -> [g1, studio].
    const widening = normalizePermissionRequestChange({
      kind: "pool-assign",
      poolId: "g1",
      poolName: "G1",
      payerSummary: "G1 (g1)",
      targetKind: "project",
      targetId: "proj-local-one",
      coversChildren: true,
      projectId: "proj-local-one",
      projectName: "Example Org",
      defaultPoolId: "g1",
      allowedPools: ["g1", "studio"],
      allowedPoolNames: { g1: "G1", studio: "Studio Pool" },
      allowedPoolPayers: { g1: "G1 (g1)", studio: "Studio Pool (studio)" },
      previousAllowedPools: ["default"],
    });
    expect(widening.ok).toBe(true);
    if (!widening.ok) {
      return;
    }
    const wideningText = describePermissionChangeAsked(widening.change);
    expect(wideningText).toContain("G1 (paid by G1 (g1))");
    expect(wideningText).toContain("Studio Pool (paid by Studio Pool (studio))");
    expect(wideningText).toContain("change allowed pools from default to");
    expect(wideningText).not.toContain("restrict");

    // Default Project warns that it affects every chat with no project.
    const defaultProj = normalizePermissionRequestChange({
      kind: "pool-assign",
      poolId: "g1",
      poolName: "G1",
      payerSummary: "G1 (g1)",
      targetKind: "project",
      targetId: "00000000-0000-0000-0000-000000000000",
      coversChildren: true,
      projectId: "00000000-0000-0000-0000-000000000000",
      projectName: "Default Project",
      defaultPoolId: "g1",
      allowedPools: ["g1"],
      allowedPoolNames: { g1: "G1" },
      allowedPoolPayers: { g1: "G1 (g1)" },
      previousAllowedPools: ["default"],
    });
    expect(defaultProj.ok).toBe(true);
    if (!defaultProj.ok) {
      return;
    }
    expect(describePermissionChangeAsked(defaultProj.change)).toContain("applies to every chat with no project");
  });

  it("normalizes and describes placement pool-assign requests", () => {
    const fill = normalizePermissionRequestChange({
      kind: "pool-assign",
      poolId: "g1",
      poolName: "G1",
      payerSummary: "G1 (g1)",
      targetKind: "placement",
      targetId: "g1",
      coversChildren: true,
      placement: "fill",
    });
    expect(fill.ok).toBe(true);
    if (!fill.ok) {
      return;
    }
    expect(describePermissionChangeAsked(fill.change)).toContain("set account placement for account pool G1");
    expect(describePermissionChangeAsked(fill.change)).toContain("to fill");

    const reset = normalizePermissionRequestChange({
      kind: "pool-assign",
      poolId: "g1",
      poolName: "G1",
      payerSummary: "G1 (g1)",
      targetKind: "placement",
      targetId: "g1",
      coversChildren: true,
      placement: null,
    });
    expect(reset.ok).toBe(true);
    if (!reset.ok) {
      return;
    }
    expect(describePermissionChangeAsked(reset.change)).toContain("inherit the install setting");

    expect(
      normalizePermissionRequestChange({
        kind: "pool-assign",
        poolId: "g1",
        poolName: "G1",
        payerSummary: "G1 (g1)",
        targetKind: "placement",
        targetId: "other",
        coversChildren: true,
        placement: "fill",
      }).ok,
    ).toBe(false);

    expect(
      normalizePermissionRequestChange({
        kind: "pool-assign",
        poolId: "g1",
        poolName: "G1",
        payerSummary: "G1 (g1)",
        targetKind: "placement",
        targetId: "g1",
        coversChildren: true,
        placement: "bogus",
      }).ok,
    ).toBe(false);
  });

  it("normalizes, describes and applies a placement-stop request (the install's stop, D-1217)", async () => {
    const stopRaw = {
      kind: "pool-assign",
      poolId: "default",
      poolName: "Every account pool",
      payerSummary: "each account's own payer, as now",
      targetKind: "placement-stop",
      targetId: "install",
      coversChildren: true,
    };
    const zero = normalizePermissionRequestChange({ ...stopRaw, stopPercentLeft: 0 });
    expect(zero).toMatchObject({ ok: true, change: { targetKind: "placement-stop", stopPercentLeft: 0 } });
    if (!zero.ok) {
      return;
    }
    expect(describePermissionChangeAsked(zero.change)).toBe("use accounts until 0% is left (default 3%)");
    expect(
      describePermissionRequestOutcome({ requester: "Nova", target: "Nova", self: true }, zero.change, "approved"),
    ).toBe("The operator approved the request to use accounts until 0% is left (default 3%). Continue the task.");
    const cleared = normalizePermissionRequestChange({ ...stopRaw, stopPercentLeft: null });
    expect(cleared).toMatchObject({ ok: true, change: { stopPercentLeft: null } });
    if (cleared.ok) {
      expect(describePermissionChangeAsked(cleared.change)).toBe("use accounts until 3% is left (default 3%)");
    }

    // Out of bounds, not a whole number, missing, or aimed at a pool or target other than the install's: refused.
    for (const stopPercentLeft of [51, -1, 2.5, "3", undefined]) {
      expect(normalizePermissionRequestChange({ ...stopRaw, stopPercentLeft }).ok, String(stopPercentLeft)).toBe(false);
    }
    expect(normalizePermissionRequestChange({ ...stopRaw, poolId: "g1", stopPercentLeft: 0 }).ok).toBe(false);
    expect(normalizePermissionRequestChange({ ...stopRaw, targetId: "g1", stopPercentLeft: 0 }).ok).toBe(false);

    // Approve writes the stop through the given writer, and no pool.
    const writePlacementStop = vi.fn(async (_value: number | null) => {});
    const writePool = vi.fn();
    if (zero.change.kind !== "pool-assign") {
      throw new Error("not a pool-assign change");
    }
    await applyPoolAssignRequest(zero.change, { writePlacementStop, writePool });
    expect(writePlacementStop).toHaveBeenCalledWith(0);
    expect(writePool).not.toHaveBeenCalled();
  });

  it("validates, describes, and applies targetKind='spawn' as a one-shot spawn grant without writing the parent session", async () => {
    const spawnRaw = {
      kind: "pool-assign",
      poolId: "codex-pool",
      poolName: "Codex Pool",
      payerSummary: "Codex Pool (codex-pool)",
      targetKind: "spawn",
      targetId: "agent:main:aa:1ce1465d-4afe-4501-a631-56dca4534db7",
      coversChildren: true,
      projectId: "74e50146-376f-4e1b-85ac-f39107890966",
      projectName: "Example Org",
    };

    const norm = normalizePermissionRequestChange(spawnRaw);
    expect(norm.ok).toBe(true);
    if (!norm.ok || norm.change.kind !== "pool-assign") {
      throw new Error("expected valid spawn pool-assign");
    }
    expect(norm.change).toEqual(spawnRaw);

    const asked = describePermissionChangeAsked(norm.change);
    expect(asked).toContain("start a teammate on account pool Codex Pool");
    expect(asked).toContain("paid by Codex Pool (codex-pool)");
    expect(asked).toContain("project Example Org's allowed pools");
    expect(asked).toContain("the new teammate session and its children (this chat stays as it is)");

    const approved = describePermissionRequestOutcome(
      { requester: "Main", target: "Main", self: true },
      norm.change,
      "approved",
    );
    expect(approved).toContain("starting a teammate on account pool Codex Pool");
    expect(approved).toContain("the new teammate session and its children (this chat stays as it is)");

    const writeSessionPool = vi.fn(async () => {});
    const writeAgentPool = vi.fn();
    const grantPoolSpawn = vi.fn();
    const codexPool: AccountPool = {
      id: "codex-pool",
      name: "Codex Pool",
      isDefault: false,
      accountOrder: ["openai-codex:via:cliproxy:a6"],
      strategy: { kind: "inherit" },
    };

    await applyPoolAssignRequest(norm.change, {
      readPool: (id) => (id === "codex-pool" ? codexPool : undefined),
      writeSessionPool,
      writeAgentPool,
      grantPoolSpawn,
      now: () => 1_000_000,
    });

    expect(writeSessionPool).not.toHaveBeenCalled();
    expect(writeAgentPool).not.toHaveBeenCalled();
    expect(grantPoolSpawn).toHaveBeenCalledTimes(1);
    expect(grantPoolSpawn).toHaveBeenCalledWith({
      parentSessionKey: "agent:main:aa:1ce1465d-4afe-4501-a631-56dca4534db7",
      poolId: "codex-pool",
      projectId: "74e50146-376f-4e1b-85ac-f39107890966",
      coversChildren: true,
      expiresAt: 1_000_000 + 30 * 60 * 1000,
    });

    // Deleted or renamed pool fails stale and writes no grant.
    grantPoolSpawn.mockClear();
    await expect(
      applyPoolAssignRequest(norm.change, {
        readPool: () => undefined,
        writeSessionPool,
        grantPoolSpawn,
      }),
    ).rejects.toBeInstanceOf(PermissionRequestStaleError);
    expect(grantPoolSpawn).not.toHaveBeenCalled();
  });

  it("normalizes, describes, and applies harness-sign-ins and allowed-harnesses pool-assign requests", async () => {
    const signInRaw = {
      kind: "pool-assign",
      poolId: "g1",
      poolName: "G1",
      payerSummary: "G1 (g1)",
      targetKind: "harness-sign-ins",
      targetId: "g1",
      coversChildren: true,
      harnessSignInRefs: ["google-antigravity:node-wsl-01~agy2-home", "google-antigravity:node-wsl-01~agy2-home"],
    };
    const signInNorm = normalizePermissionRequestChange(signInRaw);
    expect(signInNorm).toMatchObject({
      ok: true,
      change: {
        targetKind: "harness-sign-ins",
        harnessSignInRefs: ["google-antigravity:node-wsl-01~agy2-home"],
      },
    });
    if (signInNorm.ok) {
      const askedText = describePermissionChangeAsked(signInNorm.change);
      expect(askedText).toContain("add harness sign-in reference");
      expect(askedText).toContain("agy2-home");
      expect(
        describePermissionRequestOutcome(
          { requester: "Main", target: "Main", self: true },
          signInNorm.change,
          "denied",
        ),
      ).toContain("Nothing changed");
    }

    // Clear sign-ins normalizes empty array to null and mentions machines stay signed in.
    const clearSignIns = normalizePermissionRequestChange({
      ...signInRaw,
      previousHarnessSignInRefs: ["google-antigravity:node-wsl-01~agy2-home"],
      harnessSignInRefs: [],
    });
    expect(clearSignIns).toMatchObject({ ok: true, change: { harnessSignInRefs: null } });
    if (clearSignIns.ok) {
      const clearText = describePermissionChangeAsked(clearSignIns.change);
      expect(clearText).toContain("remove harness sign-in reference");
      expect(clearText).toContain("machines stay signed in");
    }

    // Invalid sign-in refs or mismatched targetId are refused.
    expect(normalizePermissionRequestChange({ ...signInRaw, targetId: "other" }).ok).toBe(false);
    expect(normalizePermissionRequestChange({ ...signInRaw, harnessSignInRefs: ["anthropic:work"] }).ok).toBe(false);
    expect(
      normalizePermissionRequestChange({
        ...signInRaw,
        harnessSignInRefs: [{ provider: "google-antigravity", nodeId: "node-1", token: "secret" }],
      }).ok,
    ).toBe(false);

    const allowedRaw = {
      kind: "pool-assign",
      poolId: "g1",
      poolName: "G1",
      payerSummary: "G1 (g1)",
      targetKind: "allowed-harnesses",
      targetId: "g1",
      coversChildren: true,
      allowedHarnesses: ["arc", "claude", "claude"],
    };
    const allowedNorm = normalizePermissionRequestChange(allowedRaw);
    expect(allowedNorm).toMatchObject({
      ok: true,
      change: {
        targetKind: "allowed-harnesses",
        allowedHarnesses: ["arc", "claude"],
      },
    });
    if (allowedNorm.ok) {
      expect(describePermissionChangeAsked(allowedNorm.change)).toContain("narrow which harnesses");
      expect(describePermissionChangeAsked(allowedNorm.change)).toContain("all compatible");
    }
    const resetAllowed = normalizePermissionRequestChange({
      ...allowedRaw,
      previousAllowedHarnesses: ["arc", "claude"],
      allowedHarnesses: null,
    });
    expect(resetAllowed).toMatchObject({ ok: true, change: { allowedHarnesses: null } });
    if (resetAllowed.ok) {
      expect(describePermissionChangeAsked(resetAllowed.change)).toContain("widen which harnesses");
      expect(describePermissionChangeAsked(resetAllowed.change)).toContain("all compatible");
    }

    // Empty array, unknown harness id, or mismatched targetId are refused.
    expect(normalizePermissionRequestChange({ ...allowedRaw, allowedHarnesses: [] }).ok).toBe(false);
    expect(normalizePermissionRequestChange({ ...allowedRaw, allowedHarnesses: ["bogus"] }).ok).toBe(false);
    expect(normalizePermissionRequestChange({ ...allowedRaw, targetId: "other" }).ok).toBe(false);

    // Apply writes through writePool, and stale/renamed pool refuses with PermissionRequestStaleError.
    const livePool = {
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: ["anthropic:a"],
      strategy: { kind: "inherit" as const },
    };
    const writePool = vi.fn((pool) => pool);
    if (signInNorm.ok && signInNorm.change.kind === "pool-assign") {
      await applyPoolAssignRequest(signInNorm.change, {
        readPool: (id) => (id === "g1" ? livePool : undefined),
        writePool,
      });
      expect(writePool).toHaveBeenLastCalledWith(
        expect.objectContaining({ harnessSignInRefs: ["google-antigravity:node-wsl-01~agy2-home"] }),
      );
    }
    if (allowedNorm.ok && allowedNorm.change.kind === "pool-assign") {
      await applyPoolAssignRequest(allowedNorm.change, {
        readPool: (id) => (id === "g1" ? livePool : undefined),
        writePool,
      });
      expect(writePool).toHaveBeenLastCalledWith(expect.objectContaining({ allowedHarnesses: ["arc", "claude"] }));

      writePool.mockClear();
      await expect(
        applyPoolAssignRequest(allowedNorm.change, {
          readPool: () => ({ ...livePool, name: "Renamed" }),
          writePool,
        }),
      ).rejects.toBeInstanceOf(PermissionRequestStaleError);
      expect(writePool).not.toHaveBeenCalled();
    }
  });

  it("refuses stale harness-sign-ins and allowed-harnesses approvals (including Default Pool) and writes nothing", async () => {
    const refA = "google-antigravity:node-wsl-01~home-a";
    const refB = "google-antigravity:node-wsl-01~home-b";

    // 1. Named pool: card asked to go from [A] -> [A, B], then A was removed elsewhere -> stale, writes nothing.
    const signInCard = normalizePermissionRequestChange({
      kind: "pool-assign",
      poolId: "g1",
      poolName: "G1",
      payerSummary: "G1 (g1)",
      targetKind: "harness-sign-ins",
      targetId: "g1",
      coversChildren: true,
      previousHarnessSignInRefs: [refA],
      harnessSignInRefs: [refA, refB],
    });
    expect(signInCard).toMatchObject({
      ok: true,
      change: {
        previousHarnessSignInRefs: [refA],
        harnessSignInRefs: [refA, refB],
      },
    });
    if (!signInCard.ok || signInCard.change.kind !== "pool-assign") {
      throw new Error("expected valid sign-in card");
    }

    const g1Unchanged: AccountPool = {
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: ["anthropic:a"],
      strategy: { kind: "inherit" },
      harnessSignInRefs: [refA],
    };
    const writePool = vi.fn((pool) => pool);

    // Stale (A was removed elsewhere -> live has no refs): refuses and writes nothing.
    await expect(
      applyPoolAssignRequest(signInCard.change, {
        readPool: () => ({ ...g1Unchanged, harnessSignInRefs: undefined }),
        writePool,
      }),
    ).rejects.toThrow(/this pool changed since it was asked, ask again/i);
    await expect(
      applyPoolAssignRequest(signInCard.change, {
        readPool: () => ({ ...g1Unchanged, harnessSignInRefs: undefined }),
        writePool,
      }),
    ).rejects.toBeInstanceOf(PermissionRequestStaleError);
    expect(writePool).not.toHaveBeenCalled();

    // Unchanged pool still applies.
    await applyPoolAssignRequest(signInCard.change, {
      readPool: () => g1Unchanged,
      writePool,
    });
    expect(writePool).toHaveBeenCalledTimes(1);
    expect(writePool).toHaveBeenLastCalledWith(expect.objectContaining({ harnessSignInRefs: [refA, refB] }));

    // 2. Named pool allowedHarnesses: card asked to go from ["arc"] -> ["arc", "claude"], then changed to null elsewhere.
    const allowedCard = normalizePermissionRequestChange({
      kind: "pool-assign",
      poolId: "g1",
      poolName: "G1",
      payerSummary: "G1 (g1)",
      targetKind: "allowed-harnesses",
      targetId: "g1",
      coversChildren: true,
      previousAllowedHarnesses: ["arc"],
      allowedHarnesses: ["arc", "claude"],
    });
    expect(allowedCard).toMatchObject({
      ok: true,
      change: {
        previousAllowedHarnesses: ["arc"],
        allowedHarnesses: ["arc", "claude"],
      },
    });
    if (!allowedCard.ok || allowedCard.change.kind !== "pool-assign") {
      throw new Error("expected valid allowed-harnesses card");
    }

    writePool.mockClear();
    await expect(
      applyPoolAssignRequest(allowedCard.change, {
        readPool: () => ({ ...g1Unchanged, allowedHarnesses: undefined }),
        writePool,
      }),
    ).rejects.toThrow(/this pool changed since it was asked, ask again/i);
    expect(writePool).not.toHaveBeenCalled();

    await applyPoolAssignRequest(allowedCard.change, {
      readPool: () => ({ ...g1Unchanged, allowedHarnesses: ["arc"] }),
      writePool,
    });
    expect(writePool).toHaveBeenCalledTimes(1);
    expect(writePool).toHaveBeenLastCalledWith(expect.objectContaining({ allowedHarnesses: ["arc", "claude"] }));

    // 3. Default Pool: stale sign-ins and stale allowed-harnesses both refuse and write nothing; unchanged applies.
    const defaultSignInCard = normalizePermissionRequestChange({
      kind: "pool-assign",
      poolId: "default",
      poolName: "Default Pool",
      payerSummary: "Default Pool (instance default accounts)",
      targetKind: "harness-sign-ins",
      targetId: "default",
      coversChildren: true,
      previousHarnessSignInRefs: null,
      harnessSignInRefs: [refA],
    });
    const defaultAllowedCard = normalizePermissionRequestChange({
      kind: "pool-assign",
      poolId: "default",
      poolName: "Default Pool",
      payerSummary: "Default Pool (instance default accounts)",
      targetKind: "allowed-harnesses",
      targetId: "default",
      coversChildren: true,
      previousAllowedHarnesses: null,
      allowedHarnesses: ["arc", "antigravity"],
    });
    if (
      !defaultSignInCard.ok ||
      defaultSignInCard.change.kind !== "pool-assign" ||
      !defaultAllowedCard.ok ||
      defaultAllowedCard.change.kind !== "pool-assign"
    ) {
      throw new Error("expected valid default pool cards");
    }

    const defaultLiveChanged: AccountPool = {
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: [],
      strategy: { kind: "inherit" },
      harnessSignInRefs: [refB],
      allowedHarnesses: ["claude"],
    };

    writePool.mockClear();
    await expect(
      applyPoolAssignRequest(defaultSignInCard.change, {
        readPool: () => defaultLiveChanged,
        writePool,
      }),
    ).rejects.toThrow(/this pool changed since it was asked, ask again/i);
    await expect(
      applyPoolAssignRequest(defaultAllowedCard.change, {
        readPool: () => defaultLiveChanged,
        writePool,
      }),
    ).rejects.toThrow(/this pool changed since it was asked, ask again/i);
    expect(writePool).not.toHaveBeenCalled();

    // Unchanged Default Pool (even unseeded: readPool returns undefined -> live is null) still applies.
    await applyPoolAssignRequest(defaultSignInCard.change, {
      readPool: () => undefined,
      writePool,
    });
    expect(writePool).toHaveBeenCalledTimes(1);
    expect(writePool).toHaveBeenLastCalledWith(expect.objectContaining({ id: "default", harnessSignInRefs: [refA] }));
  });

  it("describes added/removed sign-ins with computer, home, account, other pools, project usage, and cross-project warnings", () => {
    const refA = "google-antigravity:node-wsl-01~agy2-home";
    const refB = "google-antigravity:node-win-01";
    const base = {
      kind: "pool-assign" as const,
      poolId: "g1",
      poolName: "G1",
      payerSummary: "G1 (g1)",
      targetKind: "harness-sign-ins" as const,
      targetId: "g1",
      coversChildren: true,
    };

    // 1. Adding a sign-in used by agents in another project + already in another pool, while removing an old ref.
    const crossProject = normalizePermissionRequestChange({
      ...base,
      previousHarnessSignInRefs: [refB],
      harnessSignInRefs: [refA],
      addedHarnessSignIns: [
        {
          profileId: refA,
          displayName: "Work AGY",
          harnessName: "Antigravity CLI",
          computerName: "workstation-wsl",
          home: "agy2-home",
          account: "dev2@example.com",
          otherPools: ["Studio Pool (paid by Studio Pool (studio))"],
          usedByProjects: ["Project Beta"],
          otherProjectsWarning: ["Project Beta"],
        },
      ],
      removedHarnessSignInLabels: {
        [refB]: "Antigravity CLI on workstation-win, default home",
      },
    });
    expect(crossProject.ok).toBe(true);
    if (!crossProject.ok) {
      return;
    }
    const crossText = describePermissionChangeAsked(crossProject.change);
    expect(crossText).toContain("Work AGY");
    expect(crossText).toContain("Antigravity CLI");
    expect(crossText).toContain("workstation-wsl");
    expect(crossText).toContain("agy2-home");
    expect(crossText).toContain("dev2@example.com");
    expect(crossText).toContain("Studio Pool (paid by Studio Pool (studio))");
    expect(crossText).toContain("used by agents in: Project Beta");
    expect(crossText).toContain("used by agents in another project: Project Beta");
    expect(crossText).toContain("remove");
    expect(crossText).toContain("machines stay signed in");
    expect(crossText.toLowerCase()).not.toContain("owner");
    expect(crossText.toLowerCase()).not.toContain("belongs to");

    // 2. Adding a sign-in used only in the pool's own project names that project without the warning.
    const ownProject = normalizePermissionRequestChange({
      ...base,
      previousHarnessSignInRefs: null,
      harnessSignInRefs: [refB],
      addedHarnessSignIns: [
        {
          profileId: refB,
          harnessName: "Antigravity CLI",
          computerName: "workstation-win",
          account: "dev1@example.com",
          usedByProjects: ["Project Alpha"],
        },
      ],
    });
    expect(ownProject.ok).toBe(true);
    if (!ownProject.ok) {
      return;
    }
    const ownText = describePermissionChangeAsked(ownProject.change);
    expect(ownText).toContain("default home");
    expect(ownText).toContain("dev1@example.com");
    expect(ownText).toContain("used by agents in: Project Alpha");
    expect(ownText).not.toContain("another project");
    expect(ownText.toLowerCase()).not.toContain("owner");

    // 3. Adding a sign-in that no agent uses yet says so and still names computer, home, and account.
    const unusedSignIn = normalizePermissionRequestChange({
      ...base,
      previousHarnessSignInRefs: null,
      harnessSignInRefs: [refB],
      addedHarnessSignIns: [
        {
          profileId: refB,
          harnessName: "Antigravity CLI",
          computerName: "workstation-win",
          account: "idle@example.com",
        },
      ],
    });
    expect(unusedSignIn.ok).toBe(true);
    if (!unusedSignIn.ok) {
      return;
    }
    const unusedText = describePermissionChangeAsked(unusedSignIn.change);
    expect(unusedText).toContain("workstation-win");
    expect(unusedText).toContain("default home");
    expect(unusedText).toContain("idle@example.com");
    expect(unusedText).toContain("no agent uses this sign-in yet");
    expect(unusedText).not.toContain("another project");

    // 4. Pool serving no project states both facts and NEVER says "another".
    const unattachedPool = normalizePermissionRequestChange({
      ...base,
      previousHarnessSignInRefs: null,
      harnessSignInRefs: [refA],
      poolServesNoProject: true,
      addedHarnessSignIns: [
        {
          profileId: refA,
          harnessName: "Antigravity CLI",
          computerName: "workstation-wsl",
          home: "agy2-home",
          usedByProjects: ["Project Beta"],
        },
      ],
    });
    expect(unattachedPool.ok).toBe(true);
    if (!unattachedPool.ok) {
      return;
    }
    const unattachedText = describePermissionChangeAsked(unattachedPool.change);
    expect(unattachedText).toContain("this pool is not any project's pool");
    expect(unattachedText).toContain("used by agents in: Project Beta");
    expect(unattachedText.toLowerCase()).not.toContain("another");

    // 5. Long lists (>5) are capped at 5 + "and N more", and control chars / newlines in display fields are rejected.
    const longLists = normalizePermissionRequestChange({
      ...base,
      previousHarnessSignInRefs: null,
      harnessSignInRefs: [refA],
      addedHarnessSignIns: [
        {
          profileId: refA,
          harnessName: "Antigravity CLI",
          computerName: "workstation-wsl",
          usedByProjects: ["P1", "P2", "P3", "P4", "P5", "P6", "P7"],
        },
      ],
    });
    expect(longLists.ok).toBe(true);
    if (longLists.ok) {
      const longText = describePermissionChangeAsked(longLists.change);
      expect(longText).toContain("P1, P2, P3, P4, P5 and 2 more");
      expect(longText).not.toContain("P6");
    }
    expect(
      normalizePermissionRequestChange({
        ...base,
        previousHarnessSignInRefs: null,
        harnessSignInRefs: [refA],
        addedHarnessSignIns: [
          {
            profileId: refA,
            displayName: "Bad\nLine",
            harnessName: "Antigravity CLI",
            computerName: "workstation-wsl",
          },
        ],
      }).ok,
    ).toBe(false);
  });

  it("describes allowed-harnesses changes with widen vs narrow wording and names 'all compatible'", () => {
    const base = {
      kind: "pool-assign" as const,
      poolId: "g1",
      poolName: "G1",
      payerSummary: "G1 (g1)",
      targetKind: "allowed-harnesses" as const,
      targetId: "g1",
      coversChildren: true,
    };

    // Narrow from all compatible -> [arc, claude].
    const narrowFromAll = normalizePermissionRequestChange({
      ...base,
      previousAllowedHarnesses: null,
      allowedHarnesses: ["arc", "claude"],
    });
    expect(narrowFromAll.ok).toBe(true);
    if (narrowFromAll.ok) {
      const text = describePermissionChangeAsked(narrowFromAll.change);
      expect(text).toContain("narrow");
      expect(text).toContain("all compatible");
      expect(text).toContain("arc and claude");
    }

    // Widen from [arc] -> [arc, claude]: must say widen, NEVER restrict.
    const widenList = normalizePermissionRequestChange({
      ...base,
      previousAllowedHarnesses: ["arc"],
      allowedHarnesses: ["arc", "claude"],
    });
    expect(widenList.ok).toBe(true);
    if (widenList.ok) {
      const text = describePermissionChangeAsked(widenList.change);
      expect(text).toContain("widen");
      expect(text.toLowerCase()).not.toContain("restrict");
    }

    // Widen from [arc, claude] -> null (all compatible): must say widen and "all compatible", NEVER restrict.
    const widenToAll = normalizePermissionRequestChange({
      ...base,
      previousAllowedHarnesses: ["arc", "claude"],
      allowedHarnesses: null,
    });
    expect(widenToAll.ok).toBe(true);
    if (widenToAll.ok) {
      const text = describePermissionChangeAsked(widenToAll.change);
      expect(text).toContain("widen");
      expect(text).toContain("all compatible");
      expect(text.toLowerCase()).not.toContain("restrict");
    }

    // Narrow from [arc, claude] -> [arc]: must say narrow and mention removing claude.
    const narrowList = normalizePermissionRequestChange({
      ...base,
      previousAllowedHarnesses: ["arc", "claude"],
      allowedHarnesses: ["arc"],
    });
    expect(narrowList.ok).toBe(true);
    if (narrowList.ok) {
      const text = describePermissionChangeAsked(narrowList.change);
      expect(text).toContain("narrow");
      expect(text).toContain("claude");
    }

    // Invalid stored value (none allowed) -> all compatible: must say widening from none allowed (invalid stored value) to all compatible.
    const widenFromInvalidToAll = normalizePermissionRequestChange({
      ...base,
      previousAllowedHarnessesInvalid: true,
      allowedHarnesses: null,
    });
    expect(widenFromInvalidToAll.ok).toBe(true);
    if (widenFromInvalidToAll.ok) {
      const text = describePermissionChangeAsked(widenFromInvalidToAll.change);
      expect(text).toBe(
        "widen which harnesses account pool G1 (paid by G1 (g1)) may run on from none allowed (invalid stored value) to all compatible",
      );
      expect(text.toLowerCase()).not.toContain("repair");
    }

    // Invalid stored value (none allowed) -> specific list: also widens from none allowed (invalid stored value).
    const widenFromInvalidToList = normalizePermissionRequestChange({
      ...base,
      previousAllowedHarnessesInvalid: true,
      allowedHarnesses: ["arc", "claude"],
    });
    expect(widenFromInvalidToList.ok).toBe(true);
    if (widenFromInvalidToList.ok) {
      const text = describePermissionChangeAsked(widenFromInvalidToList.change);
      expect(text).toBe(
        "widen which harnesses account pool G1 (paid by G1 (g1)) may run on from none allowed (invalid stored value) to arc and claude",
      );
      expect(text.toLowerCase()).not.toContain("repair");
    }
  });
});
