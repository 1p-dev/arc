/**
 * Releasing a stopped descendant's held lock through the `lock` tool, and
 * listing still-held locks in the `subagents` kill result.
 *
 *   MAIN > MANAGER > WORKER > BELOW
 *          MANAGER > HARNESS (ACP)
 *   MAIN > SIBLING
 *   OTHER_ROOT > OTHER_CHILD
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeChatCatalogDbForTests,
  getChatCatalogDb,
  setChatCatalogDbPathForTests,
} from "../../chat-catalog/store.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { SessionStore } from "../../config/sessions/session-store.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { registerSessionStopper } from "../../gateway/session-run-stop.js";
import { setLockServiceDepsForTests } from "../../locks/service-state.js";
import { stopLockService } from "../../locks/sweeper.js";
import { setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { __testing as runsTesting, setActiveEmbeddedRun } from "../pi-embedded-runner/runs.js";
import { addSubagentRunForTests, resetSubagentRegistryForTests } from "../subagent-registry.js";
import type { SubagentRunRecord } from "../subagent-registry.types.js";
import { createLockTool } from "./lock-tool.js";
import { createSubagentsTool } from "./subagents-tool.js";

const configState = vi.hoisted(() => ({ cfg: undefined as PlayerOneConfig | undefined }));
const acpLiveTurns = vi.hoisted(() => new Set<string>());
const locksThrow = vi.hoisted(() => ({
  enabled: false,
  beforeRelease: undefined as (() => Promise<void>) | undefined,
}));

vi.mock("../../locks/service.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../locks/service.js")>();
  return {
    ...original,
    listActiveLocksForResource: (resource?: string) => {
      if (locksThrow.enabled) {
        throw new Error("lock store unavailable");
      }
      return original.listActiveLocksForResource(resource);
    },
    releaseLock: async (...args: Parameters<typeof original.releaseLock>) => {
      const hook = locksThrow.beforeRelease;
      locksThrow.beforeRelease = undefined;
      if (hook) {
        await hook();
      }
      return await original.releaseLock(...args);
    },
  };
});

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => configState.cfg ?? ({ session: { mainKey: "main", scope: "per-sender" } } as PlayerOneConfig),
}));

vi.mock("../../acp/control-plane/manager.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../acp/control-plane/manager.js")>();
  return {
    ...original,
    getAcpSessionManager: () => {
      const manager = original.getAcpSessionManager();
      return new Proxy(manager, {
        get(target, prop) {
          if (prop === "hasLiveTurn") {
            return (sessionKey: string) => acpLiveTurns.has(sessionKey);
          }
          const value: unknown = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
  };
});

vi.mock("../../gateway/session-end-notices.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/session-end-notices.js")>()),
  noticeHaltedSessionStopped: async () => {},
}));

const MAIN = "agent:main:main";
const MANAGER = "agent:main:subagent:manager";
const WORKER = "agent:main:subagent:worker";
const BELOW = "agent:main:subagent:below";
const HARNESS = "agent:codex:acp:harness";
const SIBLING = "agent:main:subagent:sibling";
const WAITER = "agent:main:subagent:waiter";
const OTHER_ROOT = "agent:main:dashboard:other";
const OTHER_CHILD = "agent:main:subagent:other-child";
const NEW_MANAGER = "agent:main:subagent:new-manager";
const CYCLE_A = "agent:main:subagent:cycle-a";
const CYCLE_B = "agent:main:subagent:cycle-b";
const SCHEDULED = "agent:main:cron:nightly:run:1";

const STORE: Record<string, Partial<SessionEntry>> = {
  [MAIN]: { label: "main" },
  [MANAGER]: { spawnedBy: MAIN, label: "manager", spawnDepth: 1, childSessionKeys: [WORKER, HARNESS] },
  [NEW_MANAGER]: { spawnedBy: MAIN, label: "new-manager", spawnDepth: 1 },
  [WORKER]: { spawnedBy: MANAGER, label: "worker-1", spawnDepth: 2, childSessionKeys: [BELOW] },
  [BELOW]: { spawnedBy: WORKER, label: "below-1", spawnDepth: 3 },
  [HARNESS]: {
    spawnedBy: MANAGER,
    label: "harness-coder",
    acp: { agent: "codex", mode: "persistent", state: "idle" } as SessionEntry["acp"],
  },
  [SIBLING]: { spawnedBy: MAIN, label: "sibling" },
  [WAITER]: { spawnedBy: MAIN, label: "waiter" },
  [OTHER_ROOT]: { label: "other-root" },
  [OTHER_CHILD]: { spawnedBy: OTHER_ROOT, label: "other-child" },
  [CYCLE_A]: { spawnedBy: CYCLE_B, label: "cycle-a", spawnDepth: 1 },
  [CYCLE_B]: { spawnedBy: CYCLE_A, label: "cycle-b", spawnDepth: 1 },
  [SCHEDULED]: { spawnedBy: MANAGER, label: "nightly-cron" },
};

const REGISTRY: Record<string, string> = {
  [MANAGER]: MAIN,
  [NEW_MANAGER]: MAIN,
  [WORKER]: MANAGER,
  [BELOW]: WORKER,
  [SIBLING]: MAIN,
  [WAITER]: MAIN,
  [OTHER_CHILD]: OTHER_ROOT,
};

const CATALOGUE: Array<[string, string | null, number]> = [
  [MAIN, null, 0],
  [MANAGER, MAIN, 1],
  [SIBLING, MAIN, 1],
  [WAITER, MAIN, 1],
  [WORKER, MANAGER, 2],
  [HARNESS, MANAGER, 2],
  [BELOW, WORKER, 3],
  [OTHER_ROOT, null, 0],
  [OTHER_CHILD, OTHER_ROOT, 1],
];

let scratch = "";
let storePath = "";
let nowMs = 1_700_000_000_000;
let releaseStopper: (() => void) | undefined;
const delivered: Array<{ sessionKey: string; text?: string; input?: { kind?: string; type?: string } }> = [];

function details(result: unknown): Record<string, unknown> {
  return (result as { details: Record<string, unknown> }).details;
}

function activeHandle() {
  return {
    queueMessage: async () => {},
    steerCustom: (message: unknown) => message as object,
    steerMessage: (message: unknown) => message as object,
    isStreaming: () => true,
    isCompacting: () => false,
    abort: () => {},
  } as Parameters<typeof setActiveEmbeddedRun>[1];
}

beforeEach(() => {
  delivered.length = 0;
  acpLiveTurns.clear();
  locksThrow.enabled = false;
  locksThrow.beforeRelease = undefined;
  nowMs = 1_700_000_000_000;
  resetSubagentRegistryForTests({ persist: false });
  runsTesting.resetActiveEmbeddedRuns();
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lock-stopped-holder-"));
  storePath = path.join(scratch, "sessions.json");
  const rows = Object.fromEntries(
    Object.entries(STORE).map(([key, fields]) => [key, { sessionId: `sid-${key}`, updatedAt: Date.now(), ...fields }]),
  );
  fs.writeFileSync(storePath, JSON.stringify(rows, null, 2), "utf-8");
  const cfg = {
    agents: { defaults: { subagents: { maxSpawnDepth: 3 } } },
    session: { mainKey: "main", scope: "per-sender", store: storePath },
  } as PlayerOneConfig;
  configState.cfg = cfg;
  const dbPath = path.join(scratch, "1p.db");
  setPlayerOneDbPathForTests(dbPath);
  setChatCatalogDbPathForTests(dbPath);
  const insert = getChatCatalogDb().prepare(
    `INSERT INTO session_index (sessionKey, sessionId, agentId, leadKey, rootKey, depth, messageCount, createdAt, updatedAt)
     VALUES (?, ?, 'main', ?, ?, ?, 0, '2026-12-28', '2026-12-28')`,
  );
  for (const [key, lead, depth] of CATALOGUE) {
    insert.run(key, `sid-${key}`, lead, key.startsWith(OTHER_ROOT) || key === OTHER_CHILD ? OTHER_ROOT : MAIN, depth);
  }
  for (const [child, controller] of Object.entries(REGISTRY)) {
    addSubagentRunForTests({
      runId: `run-${child}`,
      childSessionKey: child,
      controllerSessionKey: controller,
      requesterSessionKey: controller,
      requesterDisplayKey: controller,
      label: STORE[child]?.label,
      task: `work for ${child}`,
      cleanup: "keep",
      createdAt: 1,
      startedAt: 1,
    } as SubagentRunRecord);
  }
  setLockServiceDepsForTests({
    now: () => nowMs,
    deliver: async (params) => {
      delivered.push({
        sessionKey: params.sessionKey,
        input: params.input as { kind?: string; type?: string },
      });
      return { deliveryId: `d-${delivered.length}`, status: "queued" };
    },
  });
  releaseStopper = registerSessionStopper({
    stopRuns: () => [],
    cancelHarnessTurn: (sessionKey) => acpLiveTurns.delete(sessionKey),
    quiet: async () => ({ wakes: [], queuedInputs: 0 }),
    recordStop: async () => {},
  });
});

afterEach(() => {
  releaseStopper?.();
  releaseStopper = undefined;
  stopLockService();
  setLockServiceDepsForTests(null);
  resetSubagentRegistryForTests({ persist: false });
  runsTesting.resetActiveEmbeddedRuns();
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  configState.cfg = undefined;
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("stop result held-locks reporting and ancestor release of stopped holder locks", () => {
  it("keeps the cleared lock tool description and claim_id wording", () => {
    const tool = createLockTool({ sessionKey: MANAGER, sandboxed: false, runId: "run-mgr" });
    expect(tool.description).toContain(
      "release frees your own claim or leaves the queue, or with claim_id frees the claim of a stopped session below you;",
    );
    const props = (tool.parameters as { properties: Record<string, { description?: string }> }).properties;
    expect(props.claim_id.description).toBe(
      "break: only this claim, from status. release: the claim of a stopped session below you, from status or the stop's result.",
    );
  });

  it("names held locks in kill and kill-all results and omits the line when none are held", async () => {
    const harnessLock = createLockTool({ sessionKey: HARNESS, sandboxed: false, runId: "run-harness" });
    const claim = details(
      await harnessLock.execute("c1", {
        action: "claim",
        resource: "machine:runner-1",
        reason: "build",
        ttl_minutes: 30,
      }),
    );
    const claimId = String(claim.claimId);

    const mgrSubagents = createSubagentsTool({ agentSessionKey: MANAGER, sandboxed: false, runId: "run-mgr" });
    const killed = details(await mgrSubagents.execute("k1", { action: "kill", target: HARNESS }));
    expect(killed).toMatchObject({
      heldLocks: [{ resource: "machine:runner-1", claimId, sessionKey: HARNESS, label: "harness-coder" }],
    });
    expect(String(killed.text)).toContain(
      `Locks still held: machine:runner-1 ("harness-coder", claim_id ${claimId}). Stopping a session doesn't end work it started on another machine. Once nothing of it runs there, free the lock with lock(action:"release", resource:..., claim_id:...).`,
    );

    // Kill a session holding no locks: no heldLocks field and no line.
    const killedIdle = details(await mgrSubagents.execute("k2", { action: "kill", target: WORKER }));
    expect(killedIdle.heldLocks).toBeUndefined();
    expect(String(killedIdle.text)).not.toContain("Locks still held:");

    // Kill-all from MAIN while SIBLING holds a lock reports it too.
    const siblingLock = createLockTool({ sessionKey: SIBLING, sandboxed: false, runId: "run-sib" });
    const sibClaim = details(
      await siblingLock.execute("c2", {
        action: "claim",
        resource: "machine:runner-2",
        reason: "tests",
        ttl_minutes: 30,
      }),
    );
    const sibClaimId = String(sibClaim.claimId);
    const mainSubagents = createSubagentsTool({ agentSessionKey: MAIN, sandboxed: false, runId: "run-main" });
    const killedAll = details(await mainSubagents.execute("k3", { action: "kill", target: "all" }));
    expect(killedAll.heldLocks).toEqual(
      expect.arrayContaining([
        { resource: "machine:runner-2", claimId: sibClaimId, sessionKey: SIBLING, label: "sibling" },
      ]),
    );
    expect(String(killedAll.text)).toContain(`machine:runner-2 ("sibling", claim_id ${sibClaimId})`);
  });

  it("lets a session above release a stopped holder's lock, grants it to the next waiter, and never wakes the stopped holder", async () => {
    const harnessLock = createLockTool({ sessionKey: HARNESS, sandboxed: false, runId: "run-harness" });
    const waiterLock = createLockTool({ sessionKey: WAITER, sandboxed: false, runId: "run-waiter" });
    const claimed = details(
      await harnessLock.execute("c1", {
        action: "claim",
        resource: "machine:runner-1",
        reason: "build",
        ttl_minutes: 30,
      }),
    );
    const claimId = String(claimed.claimId);
    expect(
      details(
        await waiterLock.execute("w1", {
          action: "wait",
          resource: "machine:runner-1",
          reason: "next",
          ttl_minutes: 30,
        }),
      ).status,
    ).toBe("queued");

    // Stop the harness so it is halted with no live run.
    const mgrSubagents = createSubagentsTool({ agentSessionKey: MANAGER, sandboxed: false, runId: "run-mgr" });
    await mgrSubagents.execute("k1", { action: "kill", target: HARNESS });
    delivered.length = 0;

    // MAIN (ancestor two levels up, descendants reach) releases HARNESS's held claim.
    const mainLock = createLockTool({ sessionKey: MAIN, sandboxed: false, runId: "run-main" });
    const released = details(
      await mainLock.execute("r1", { action: "release", resource: "machine:runner-1", claim_id: claimId }),
    );
    expect(released).toMatchObject({ status: "released" });
    expect(released.holders).toEqual([expect.objectContaining({ session: WAITER, resource: "machine:runner-1" })]);
    expect(released.queue).toEqual([]);
    // Only the waiter receives a grant notice; the stopped harness is never woken.
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.sessionKey).toBe(WAITER);
    expect(delivered.some((d) => d.sessionKey === HARNESS)).toBe(false);
  });

  it("never releases a lock that has already passed on to another holder", async () => {
    const harnessLock = createLockTool({ sessionKey: HARNESS, sandboxed: false, runId: "run-harness" });
    const waiterLock = createLockTool({ sessionKey: WAITER, sandboxed: false, runId: "run-waiter" });
    const claimed = details(
      await harnessLock.execute("c1", {
        action: "claim",
        resource: "machine:runner-1",
        reason: "build",
        ttl_minutes: 10,
      }),
    );
    const oldClaimId = String(claimed.claimId);
    await waiterLock.execute("w1", { action: "wait", resource: "machine:runner-1", reason: "next", ttl_minutes: 30 });

    const mgrSubagents = createSubagentsTool({ agentSessionKey: MANAGER, sandboxed: false, runId: "run-mgr" });
    await mgrSubagents.execute("k1", { action: "kill", target: HARNESS });

    // Time passes so HARNESS's claim expires and WAITER takes over.
    nowMs += 11 * 60_000;
    const statusAfterExpiry = details(
      await waiterLock.execute("s1", { action: "status", resource: "machine:runner-1" }),
    );
    expect(statusAfterExpiry.holders).toEqual([expect.objectContaining({ session: WAITER })]);

    // MANAGER tries to release using HARNESS's old claim_id: returns not-held and leaves WAITER's claim intact.
    const mgrLock = createLockTool({ sessionKey: MANAGER, sandboxed: false, runId: "run-mgr" });
    const result = details(
      await mgrLock.execute("r1", { action: "release", resource: "machine:runner-1", claim_id: oldClaimId }),
    );
    expect(result.status).toBe("not-held");
    expect(result.holders).toEqual([expect.objectContaining({ session: WAITER })]);
  });

  it("refuses a sibling, a session below, an outsider, and narrowed children reach on a grandchild", async () => {
    const workerLock = createLockTool({ sessionKey: WORKER, sandboxed: false, runId: "run-worker" });
    const claimed = details(
      await workerLock.execute("c1", {
        action: "claim",
        resource: "machine:runner-1",
        reason: "work",
        ttl_minutes: 30,
      }),
    );
    const claimId = String(claimed.claimId);

    const mgrSubagents = createSubagentsTool({ agentSessionKey: MANAGER, sandboxed: false, runId: "run-mgr" });
    await mgrSubagents.execute("k1", { action: "kill", target: WORKER });

    const expectedError =
      "Only a session above the holder can release its lock, once the holder is stopped. Ask its manager or the operator, or wait for the claim to time out.";

    for (const ctx of [
      { sessionKey: SIBLING, sandboxed: false, runId: "run-sib" },
      { sessionKey: BELOW, sandboxed: false, runId: "run-below" },
      { sessionKey: OTHER_ROOT, sandboxed: false, runId: "run-other" },
      // MAIN without runId has narrowed `children` reach, so grandchild WORKER is out of reach.
      { sessionKey: MAIN, sandboxed: false },
    ]) {
      const tool = createLockTool(ctx);
      const res = details(
        await tool.execute("r", { action: "release", resource: "machine:runner-1", claim_id: claimId }),
      );
      expect(res).toMatchObject({ status: "error", error: "lock_not_above_holder", message: expectedError });
    }

    // Worker's claim is still held.
    const status = details(await workerLock.execute("s1", { action: "status", resource: "machine:runner-1" }));
    expect(status.holders).toEqual([expect.objectContaining({ claimId, session: WORKER })]);
  });

  it("refuses when the holder is not stopped or still has a live run", async () => {
    const expectedError =
      "The holder isn't stopped, or its run hasn't ended yet. Stop it first, or wait for the claim to time out.";
    const mgrLock = createLockTool({ sessionKey: MANAGER, sandboxed: false, runId: "run-mgr" });

    // 1. Unstopped holder (WORKER has no haltedAt).
    const workerLock = createLockTool({ sessionKey: WORKER, sandboxed: false, runId: "run-worker" });
    const workerClaim = details(
      await workerLock.execute("c1", {
        action: "claim",
        resource: "machine:runner-1",
        reason: "work",
        ttl_minutes: 30,
      }),
    );
    const workerClaimId = String(workerClaim.claimId);
    const unstopped = details(
      await mgrLock.execute("r1", { action: "release", resource: "machine:runner-1", claim_id: workerClaimId }),
    );
    expect(unstopped).toMatchObject({ status: "error", error: "lock_holder_active", message: expectedError });

    // 2. Halted holder that still has an active embedded run.
    const mgrSubagents = createSubagentsTool({ agentSessionKey: MANAGER, sandboxed: false, runId: "run-mgr" });
    await mgrSubagents.execute("k1", { action: "kill", target: WORKER });
    setActiveEmbeddedRun(`sid-${WORKER}`, activeHandle(), WORKER, "main");
    const stillEmbedded = details(
      await mgrLock.execute("r2", { action: "release", resource: "machine:runner-1", claim_id: workerClaimId }),
    );
    expect(stillEmbedded).toMatchObject({ status: "error", error: "lock_holder_active", message: expectedError });
    runsTesting.resetActiveEmbeddedRuns();

    // 3. Halted harness whose ACP turn is still live.
    const harnessLock = createLockTool({ sessionKey: HARNESS, sandboxed: false, runId: "run-harness" });
    const harnessClaim = details(
      await harnessLock.execute("c2", {
        action: "claim",
        resource: "machine:runner-2",
        reason: "work",
        ttl_minutes: 30,
      }),
    );
    const harnessClaimId = String(harnessClaim.claimId);
    await SessionStore.update(storePath, HARNESS, async (current) => {
      current.haltedAt = Date.now();
      current.haltedBy = MANAGER;
      return current;
    });
    acpLiveTurns.add(HARNESS);
    const stillAcp = details(
      await mgrLock.execute("r3", { action: "release", resource: "machine:runner-2", claim_id: harnessClaimId }),
    );
    expect(stillAcp).toMatchObject({ status: "error", error: "lock_holder_active", message: expectedError });

    // Once the ACP turn finishes, MANAGER can release it.
    acpLiveTurns.delete(HARNESS);
    const freed = details(
      await mgrLock.execute("r4", { action: "release", resource: "machine:runner-2", claim_id: harnessClaimId }),
    );
    expect(freed.status).toBe("released");
  });

  it("refuses a replaced lead and allows the new lead from the current session store", async () => {
    const workerLock = createLockTool({ sessionKey: WORKER, sandboxed: false, runId: "run-worker" });
    const claimed = details(
      await workerLock.execute("c1", {
        action: "claim",
        resource: "machine:runner-1",
        reason: "work",
        ttl_minutes: 30,
      }),
    );
    const claimId = String(claimed.claimId);

    // Stop WORKER while MANAGER is still its lead, then replace its lead with NEW_MANAGER in the session store
    // (the subagent registry still carries MANAGER as the original spawner).
    const mgrSubagents = createSubagentsTool({ agentSessionKey: MANAGER, sandboxed: false, runId: "run-mgr" });
    await mgrSubagents.execute("k1", { action: "kill", target: WORKER });
    await SessionStore.update(storePath, WORKER, async (current) => {
      current.reportsTo = NEW_MANAGER;
      return current;
    });

    const oldLead = createLockTool({ sessionKey: MANAGER, sandboxed: false, runId: "run-mgr" });
    const refused = details(
      await oldLead.execute("r1", { action: "release", resource: "machine:runner-1", claim_id: claimId }),
    );
    expect(refused).toMatchObject({
      status: "error",
      error: "lock_not_above_holder",
      message:
        "Only a session above the holder can release its lock, once the holder is stopped. Ask its manager or the operator, or wait for the claim to time out.",
    });

    // NEW_MANAGER succeeds even with narrowed `children` reach (no runId) because it is the current direct lead.
    const newLead = createLockTool({ sessionKey: NEW_MANAGER, sandboxed: false });
    const freed = details(
      await newLead.execute("r2", { action: "release", resource: "machine:runner-1", claim_id: claimId }),
    );
    expect(freed.status).toBe("released");
  });

  it.each([
    ["one of a cycle pair, over the other", CYCLE_A, CYCLE_B],
    ["a chat, over a scheduled run its stored link names it as spawner of", MANAGER, SCHEDULED],
  ])("refuses release where stored links fail the ancestry check: %s", async (_name, caller, target) => {
    const targetLock = createLockTool({ sessionKey: target, sandboxed: false, runId: "run-target" });
    const claimed = details(
      await targetLock.execute("c1", {
        action: "claim",
        resource: "machine:runner-1",
        reason: "work",
        ttl_minutes: 30,
      }),
    );
    const claimId = String(claimed.claimId);
    await SessionStore.update(storePath, target, async (current) => {
      current.haltedAt = Date.now();
      current.haltedBy = caller;
      return current;
    });

    const callerLock = createLockTool({ sessionKey: caller, sandboxed: false, runId: "run-caller" });
    const res = details(
      await callerLock.execute("r1", { action: "release", resource: "machine:runner-1", claim_id: claimId }),
    );
    expect(res).toMatchObject({
      status: "error",
      error: "lock_not_above_holder",
      message:
        "Only a session above the holder can release its lock, once the holder is stopped. Ask its manager or the operator, or wait for the claim to time out.",
    });
  });

  it("keeps the lock when the holder resumes between the pre-check and the release transaction", async () => {
    const harnessLock = createLockTool({ sessionKey: HARNESS, sandboxed: false, runId: "run-harness" });
    const waiterLock = createLockTool({ sessionKey: WAITER, sandboxed: false, runId: "run-waiter" });
    const claimed = details(
      await harnessLock.execute("c1", {
        action: "claim",
        resource: "machine:runner-1",
        reason: "build",
        ttl_minutes: 30,
      }),
    );
    const claimId = String(claimed.claimId);
    await waiterLock.execute("w1", { action: "wait", resource: "machine:runner-1", reason: "next", ttl_minutes: 30 });

    const mgrSubagents = createSubagentsTool({ agentSessionKey: MANAGER, sandboxed: false, runId: "run-mgr" });
    await mgrSubagents.execute("k1", { action: "kill", target: HARNESS });
    delivered.length = 0;

    // Resume HARNESS after the lock tool's pre-check has passed and before releaseLock enters its DB transaction.
    locksThrow.beforeRelease = async () => {
      await SessionStore.update(storePath, HARNESS, async (current) => {
        current.haltedAt = undefined;
        return current;
      });
      acpLiveTurns.add(HARNESS);
    };

    const mgrLock = createLockTool({ sessionKey: MANAGER, sandboxed: false, runId: "run-mgr" });
    const result = details(
      await mgrLock.execute("r1", {
        action: "release",
        resource: "machine:runner-1",
        claim_id: claimId,
      }),
    );
    expect(result).toMatchObject({
      status: "error",
      error: "lock_holder_active",
      message:
        "The holder isn't stopped, or its run hasn't ended yet. Stop it first, or wait for the claim to time out.",
    });
    const status = details(await harnessLock.execute("s1", { action: "status", resource: "machine:runner-1" }));
    expect(status.holders).toEqual([expect.objectContaining({ claimId, session: HARNESS })]);
    expect(delivered).toEqual([]);
  });

  it("lets a lead release a stopped coding agent's lock when leftover acp.state is still running after a restart", async () => {
    const harnessLock = createLockTool({ sessionKey: HARNESS, sandboxed: false, runId: "run-harness" });
    const claimed = details(
      await harnessLock.execute("c1", {
        action: "claim",
        resource: "machine:runner-1",
        reason: "build",
        ttl_minutes: 30,
      }),
    );
    const claimId = String(claimed.claimId);

    await SessionStore.update(storePath, HARNESS, async (current) => {
      current.haltedAt = Date.now();
      current.haltedBy = MANAGER;
      current.acp = { agent: "codex", mode: "persistent", state: "running" } as SessionEntry["acp"];
      return current;
    });
    // No live turn in AcpSessionManager after restart (`acpLiveTurns` is empty).
    const mgrLock = createLockTool({ sessionKey: MANAGER, sandboxed: false, runId: "run-mgr" });
    const freed = details(
      await mgrLock.execute("r1", { action: "release", resource: "machine:runner-1", claim_id: claimId }),
    );
    expect(freed.status).toBe("released");
  });

  it("warns in the stop result when held locks could not be read", async () => {
    locksThrow.enabled = true;
    const mgrSubagents = createSubagentsTool({ agentSessionKey: MANAGER, sandboxed: false, runId: "run-mgr" });
    const killed = details(await mgrSubagents.execute("k1", { action: "kill", target: HARNESS }));
    expect(killed.heldLocks).toBeUndefined();
    expect(killed.heldLocksUnreadable).toBe(true);
    expect(String(killed.text)).toContain(
      'Could not read which locks the stopped sessions still hold; check with lock(action:"status").',
    );
  });
});
