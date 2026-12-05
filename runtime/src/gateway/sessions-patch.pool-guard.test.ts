import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeAccountPool } from "../agents/routing/pools-store.js";
import { setRoutingDbPathForTests } from "../agents/routing/store.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";

const projectWorld = vi.hoisted(() => ({
  projectBySession: new Map<string, string>(),
  projects: new Map<string, { id: string; name: string; allowedPools?: string[]; defaultPoolId?: string }>(),
}));

vi.mock("../projects/store.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../projects/store.js")>();
  return {
    ...real,
    getSessionProjectId: (sessionKey: string) => projectWorld.projectBySession.get(sessionKey) ?? null,
    getProject: (id: string) => projectWorld.projects.get(id) ?? null,
  };
});

const { applySessionsPatchToStore } = await import("./sessions-patch.js");

const EMPTY_CFG = {} as PlayerOneConfig;
const SESSION = "agent:main:web:chat-1";
const CHILD = "agent:main:subagent:child-1";

describe("sessions-patch cross-payer pool guard (defense in depth)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sessions-patch-pool-guard-"));
    setRoutingDbPathForTests(path.join(tmpDir, "routing.db"));
    writeAccountPool({
      id: "studio",
      name: "Studio Pool",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "client-b",
      name: "Client B",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
    projectWorld.projectBySession.clear();
    projectWorld.projects.clear();
    projectWorld.projects.set("proj-studio", {
      id: "proj-studio",
      name: "Studio Project",
      allowedPools: ["studio"],
      defaultPoolId: "studio",
    });
    projectWorld.projectBySession.set(SESSION, "proj-studio");
  });

  afterEach(() => {
    setRoutingDbPathForTests(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("allows an agent to assign a pool inside project.allowedPools", async () => {
    const store: Record<string, SessionEntry> = {
      [SESSION]: { sessionId: "s-1", updatedAt: 1 } as SessionEntry,
    };
    const result = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: SESSION,
      patch: { key: SESSION, poolId: "studio", initiatedBy: "agent" },
    });
    expect(result.ok).toBe(true);
    expect(store[SESSION]?.poolId).toBe("studio");
    expect(store[SESSION]?.poolAssignedBy).toBe("agent");
  });

  it("refuses an agent assigning a cross-payer pool and blocks spoofing operator or inherited authority", async () => {
    const store: Record<string, SessionEntry> = {
      [SESSION]: { sessionId: "s-1", updatedAt: 1, poolId: "studio", poolAssignedBy: "agent" } as SessionEntry,
    };

    const cross = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: SESSION,
      patch: { key: SESSION, poolId: "client-b", initiatedBy: "agent" },
    });
    expect(cross.ok).toBe(false);
    if (!cross.ok) {
      expect(cross.error.message).toContain("cross_payer_confirmation_required");
    }

    const spoofOperator = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: SESSION,
      patch: { key: SESSION, poolId: "client-b", poolAssignedBy: "operator", initiatedBy: "agent" },
    });
    expect(spoofOperator.ok).toBe(false);

    const spoofInherited = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: SESSION,
      patch: { key: SESSION, poolId: "client-b", poolAssignedBy: "inherited", initiatedBy: "agent" },
    });
    expect(spoofInherited.ok).toBe(false);

    const upgradeAuthority = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: SESSION,
      patch: { key: SESSION, poolAssignedBy: "operator", initiatedBy: "agent" },
    });
    expect(upgradeAuthority.ok).toBe(false);

    // Session remains unchanged on the authorized pool.
    expect(store[SESSION]?.poolId).toBe("studio");
    expect(store[SESSION]?.poolAssignedBy).toBe("agent");
  });

  it("allows operator-approved cross-payer assignment and new child inheritance", async () => {
    const store: Record<string, SessionEntry> = {
      [SESSION]: { sessionId: "s-1", updatedAt: 1 } as SessionEntry,
    };

    const op = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: SESSION,
      patch: { key: SESSION, poolId: "client-b", poolAssignedBy: "operator" },
    });
    expect(op.ok).toBe(true);
    expect(store[SESSION]?.poolId).toBe("client-b");
    expect(store[SESSION]?.poolAssignedBy).toBe("operator");

    const child = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: CHILD,
      patch: {
        key: CHILD,
        failIfExists: true,
        spawnedBy: SESSION,
        poolId: "client-b",
        poolAssignedBy: "inherited",
        initiatedBy: "agent",
      },
    });
    expect(child.ok).toBe(true);
    expect(store[CHILD]?.poolId).toBe("client-b");
    expect(store[CHILD]?.poolAssignedBy).toBe("inherited");
  });

  it("blocks spoofed inherited pool on new child, respects poolCoversChildren=false, and guards poolId=null fallback (P1-1, P1-4)", async () => {
    const store: Record<string, SessionEntry> = {
      [SESSION]: {
        sessionId: "s-1",
        updatedAt: 1,
        poolId: "studio",
        poolAssignedBy: "agent",
      } as SessionEntry,
    };
    projectWorld.projectBySession.set(CHILD, "proj-studio");

    // Parent holds "studio", NOT "client-b": agent cannot spoof inherited "client-b" on a new child.
    const spoofNewChild = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: CHILD,
      patch: {
        key: CHILD,
        failIfExists: true,
        spawnedBy: SESSION,
        poolId: "client-b",
        poolAssignedBy: "inherited",
        initiatedBy: "agent",
      },
    });
    expect(spoofNewChild.ok).toBe(false);
    if (!spoofNewChild.ok) {
      expect(spoofNewChild.error.message).toContain("cross_payer_confirmation_required");
    }
    expect(store[CHILD]).toBeUndefined();

    // Parent approved for "client-b" with poolCoversChildren: false ("this chat/task only"): child cannot inherit it.
    store[SESSION] = {
      sessionId: "s-1",
      updatedAt: 2,
      poolId: "client-b",
      poolAssignedBy: "operator",
      poolCoversChildren: false,
    } as SessionEntry;
    const blockedByCoversFalse = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: CHILD,
      patch: {
        key: CHILD,
        failIfExists: true,
        spawnedBy: SESSION,
        poolId: "client-b",
        poolAssignedBy: "inherited",
        initiatedBy: "agent",
      },
    });
    expect(blockedByCoversFalse.ok).toBe(false);

    // Agent cannot change poolCoversChildren directly.
    const mutateCovers = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: SESSION,
      patch: { key: SESSION, poolCoversChildren: true, initiatedBy: "agent" },
    });
    expect(mutateCovers.ok).toBe(false);

    // Clearing poolId (null) by an agent is blocked when the fallback pool ("default") is outside project.allowedPools.
    projectWorld.projects.set("proj-restricted", {
      id: "proj-restricted",
      name: "Restricted Project",
      allowedPools: ["studio"],
    });
    projectWorld.projectBySession.set(SESSION, "proj-restricted");
    const clearToUnauthorizedFallback = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: SESSION,
      patch: { key: SESSION, poolId: null, initiatedBy: "agent" },
    });
    expect(clearToUnauthorizedFallback.ok).toBe(false);
    if (!clearToUnauthorizedFallback.ok) {
      expect(clearToUnauthorizedFallback.error.message).toContain("cross_payer_confirmation_required");
    }
  });

  it("allows two-step sessions.create + sessions.patch child inheritance while blocking spoofing on existing rows", async () => {
    const store: Record<string, SessionEntry> = {
      [SESSION]: {
        sessionId: "s-1",
        updatedAt: 1,
        poolId: "client-b",
        poolAssignedBy: "operator",
        poolCoversChildren: true,
      } as SessionEntry,
    };
    projectWorld.projectBySession.set(CHILD, "proj-studio");

    // Step 1 (`sessions.create`): creates the child row with parentSessionKey and no spawnedBy / poolId / turns.
    const created = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: CHILD,
      parentSessionKey: SESSION,
      patch: { key: CHILD, label: "child-1" },
    });
    expect(created.ok).toBe(true);
    expect(store[CHILD]?.parentSessionKey).toBe(SESSION);
    expect(store[CHILD]?.spawnedBy).toBeUndefined();
    expect(store[CHILD]?.poolId).toBeUndefined();

    // Step 2 (`sessions.patch`): attaches initial spawnedBy + inherited operator-approved cross-payer pool.
    const inherited = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: CHILD,
      patch: {
        key: CHILD,
        spawnedBy: SESSION,
        poolId: "client-b",
        poolAssignedBy: "inherited",
        initiatedBy: "agent",
      },
    });
    expect(inherited.ok).toBe(true);
    expect(store[CHILD]?.poolId).toBe("client-b");
    expect(store[CHILD]?.poolAssignedBy).toBe("inherited");

    // Once spawnedBy/poolId are stamped, re-patching "inherited" on an existing child cannot bypass the guard.
    const alreadyParentedKey = "agent:main:subagent:already-parented";
    store[alreadyParentedKey] = {
      sessionId: "s-existing",
      updatedAt: 2,
      spawnedBy: SESSION,
    } as SessionEntry;
    projectWorld.projectBySession.set(alreadyParentedKey, "proj-studio");
    const spoofAlreadyParented = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: alreadyParentedKey,
      patch: {
        key: alreadyParentedKey,
        spawnedBy: SESSION,
        poolId: "client-b",
        poolAssignedBy: "inherited",
        initiatedBy: "agent",
      },
    });
    expect(spoofAlreadyParented.ok).toBe(false);

    // An existing child that already ran (has sessionFile/tokens) cannot spoof "inherited".
    const alreadyRanKey = "agent:main:subagent:already-ran";
    store[alreadyRanKey] = {
      sessionId: "s-ran",
      updatedAt: 2,
      parentSessionKey: SESSION,
      sessionFile: "/tmp/already-ran.jsonl",
      totalTokens: 42,
    } as SessionEntry;
    projectWorld.projectBySession.set(alreadyRanKey, "proj-studio");
    const spoofAlreadyRan = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: alreadyRanKey,
      patch: {
        key: alreadyRanKey,
        spawnedBy: SESSION,
        poolId: "client-b",
        poolAssignedBy: "inherited",
        initiatedBy: "agent",
      },
    });
    expect(spoofAlreadyRan.ok).toBe(false);

    // A child created under another parent cannot switch spawnedBy to a parent holding "client-b".
    const otherParentKey = "agent:main:web:chat-2";
    store[otherParentKey] = { sessionId: "s-other", updatedAt: 1 } as SessionEntry;
    const wrongParentChildKey = "agent:main:subagent:wrong-parent";
    store[wrongParentChildKey] = {
      sessionId: "s-wrong-parent",
      updatedAt: 2,
      parentSessionKey: otherParentKey,
    } as SessionEntry;
    projectWorld.projectBySession.set(wrongParentChildKey, "proj-studio");
    const spoofWrongParent = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: wrongParentChildKey,
      patch: {
        key: wrongParentChildKey,
        spawnedBy: SESSION,
        poolId: "client-b",
        poolAssignedBy: "inherited",
        initiatedBy: "agent",
      },
    });
    expect(spoofWrongParent.ok).toBe(false);

    // Two-step child under a parent with poolCoversChildren: false is still refused.
    store[SESSION] = {
      sessionId: "s-1",
      updatedAt: 3,
      poolId: "client-b",
      poolAssignedBy: "operator",
      poolCoversChildren: false,
    } as SessionEntry;
    const noCoverChildKey = "agent:main:subagent:no-cover";
    await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: noCoverChildKey,
      parentSessionKey: SESSION,
      patch: { key: noCoverChildKey, label: "no-cover" },
    });
    projectWorld.projectBySession.set(noCoverChildKey, "proj-studio");
    const refusedNoCover = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: noCoverChildKey,
      patch: {
        key: noCoverChildKey,
        spawnedBy: SESSION,
        poolId: "client-b",
        poolAssignedBy: "inherited",
        initiatedBy: "agent",
      },
    });
    expect(refusedNoCover.ok).toBe(false);
  });

  it("blocks inherited pool spoofing on top-level/running acp:* rows, unparented/reset rows, and mismatched reportsTo", async () => {
    const store: Record<string, SessionEntry> = {
      [SESSION]: {
        sessionId: "s-1",
        updatedAt: 1,
        poolId: "client-b",
        poolAssignedBy: "operator",
        poolCoversChildren: true,
      } as SessionEntry,
      "agent:main:web:other-lead": {
        sessionId: "s-other-lead",
        updatedAt: 1,
      } as SessionEntry,
    };

    // (a1) Top-level running ACP harness row with live `acp` metadata and no parentSessionKey.
    const runningAcpKey = "agent:codex:acp:running-1";
    store[runningAcpKey] = {
      sessionId: "s-acp-running",
      updatedAt: 2,
      acp: {
        backend: "acpx",
        agent: "codex",
        runtimeSessionName: runningAcpKey,
        mode: "persistent",
        state: "idle",
        lastActivityAt: 2,
      },
    } as SessionEntry;
    projectWorld.projectBySession.set(runningAcpKey, "proj-studio");
    const spoofRunningAcp = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: runningAcpKey,
      patch: {
        key: runningAcpKey,
        spawnedBy: SESSION,
        poolId: "client-b",
        poolAssignedBy: "inherited",
        initiatedBy: "agent",
      },
    });
    expect(spoofRunningAcp.ok).toBe(false);
    if (!spoofRunningAcp.ok) {
      expect(spoofRunningAcp.error.message).toContain("cross_payer_confirmation_required");
    }

    // (a2) Top-level ACP row without `acp` metadata and without `parentSessionKey`.
    const unparentedAcpKey = "agent:codex:acp:unparented-1";
    store[unparentedAcpKey] = {
      sessionId: "s-acp-unparented",
      updatedAt: 2,
    } as SessionEntry;
    projectWorld.projectBySession.set(unparentedAcpKey, "proj-studio");
    const spoofUnparentedAcp = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: unparentedAcpKey,
      patch: {
        key: unparentedAcpKey,
        spawnedBy: SESSION,
        poolId: "client-b",
        poolAssignedBy: "inherited",
        initiatedBy: "agent",
      },
    });
    expect(spoofUnparentedAcp.ok).toBe(false);
    if (!spoofUnparentedAcp.ok) {
      expect(spoofUnparentedAcp.error.message).toContain("cross_payer_confirmation_required");
    }

    // (b) Unparented sessions.create / sessions.reset subagent row without parentSessionKey or spawnDepth >= 1.
    const resetSubagentKey = "agent:main:subagent:reset-1";
    store[resetSubagentKey] = {
      sessionId: "s-reset",
      updatedAt: 2,
    } as SessionEntry;
    projectWorld.projectBySession.set(resetSubagentKey, "proj-studio");
    const spoofResetSubagent = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: resetSubagentKey,
      patch: {
        key: resetSubagentKey,
        spawnedBy: SESSION,
        poolId: "client-b",
        poolAssignedBy: "inherited",
        initiatedBy: "agent",
      },
    });
    expect(spoofResetSubagent.ok).toBe(false);
    if (!spoofResetSubagent.ok) {
      expect(spoofResetSubagent.error.message).toContain("cross_payer_confirmation_required");
    }

    // (c1) Existing row with mismatched reportsTo pointing elsewhere.
    const mismatchedReportsToKey = "agent:main:subagent:mismatched-reports-to";
    store[mismatchedReportsToKey] = {
      sessionId: "s-mismatch-rt",
      updatedAt: 2,
      parentSessionKey: SESSION,
      reportsTo: "agent:main:web:other-lead",
    } as SessionEntry;
    projectWorld.projectBySession.set(mismatchedReportsToKey, "proj-studio");
    const spoofMismatchedReportsTo = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: mismatchedReportsToKey,
      patch: {
        key: mismatchedReportsToKey,
        spawnedBy: SESSION,
        poolId: "client-b",
        poolAssignedBy: "inherited",
        initiatedBy: "agent",
      },
    });
    expect(spoofMismatchedReportsTo.ok).toBe(false);
    if (!spoofMismatchedReportsTo.ok) {
      expect(spoofMismatchedReportsTo.error.message).toContain("cross_payer_confirmation_required");
    }

    // (c2) Existing subagent row with spawnDepth>=1 whose reportsTo points at SESSION (holding client-b)
    // cannot attach a different spawnedBy and let leadKeyOf(next) inherit SESSION's pool.
    const redirectedReportsToKey = "agent:main:subagent:redirected-reports-to";
    store[redirectedReportsToKey] = {
      sessionId: "s-redirect-rt",
      updatedAt: 2,
      spawnDepth: 1,
      reportsTo: SESSION,
    } as SessionEntry;
    projectWorld.projectBySession.set(redirectedReportsToKey, "proj-studio");
    const spoofRedirectedReportsTo = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: redirectedReportsToKey,
      patch: {
        key: redirectedReportsToKey,
        spawnedBy: "agent:main:web:other-lead",
        poolId: "client-b",
        poolAssignedBy: "inherited",
        initiatedBy: "agent",
      },
    });
    expect(spoofRedirectedReportsTo.ok).toBe(false);
    if (!spoofRedirectedReportsTo.ok) {
      expect(spoofRedirectedReportsTo.error.message).toContain("cross_payer_confirmation_required");
    }
  });
});
