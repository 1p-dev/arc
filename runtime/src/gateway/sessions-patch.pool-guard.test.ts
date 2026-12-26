import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeAccountPool } from "../agents/routing/pools-store.js";
import { grantPoolSpawn, hasPoolSpawnGrant, setRoutingDbPathForTests } from "../agents/routing/store.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { holdPhoneLineCall } from "../voice/phone-line-calls.js";

const projectWorld = vi.hoisted(() => ({
  projectBySession: new Map<string, string>(),
  projects: new Map<string, { id: string; name: string; allowedPools?: string[]; defaultPoolId?: string }>(),
  throwForSession: new Set<string>(),
}));

vi.mock("../projects/store.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../projects/store.js")>();
  return {
    ...real,
    getSessionProjectId: (sessionKey: string) => {
      if (projectWorld.throwForSession.has(sessionKey)) {
        throw new Error(`unreadable project for ${sessionKey}`);
      }
      return projectWorld.projectBySession.get(sessionKey) ?? null;
    },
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
    projectWorld.throwForSession.clear();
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

    projectWorld.projectBySession.set(CHILD, "proj-studio");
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

  it.each(["voice:15550001111", "voice:call:call-1"])(
    "lets a helper take over the phone line's pool only while a reply runs on that call (%s)",
    async (caller) => {
      const store: Record<string, SessionEntry> = {};
      projectWorld.projectBySession.set(CHILD, DEFAULT_PROJECT_ID);
      const start = async (spawnedBy: string) => {
        // As `sessions.create` leaves it: the parent's canonical key.
        store[CHILD] = {
          sessionId: "s-child",
          updatedAt: 1,
          parentSessionKey: `agent:main:${caller}`,
          reportsTo: `agent:main:${caller}`,
        } as SessionEntry;
        return await applySessionsPatchToStore({
          cfg: EMPTY_CFG,
          store,
          storeKey: CHILD,
          patch: { key: CHILD, spawnedBy, poolId: "client-b", poolAssignedBy: "inherited", initiatedBy: "agent" },
        });
      };

      expect((await start(caller)).ok).toBe(false);
      const release = holdPhoneLineCall(caller, "client-b");
      try {
        expect((await start("voice:0")).ok).toBe(false);
        expect((await start(caller)).ok).toBe(true);
      } finally {
        release();
      }
      expect(store[CHILD]).toMatchObject({
        poolId: "client-b",
        poolAssignedBy: "inherited",
        poolInheritedFromOperator: true,
      });
      expect((await start(caller)).ok).toBe(false);
    },
  );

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

    // Clearing poolId (null) by an agent in a project with allowedPools: ["studio"] and no defaultPoolId
    // falls back to the first allowed pool ("studio") under Rule 4, so it stays inside the project's fence.
    projectWorld.projects.set("proj-restricted", {
      id: "proj-restricted",
      name: "Restricted Project",
      allowedPools: ["studio"],
    });
    projectWorld.projectBySession.set(SESSION, "proj-restricted");
    const clearToFirstAllowed = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: SESSION,
      patch: { key: SESSION, poolId: null, initiatedBy: "agent" },
    });
    expect(clearToFirstAllowed.ok).toBe(true);
    expect(store[SESSION]?.poolId).toBeUndefined();

    // When a project's defaultPoolId sits outside its allowedPools, clearing poolId (null) by an agent is blocked.
    store[SESSION] = {
      sessionId: "s-1",
      updatedAt: 3,
      poolId: "studio",
      poolAssignedBy: "agent",
    } as SessionEntry;
    projectWorld.projects.set("proj-mismatched-default", {
      id: "proj-mismatched-default",
      name: "Mismatched Default Project",
      defaultPoolId: "client-b",
      allowedPools: ["studio"],
    });
    projectWorld.projectBySession.set(SESSION, "proj-mismatched-default");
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

  it("redeems a one-shot spawn grant only on the new child row, leaves parent unchanged, propagates to grandchildren, and rejects reuse or expiry", async () => {
    writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "codex-pool",
      name: "Codex Pool",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
    projectWorld.projects.set("proj-local-one", {
      id: "proj-local-one",
      name: "Example Org",
      allowedPools: ["g1"],
      defaultPoolId: "g1",
    });
    projectWorld.projects.set("proj-client-b", {
      id: "proj-client-b",
      name: "Client B",
      allowedPools: ["client-b"],
      defaultPoolId: "client-b",
    });

    const parentKey = "agent:main:aa:1ce1465d-4afe-4501-a631-56dca4534db7";
    const childKey = "agent:local-lead:subagent:a2a-4cdeab83-a780-4315-9deb-aa0d7ebf4f65";
    const secondChildKey = "agent:local-lead:subagent:a2a-second-child";
    const grandchildKey = "agent:local-lead:subagent:a2a-grandchild";
    const otherParentKey = "agent:main:aa:other-parent";
    const otherChildKey = "agent:local-lead:subagent:a2a-other-child";
    const otherProjectChildKey = "agent:local-lead:subagent:a2a-other-project-child";
    const defaultProjectChildKey = "agent:local-lead:subagent:a2a-default-project-child";
    const existingRunChildKey = "agent:local-lead:subagent:a2a-existing-run-child";

    for (const key of [
      parentKey,
      childKey,
      secondChildKey,
      grandchildKey,
      otherParentKey,
      otherChildKey,
      existingRunChildKey,
    ]) {
      projectWorld.projectBySession.set(key, "proj-local-one");
    }
    projectWorld.projectBySession.set(otherProjectChildKey, "proj-client-b");
    // defaultProjectChildKey intentionally has no project mapping (Default Project).

    const store: Record<string, SessionEntry> = {
      [parentKey]: {
        sessionId: "s-parent",
        updatedAt: 1,
        poolId: "g1",
        poolAssignedBy: "operator",
        providerOverride: "anthropic",
        modelOverride: "claude-opus-5-5",
      } as SessionEntry,
      [otherParentKey]: {
        sessionId: "s-other-parent",
        updatedAt: 1,
        poolId: "g1",
        poolAssignedBy: "operator",
      } as SessionEntry,
      [childKey]: {
        sessionId: "s-child",
        updatedAt: 2,
        parentSessionKey: parentKey,
      } as SessionEntry,
      [otherChildKey]: {
        sessionId: "s-other-child",
        updatedAt: 2,
        parentSessionKey: otherParentKey,
      } as SessionEntry,
      [otherProjectChildKey]: {
        sessionId: "s-other-project-child",
        updatedAt: 2,
        parentSessionKey: parentKey,
      } as SessionEntry,
      [defaultProjectChildKey]: {
        sessionId: "s-default-project-child",
        updatedAt: 2,
        parentSessionKey: parentKey,
      } as SessionEntry,
      [existingRunChildKey]: {
        sessionId: "s-existing-run-child",
        updatedAt: 2,
        parentSessionKey: parentKey,
        spawnedBy: parentKey,
        sessionFile: "/tmp/already-ran.jsonl",
        totalTokens: 42,
      } as SessionEntry,
    };

    grantPoolSpawn({
      parentSessionKey: parentKey,
      poolId: "codex-pool",
      projectId: "proj-local-one",
      coversChildren: true,
      expiresAt: Date.now() + 30 * 60 * 1000,
    });

    // Parent cannot redeem its own spawn grant to move itself.
    const parentSelfMove = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: parentKey,
      patch: { key: parentKey, poolId: "codex-pool", initiatedBy: "agent" },
    });
    expect(parentSelfMove.ok).toBe(false);
    if (!parentSelfMove.ok) {
      expect(parentSelfMove.error.message).toContain("cross_payer_confirmation_required");
    }
    expect(store[parentKey]?.poolId).toBe("g1");
    expect(store[parentKey]?.modelOverride).toBe("claude-opus-5-5");
    expect(hasPoolSpawnGrant(parentKey, "codex-pool", "proj-local-one")).toBe(true);

    // Another parent cannot hijack the grant (row exists so it reaches the pool guard, not "session not found").
    const otherParentChild = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: otherChildKey,
      patch: {
        key: otherChildKey,
        spawnedBy: otherParentKey,
        poolId: "codex-pool",
        poolAssignedBy: "operator",
        initiatedBy: "agent",
      },
    });
    expect(otherParentChild.ok).toBe(false);
    if (!otherParentChild.ok) {
      expect(otherParentChild.error.message).toContain("cross_payer_confirmation_required");
    }
    expect(hasPoolSpawnGrant(parentKey, "codex-pool", "proj-local-one")).toBe(true);

    // A child filed in another project cannot spend a grant approved for Example Org (P2 project binding).
    const otherProjectChild = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: otherProjectChildKey,
      patch: {
        key: otherProjectChildKey,
        spawnedBy: parentKey,
        poolId: "codex-pool",
        poolAssignedBy: "operator",
        initiatedBy: "agent",
      },
    });
    expect(otherProjectChild.ok).toBe(false);
    if (!otherProjectChild.ok) {
      expect(otherProjectChild.error.message).toContain("cross_payer_confirmation_required");
    }
    expect(hasPoolSpawnGrant(parentKey, "codex-pool", "proj-local-one")).toBe(true);

    // A child in Default Project cannot spend a grant approved for Example Org either.
    const defaultProjectChild = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: defaultProjectChildKey,
      patch: {
        key: defaultProjectChildKey,
        spawnedBy: parentKey,
        poolId: "codex-pool",
        poolAssignedBy: "operator",
        initiatedBy: "agent",
      },
    });
    expect(defaultProjectChild.ok).toBe(false);
    if (!defaultProjectChild.ok) {
      expect(defaultProjectChild.error.message).toContain("cross_payer_confirmation_required");
    }
    expect(hasPoolSpawnGrant(parentKey, "codex-pool", "proj-local-one")).toBe(true);

    // An existing, already-run child under the same parent cannot spend a spawn grant (A6).
    const existingRunChild = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: existingRunChildKey,
      patch: {
        key: existingRunChildKey,
        spawnedBy: parentKey,
        poolId: "codex-pool",
        poolAssignedBy: "operator",
        initiatedBy: "agent",
      },
    });
    expect(existingRunChild.ok).toBe(false);
    if (!existingRunChild.ok) {
      expect(existingRunChild.error.message).toContain("cross_payer_confirmation_required");
    }
    expect(hasPoolSpawnGrant(parentKey, "codex-pool", "proj-local-one")).toBe(true);

    // A later validation failure on the same patch (after pool guard passes) must NOT burn the grant (A5).
    const failedValidation = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: childKey,
      patch: {
        key: childKey,
        spawnedBy: parentKey,
        poolId: "codex-pool",
        poolAssignedBy: "operator",
        teamChatDisplay: "bogus" as never,
        initiatedBy: "agent",
      },
    });
    expect(failedValidation.ok).toBe(false);
    if (!failedValidation.ok) {
      expect(failedValidation.error.message).toContain("invalid teamChatDisplay");
    }
    expect(hasPoolSpawnGrant(parentKey, "codex-pool", "proj-local-one")).toBe(true);

    // Valid child creation in Example Org redeems the grant and stamps poolAssignedBy: "operator" + poolCoversChildren: true.
    const childPatched = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: childKey,
      patch: {
        key: childKey,
        spawnedBy: parentKey,
        poolId: "codex-pool",
        poolAssignedBy: "operator",
        initiatedBy: "agent",
      },
    });
    expect(childPatched.ok).toBe(true);
    expect(store[childKey]?.poolId).toBe("codex-pool");
    expect(store[childKey]?.poolAssignedBy).toBe("operator");
    expect(store[childKey]?.poolCoversChildren).toBe(true);
    // Parent stays completely untouched.
    expect(store[parentKey]?.poolId).toBe("g1");
    expect(store[parentKey]?.poolAssignedBy).toBe("operator");
    expect(store[parentKey]?.modelOverride).toBe("claude-opus-5-5");
    expect(hasPoolSpawnGrant(parentKey, "codex-pool", "proj-local-one")).toBe(false);

    // Child's child inherits codex-pool from the child.
    store[grandchildKey] = {
      sessionId: "s-grandchild",
      updatedAt: 3,
      parentSessionKey: childKey,
    } as SessionEntry;
    const grandchildPatched = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: grandchildKey,
      patch: {
        key: grandchildKey,
        spawnedBy: childKey,
        poolId: "codex-pool",
        poolAssignedBy: "inherited",
        initiatedBy: "agent",
      },
    });
    expect(grandchildPatched.ok).toBe(true);
    expect(store[grandchildKey]?.poolId).toBe("codex-pool");
    expect(store[grandchildKey]?.poolAssignedBy).toBe("inherited");

    // Second child from the parent cannot reuse the spent grant.
    store[secondChildKey] = {
      sessionId: "s-child-2",
      updatedAt: 4,
      parentSessionKey: parentKey,
    } as SessionEntry;
    const secondChild = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: secondChildKey,
      patch: {
        key: secondChildKey,
        spawnedBy: parentKey,
        poolId: "codex-pool",
        poolAssignedBy: "operator",
        initiatedBy: "agent",
      },
    });
    expect(secondChild.ok).toBe(false);
    if (!secondChild.ok) {
      expect(secondChild.error.message).toContain("cross_payer_confirmation_required");
    }

    // Grant approved for Default Project cannot be spent on a child filed in Example Org.
    grantPoolSpawn({
      parentSessionKey: parentKey,
      poolId: "codex-pool",
      coversChildren: true,
      expiresAt: Date.now() + 30 * 60 * 1000,
    });
    const wrongDefaultGrant = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: secondChildKey,
      patch: {
        key: secondChildKey,
        spawnedBy: parentKey,
        poolId: "codex-pool",
        poolAssignedBy: "operator",
        initiatedBy: "agent",
      },
    });
    expect(wrongDefaultGrant.ok).toBe(false);
    if (!wrongDefaultGrant.ok) {
      expect(wrongDefaultGrant.error.message).toContain("cross_payer_confirmation_required");
    }

    // Expired spawn grant is refused.
    grantPoolSpawn({
      parentSessionKey: parentKey,
      poolId: "codex-pool",
      projectId: "proj-local-one",
      coversChildren: true,
      expiresAt: Date.now() - 1,
    });
    const expiredChild = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: secondChildKey,
      patch: {
        key: secondChildKey,
        spawnedBy: parentKey,
        poolId: "codex-pool",
        poolAssignedBy: "operator",
        initiatedBy: "agent",
      },
    });
    expect(expiredChild.ok).toBe(false);
    if (!expiredChild.ok) {
      expect(expiredChild.error.message).toContain("cross_payer_confirmation_required");
    }
  });

  it("stamps poolInheritedFromOperator only server-side from an operator-approved covering parent, clears on change/clear, and refuses forgery", async () => {
    const parentKey = "agent:main:aa:op-covering-parent";
    const childKey = "agent:main:subagent:op-covering-child";
    const grandchildKey = "agent:main:subagent:op-covering-grandchild";
    const agentParentKey = "agent:main:aa:agent-parent";
    const agentChildKey = "agent:main:subagent:agent-child";

    projectWorld.projects.set("proj-restricted", {
      id: "proj-restricted",
      name: "Restricted Project",
      defaultPoolId: "studio",
      allowedPools: ["studio"],
    });
    projectWorld.projectBySession.set(parentKey, "proj-restricted");
    projectWorld.projectBySession.set(childKey, "proj-restricted");
    projectWorld.projectBySession.set(grandchildKey, "proj-restricted");
    projectWorld.projectBySession.set(agentParentKey, "proj-restricted");
    projectWorld.projectBySession.set(agentChildKey, "proj-restricted");

    const store: Record<string, SessionEntry> = {
      [parentKey]: {
        sessionId: "s-op-parent",
        updatedAt: 1,
        poolId: "client-b",
        poolAssignedBy: "operator",
        poolCoversChildren: true,
      } as SessionEntry,
      [agentParentKey]: {
        sessionId: "s-ag-parent",
        updatedAt: 1,
        poolId: "studio",
        poolAssignedBy: "agent",
      } as SessionEntry,
    };

    // 1. Direct caller attempt to set or clear poolInheritedFromOperator is always refused.
    const forgedDirect = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: childKey,
      patch: {
        key: childKey,
        failIfExists: true,
        spawnedBy: parentKey,
        poolId: "client-b",
        poolAssignedBy: "inherited",
        poolInheritedFromOperator: true,
        initiatedBy: "agent",
      } as never,
    });
    expect(forgedDirect.ok).toBe(false);
    expect(store[childKey]).toBeUndefined();

    // 2. Child inheriting from an operator-approved covering parent gets poolAssignedBy="inherited" + poolInheritedFromOperator=true.
    const childRes = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: childKey,
      patch: {
        key: childKey,
        failIfExists: true,
        spawnedBy: parentKey,
        poolId: "client-b",
        poolAssignedBy: "inherited",
        initiatedBy: "agent",
      },
    });
    expect(childRes.ok).toBe(true);
    expect(store[childKey]?.poolId).toBe("client-b");
    expect(store[childKey]?.poolAssignedBy).toBe("inherited");
    expect(store[childKey]?.poolInheritedFromOperator).toBe(true);

    // 3. Grandchild inherits transitively from a covering child carrying poolInheritedFromOperator=true.
    const grandchildRes = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: grandchildKey,
      patch: {
        key: grandchildKey,
        failIfExists: true,
        spawnedBy: childKey,
        poolId: "client-b",
        poolAssignedBy: "inherited",
        initiatedBy: "agent",
      },
    });
    expect(grandchildRes.ok).toBe(true);
    expect(store[grandchildKey]?.poolAssignedBy).toBe("inherited");
    expect(store[grandchildKey]?.poolInheritedFromOperator).toBe(true);

    // 4. Child inheriting from an agent-assigned parent does NOT get poolInheritedFromOperator.
    const agentChildRes = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: agentChildKey,
      patch: {
        key: agentChildKey,
        failIfExists: true,
        spawnedBy: agentParentKey,
        poolId: "studio",
        poolAssignedBy: "inherited",
        initiatedBy: "agent",
      },
    });
    expect(agentChildRes.ok).toBe(true);
    expect(store[agentChildKey]?.poolAssignedBy).toBe("inherited");
    expect(store[agentChildKey]?.poolInheritedFromOperator).toBeUndefined();

    // 5. Changing or clearing the child's pool clears poolInheritedFromOperator.
    const changed = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: childKey,
      patch: {
        key: childKey,
        poolId: "studio",
        initiatedBy: "agent",
      },
    });
    expect(changed.ok).toBe(true);
    expect(store[childKey]?.poolId).toBe("studio");
    expect(store[childKey]?.poolAssignedBy).toBe("agent");
    expect(store[childKey]?.poolInheritedFromOperator).toBeUndefined();

    const cleared = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: grandchildKey,
      patch: {
        key: grandchildKey,
        poolId: null,
      },
    });
    expect(cleared.ok).toBe(true);
    expect(store[grandchildKey]?.poolId).toBeUndefined();
    expect(store[grandchildKey]?.poolInheritedFromOperator).toBeUndefined();
  });

  it("refuses any caller attempting to supply resolvedPool directly and never persists it", async () => {
    const store: Record<string, SessionEntry> = {
      [SESSION]: { sessionId: "s-1", updatedAt: 1 } as SessionEntry,
    };
    const res = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: SESSION,
      patch: {
        key: SESSION,
        resolvedPool: { poolId: "client-b", source: "session_explicit" },
      } as never,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.message).toMatch(/resolvedPool/);
    }
    expect((store[SESSION] as Record<string, unknown>)?.resolvedPool).toBeUndefined();
  });

  it("refuses cross-project inherited pool and never stamps poolInheritedFromOperator across projects", async () => {
    const parentKey = "agent:main:aa:xp-parent";
    const childOtherPooled = "agent:main:subagent:xp-child-other";
    const childOtherAllowed = "agent:main:subagent:xp-child-allowed";
    const childUnfiled = "agent:main:subagent:xp-child-default";

    projectWorld.projects.set("proj-a", {
      id: "proj-a",
      name: "Project A",
      defaultPoolId: "studio",
      allowedPools: ["studio"],
    });
    projectWorld.projects.set("proj-b", {
      id: "proj-b",
      name: "Project B",
      defaultPoolId: "client-b",
      allowedPools: ["client-b"],
    });
    projectWorld.projectBySession.set(parentKey, "proj-b");
    projectWorld.projectBySession.set(childOtherPooled, "proj-a");
    projectWorld.projectBySession.set(childOtherAllowed, "proj-a");

    const store: Record<string, SessionEntry> = {
      [parentKey]: {
        sessionId: "s-xp-parent",
        updatedAt: 1,
        poolId: "client-b",
        poolAssignedBy: "operator",
        poolCoversChildren: true,
      } as SessionEntry,
    };

    // 1. Operator-covered parent pool in Project B cannot be inherited into Project A.
    const crossRefused = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: childOtherPooled,
      patch: {
        key: childOtherPooled,
        failIfExists: true,
        spawnedBy: parentKey,
        poolId: "client-b",
        poolAssignedBy: "inherited",
        initiatedBy: "agent",
      },
    });
    expect(crossRefused.ok).toBe(false);
    if (!crossRefused.ok) {
      expect(crossRefused.error.message).toContain("cross_payer_confirmation_required");
    }
    expect(store[childOtherPooled]).toBeUndefined();

    // 2. Operator-covered parent pool in Project B cannot be inherited into an unfiled (Default Project) child.
    const defaultRefused = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: childUnfiled,
      patch: {
        key: childUnfiled,
        failIfExists: true,
        spawnedBy: parentKey,
        poolId: "client-b",
        poolAssignedBy: "inherited",
        initiatedBy: "agent",
      },
    });
    expect(defaultRefused.ok).toBe(false);
    if (!defaultRefused.ok) {
      expect(defaultRefused.error.message).toContain("cross_payer_confirmation_required");
    }

    // 3. Even when the parent's operator-covered pool happens to be allowed in Project A, cross-project
    //    "inherited" downgrades to "agent" and never stamps poolInheritedFromOperator.
    store[parentKey] = {
      sessionId: "s-xp-parent",
      updatedAt: 2,
      poolId: "studio",
      poolAssignedBy: "operator",
      poolCoversChildren: true,
    } as SessionEntry;
    const crossAllowed = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: childOtherAllowed,
      patch: {
        key: childOtherAllowed,
        failIfExists: true,
        spawnedBy: parentKey,
        poolId: "studio",
        poolAssignedBy: "inherited",
        initiatedBy: "agent",
      },
    });
    expect(crossAllowed.ok).toBe(true);
    expect(store[childOtherAllowed]?.poolId).toBe("studio");
    expect(store[childOtherAllowed]?.poolAssignedBy).toBe("agent");
    expect(store[childOtherAllowed]?.poolInheritedFromOperator).toBeUndefined();
  });

  it("fails closed when either the parent or child project is unreadable during inherited or agent pool patch", async () => {
    const parentKey = "agent:main:aa:unreadable-parent";
    const childParentUnread = "agent:main:subagent:unreadable-parent-child";
    const childSelfUnread = "agent:main:subagent:unreadable-self-child";
    const childSelfUnreadDefault = "agent:main:subagent:unreadable-self-default";

    projectWorld.projectBySession.set(parentKey, "proj-studio");
    projectWorld.projectBySession.set(childParentUnread, "proj-studio");
    projectWorld.projectBySession.set(childSelfUnread, "proj-studio");
    projectWorld.projectBySession.set(childSelfUnreadDefault, "proj-studio");

    const store: Record<string, SessionEntry> = {
      [parentKey]: {
        sessionId: "s-unread-parent",
        updatedAt: 1,
        poolId: "client-b",
        poolAssignedBy: "operator",
        poolCoversChildren: true,
      } as SessionEntry,
    };

    // Unreadable parent project -> fails closed (no inherited verification, no operator cover).
    projectWorld.throwForSession.add(parentKey);
    const parentUnreadRes = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: childParentUnread,
      patch: {
        key: childParentUnread,
        failIfExists: true,
        spawnedBy: parentKey,
        poolId: "client-b",
        poolAssignedBy: "inherited",
        initiatedBy: "agent",
      },
    });
    expect(parentUnreadRes.ok).toBe(false);
    if (!parentUnreadRes.ok) {
      expect(parentUnreadRes.error.message).toContain("cross_payer_confirmation_required");
    }
    projectWorld.throwForSession.delete(parentKey);

    // Unreadable child project -> fails closed for both cross-payer pool and "default".
    projectWorld.throwForSession.add(childSelfUnread);
    const childUnreadRes = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: childSelfUnread,
      patch: {
        key: childSelfUnread,
        failIfExists: true,
        spawnedBy: parentKey,
        poolId: "client-b",
        poolAssignedBy: "inherited",
        initiatedBy: "agent",
      },
    });
    expect(childUnreadRes.ok).toBe(false);
    if (!childUnreadRes.ok) {
      expect(childUnreadRes.error.message).toContain("cross_payer_confirmation_required");
    }

    projectWorld.throwForSession.add(childSelfUnreadDefault);
    const childUnreadDefaultRes = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: childSelfUnreadDefault,
      patch: {
        key: childSelfUnreadDefault,
        failIfExists: true,
        spawnedBy: parentKey,
        poolId: "default",
        poolAssignedBy: "agent",
        initiatedBy: "agent",
      },
    });
    expect(childUnreadDefaultRes.ok).toBe(false);
    if (!childUnreadDefaultRes.ok) {
      expect(childUnreadDefaultRes.error.message).toContain("cross_payer_confirmation_required");
    }
  });
});
