import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeliverSessionInputParams } from "../agents/session-input/types.js";
import { killControlledSubagentRun, resolveSubagentController } from "../agents/subagent-control.js";
import { addSubagentRunForTests, resetSubagentRegistryForTests } from "../agents/subagent-registry.js";
import { closeChatCatalogDbForTests, getChatCatalogDb, setChatCatalogDbPathForTests } from "../chat-catalog/store.js";
import { clearConfigCache } from "../config/config.js";
import { SessionStore } from "../config/sessions/session-store.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { checkRunNoticeSessionLive } from "../gateway/run-notice-liveness.js";
import { liftSessionHalt } from "../gateway/session-lifecycle-state.js";
import { registerSessionStopper } from "../gateway/session-run-stop.js";
import { loadSessionEntry } from "../gateway/session-utils.lookup.js";
import { dispatchRegistryEndpoint, type RegistryDispatchDeps } from "../gateway/webhook-dispatch.js";
import {
  createEndpoint,
  getEndpointById,
  listExpiredUnrevokedEndpoints,
  revokeEndpoint,
} from "../infra/webhook-endpoints.js";
import { resolveWaitRef } from "../journal/wait-refs.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { RUN_NOTICE_EXPIRY_SWEEP, sweepExpiredRunNotices } from "./expiry-sweep.js";
import { mintRunNoticeUrl, SESSION_NOTICE_KIND } from "./mint.js";

/**
 * End-to-end tests for T-1212 (halted / ended sessions and run_notice):
 * - Mint 3 notices, halt via oc_subagents kill (`killControlledSubagentRun`),
 *   sweep past expiry -> 0 turns, rows revoked `run_terminated`, manager-stop
 *   notice names the cancelled count.
 * - Pre-existing halted session (sweep guard): mint 3 notices on an already
 *   halted session, sweep past expiry -> 0 turns, rows revoked `run_terminated`,
 *   `evt=run-notice-expired-dropped ... reason=halted` written for each.
 * - Live POST to a halted session's URL -> 410 Gone, 0 turns, row revoked.
 * - Resume after halt (`liftSessionHalt`) -> no old lapse turns, and a newly
 *   minted URL delivers live POSTs and expiry lapses normally.
 * - Journal `waitsOn: { kind: "run" }` shows `"open"` before halt and `"ended"`
 *   after the revoke.
 */

const LEAD = "agent:main:main";
const WORKER = "agent:main:subagent:a2a-runner-98";
const NOW = 1_764_000_000_000;
const EXPIRES_AFTER_DEFAULT = NOW + 6 * 60 * 60_000 + RUN_NOTICE_EXPIRY_SWEEP.graceMs + 1;

let tempRoot = "";
let previousStateDir: string | undefined;
let releaseStopper: (() => void) | undefined;

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-run-notice-halt-"));
  const stateDir = path.join(tempRoot, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  setChatCatalogDbPathForTests(path.join(stateDir, "1p.db"));
  setOrchestrationDbPathForTests(path.join(stateDir, "orchestration.db"));
  clearConfigCache();
  resetSubagentRegistryForTests();
});

afterEach(() => {
  releaseStopper?.();
  releaseStopper = undefined;
  resetSubagentRegistryForTests();
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  clearConfigCache();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

async function seedSession(sessionKey: string, extra: Record<string, unknown> = {}) {
  const loaded = loadSessionEntry(sessionKey);
  await SessionStore.mutate(loaded.storePath, loaded.canonicalKey, (current) => ({
    ...current,
    sessionId: current?.sessionId || `sid-${sessionKey.replace(/[^a-z0-9]/gi, "-")}`,
    updatedAt: NOW,
    ...extra,
  }));
}

function mintFor(sessionKey: string, nowMs = NOW) {
  const minted = mintRunNoticeUrl(
    { sessionKey, agentId: "main" },
    {
      now: () => nowMs,
      publicBaseUrl: () => "https://arc.example.test",
      create: createEndpoint,
    },
  );
  if (!minted.ok) {
    throw new Error(`mint failed: ${minted.message}`);
  }
  const ep = getEndpointById(minted.id);
  if (!ep) {
    throw new Error(`endpoint ${minted.id} missing`);
  }
  return ep;
}

function runSweep(atMs: number) {
  const delivered: DeliverSessionInputParams[] = [];
  const lines: string[] = [];
  const promise = sweepExpiredRunNotices({
    now: () => atMs,
    listExpired: (before, limit) => listExpiredUnrevokedEndpoints(SESSION_NOTICE_KIND, before, limit),
    deliver: async (d) => {
      delivered.push(d);
      return { status: "queued" };
    },
    revoke: (id, reason = "expired") => {
      revokeEndpoint(id, reason, atMs);
    },
    checkSessionLive: checkRunNoticeSessionLive,
    log: { info: (line) => lines.push(line), warn: (line) => lines.push(line) },
  });
  return { promise, delivered, lines };
}

function makeDispatchDeps(deliverSessionNotice: RegistryDispatchDeps["deliverSessionNotice"]): RegistryDispatchDeps {
  return {
    hooksConfig: null,
    deliverSessionNotice,
    checkSessionNoticeTarget: (sessionKey) => checkRunNoticeSessionLive(sessionKey, { ignoreMissing: true }),
    revokeUnavailableSessionNotice: (id) => {
      revokeEndpoint(id, "run_terminated");
    },
    spendEndpoint: (id) => {
      revokeEndpoint(id, "one_shot_fired");
    },
    dispatchNotify: vi.fn(async () => ({ ok: true as const })),
    dispatchAgent: vi.fn(() => "run-1"),
  };
}

describe("T-1212: run_notice cancellation, sweep guard, live POST guard, resume, and journal wait refs", () => {
  it("mint 3 notices, halt via killControlledSubagentRun, sweep past expiry: no turn, rows revoked, manager-stop names count", async () => {
    await seedSession(LEAD, { label: "lead" });
    await seedSession(WORKER, { label: "runner-98", spawnedBy: LEAD, reportsTo: LEAD });

    const stopNotices: Array<{ sessionKey: string; text: string }> = [];
    releaseStopper = registerSessionStopper({
      stopRuns: () => [],
      cancelHarnessTurn: () => false,
      quiet: async () => ({ wakes: [], queuedInputs: 0 }),
      recordStop: async (notice) => {
        stopNotices.push({ sessionKey: notice.sessionKey, text: notice.text });
      },
    });

    const ep1 = mintFor(WORKER);
    const ep2 = mintFor(WORKER);
    const ep3 = mintFor(WORKER);

    const run = {
      runId: "run-worker-98",
      childSessionKey: WORKER,
      requesterSessionKey: LEAD,
      controllerSessionKey: LEAD,
      requesterDisplayKey: "lead",
      task: "run checks",
      cleanup: "keep" as const,
      label: "runner-98",
      createdAt: NOW,
      startedAt: NOW,
    };
    addSubagentRunForTests(run);

    const cfg = loadSessionEntry(LEAD).cfg;
    const controller = resolveSubagentController({
      cfg,
      agentSessionKey: LEAD,
      reach: "descendants",
    });
    const killed = await killControlledSubagentRun({ cfg, controller, entry: run });
    expect(killed.status).toBe("ok");

    for (const ep of [ep1, ep2, ep3]) {
      expect(getEndpointById(ep.id)).toMatchObject({ revokedReason: "run_terminated" });
      expect(getEndpointById(ep.id)?.revokedAt).not.toBeNull();
    }
    expect(stopNotices).toHaveLength(1);
    expect(stopNotices[0]?.text).toContain("The halt cancelled 3 pending run-notice URLs;");

    // Sweeping past expiry delivers zero turns.
    const swept = runSweep(EXPIRES_AFTER_DEFAULT);
    expect(await swept.promise).toEqual({ told: 0, dropped: 0, failed: 0 });
    expect(swept.delivered).toEqual([]);
  });

  it("sweep guard drops 3 unrevoked expired notices on an already-halted session quietly and logs each drop", async () => {
    await seedSession(WORKER, {
      label: "runner-98",
      spawnedBy: LEAD,
      haltedAt: NOW + 1000,
      haltedBy: LEAD,
    });
    const eps = [mintFor(WORKER), mintFor(WORKER), mintFor(WORKER)];

    const swept = runSweep(EXPIRES_AFTER_DEFAULT);
    expect(await swept.promise).toEqual({ told: 0, dropped: 3, failed: 0 });
    expect(swept.delivered).toEqual([]);
    for (const ep of eps) {
      expect(getEndpointById(ep.id)).toMatchObject({
        revokedReason: "run_terminated",
        revokedAt: EXPIRES_AFTER_DEFAULT,
      });
      expect(swept.lines).toContain(`evt=run-notice-expired-dropped endpoint=${ep.id} session=${WORKER} reason=halted`);
    }
  });

  it("refuses a live POST to a halted session's notice URL with 410, delivers no turn, and revokes the row", async () => {
    await seedSession(WORKER, {
      label: "runner-98",
      spawnedBy: LEAD,
      haltedAt: NOW + 1000,
      haltedBy: LEAD,
    });
    const ep = mintFor(WORKER);
    const deliverSessionNotice = vi.fn(async () => ({ status: "queued" }));

    const res = await dispatchRegistryEndpoint(
      {
        endpoint: ep,
        requestName: ep.name,
        rawBody: Buffer.from(JSON.stringify({ status: "pass", rc: 0, runner: "runner-host" })),
        headers: { "content-type": "application/json" },
        token: undefined,
        clientIp: "127.0.0.1",
        url: new URL(`https://arc.example.test/webhooks/${ep.name}`),
      },
      makeDispatchDeps(deliverSessionNotice),
    );

    expect(res).toMatchObject({ status: 410, body: { ok: false, error: "endpoint_gone" } });
    expect(deliverSessionNotice).not.toHaveBeenCalled();
    expect(getEndpointById(ep.id)).toMatchObject({ revokedReason: "run_terminated" });
  });

  it("resuming after halt fires no old lapse turns, while newly minted URLs deliver live POSTs and lapses normally", async () => {
    await seedSession(LEAD, { label: "lead" });
    await seedSession(WORKER, { label: "runner-98", spawnedBy: LEAD, reportsTo: LEAD });

    releaseStopper = registerSessionStopper({
      stopRuns: () => [],
      cancelHarnessTurn: () => false,
      quiet: async () => ({ wakes: [], queuedInputs: 0 }),
      recordStop: async () => {},
    });

    const old1 = mintFor(WORKER, NOW);
    const old2 = mintFor(WORKER, NOW);

    const run = {
      runId: "run-worker-resume",
      childSessionKey: WORKER,
      requesterSessionKey: LEAD,
      controllerSessionKey: LEAD,
      requesterDisplayKey: "lead",
      task: "run checks",
      cleanup: "keep" as const,
      label: "runner-98",
      createdAt: NOW,
      startedAt: NOW,
    };
    addSubagentRunForTests(run);
    const cfg = loadSessionEntry(LEAD).cfg;
    const controller = resolveSubagentController({
      cfg,
      agentSessionKey: LEAD,
      reach: "descendants",
    });
    await killControlledSubagentRun({ cfg, controller, entry: run });
    expect(typeof loadSessionEntry(WORKER).entry?.haltedAt).toBe("number");

    // Resume via the worker's own non-halted lead.
    const lifted = await liftSessionHalt({ sessionKey: WORKER, from: { sessionKey: LEAD } });
    expect(lifted).toBe(true);
    expect(loadSessionEntry(WORKER).entry?.haltedAt).toBeUndefined();

    // Sweeping past old URLs' expiry delivers zero turns.
    const oldSweep = runSweep(EXPIRES_AFTER_DEFAULT);
    expect(await oldSweep.promise).toEqual({ told: 0, dropped: 0, failed: 0 });
    expect(oldSweep.delivered).toEqual([]);
    expect(getEndpointById(old1.id)?.revokedReason).toBe("run_terminated");
    expect(getEndpointById(old2.id)?.revokedReason).toBe("run_terminated");

    // Newly minted URLs after resume work for both live POST and lapse sweep.
    const resumedAt = EXPIRES_AFTER_DEFAULT + 10_000;
    const freshLive = mintFor(WORKER, resumedAt);
    const freshExpire = mintFor(WORKER, resumedAt);

    const deliverPost = vi.fn(async () => ({ status: "queued" }));
    const postRes = await dispatchRegistryEndpoint(
      {
        endpoint: freshLive,
        requestName: freshLive.name,
        rawBody: Buffer.from(JSON.stringify({ status: "pass", rc: 0, runner: "runner-host" })),
        headers: { "content-type": "application/json" },
        token: undefined,
        clientIp: "127.0.0.1",
        url: new URL(`https://arc.example.test/webhooks/${freshLive.name}`),
      },
      makeDispatchDeps(deliverPost),
    );
    expect(postRes).toMatchObject({ status: 200, body: { ok: true, delivered: true } });
    expect(deliverPost).toHaveBeenCalledTimes(1);

    const freshSweepAt = resumedAt + 6 * 60 * 60_000 + RUN_NOTICE_EXPIRY_SWEEP.graceMs + 1;
    const freshSweep = runSweep(freshSweepAt);
    expect(await freshSweep.promise).toEqual({ told: 1, dropped: 0, failed: 0 });
    expect(freshSweep.delivered).toHaveLength(1);
    expect(freshSweep.delivered[0]?.idempotencyKey).toBe(`run-result-expired:${freshExpire.id}`);
  });

  it("an open journal waitsOn:{kind:'run'} shows as ended after halt revokes the notice URL", async () => {
    await seedSession(LEAD, { label: "lead" });
    await seedSession(WORKER, { label: "runner-98", spawnedBy: LEAD, reportsTo: LEAD });
    releaseStopper = registerSessionStopper({
      stopRuns: () => [],
      cancelHarnessTurn: () => false,
      quiet: async () => ({ wakes: [], queuedInputs: 0 }),
      recordStop: async () => {},
    });

    const ep = mintFor(WORKER);
    const wait = { kind: "run" as const, ref: ep.id };
    expect(resolveWaitRef(WORKER, wait, { project: null, nowMs: NOW })).toBe("open");

    const run = {
      runId: "run-worker-wait",
      childSessionKey: WORKER,
      requesterSessionKey: LEAD,
      controllerSessionKey: LEAD,
      requesterDisplayKey: "lead",
      task: "run checks",
      cleanup: "keep" as const,
      label: "runner-98",
      createdAt: NOW,
      startedAt: NOW,
    };
    addSubagentRunForTests(run);
    const cfg = loadSessionEntry(LEAD).cfg;
    const controller = resolveSubagentController({
      cfg,
      agentSessionKey: LEAD,
      reach: "descendants",
    });
    await killControlledSubagentRun({ cfg, controller, entry: run });

    expect(resolveWaitRef(WORKER, wait, { project: null, nowMs: NOW })).toBe("ended");
  });

  // T-1212 review P1: killing a lead's branch while an idle worker below it waits
  // only on a runner's notice URL must halt that worker, tell it the count, and
  // leave a truly finished sibling (0 notices, nothing pending) un-halted.
  it("killing a branch whose idle child holds 2 notices halts the child, names 2 in its stop notice, and leaves a finished sibling un-halted", async () => {
    const BRANCH_LEAD = "agent:main:subagent:a2a-branch-lead";
    const IDLE_CHILD = "agent:main:subagent:a2a-idle-child";
    const DONE_CHILD = "agent:main:subagent:a2a-done-child";

    await seedSession(LEAD, { label: "top-lead" });
    await seedSession(BRANCH_LEAD, { label: "branch-lead", spawnedBy: LEAD, reportsTo: LEAD });
    await seedSession(IDLE_CHILD, {
      label: "idle-child",
      spawnedBy: BRANCH_LEAD,
      reportsTo: BRANCH_LEAD,
    });
    await seedSession(DONE_CHILD, {
      label: "done-child",
      spawnedBy: BRANCH_LEAD,
      reportsTo: BRANCH_LEAD,
    });

    const insert = getChatCatalogDb().prepare(
      `INSERT INTO session_index (sessionKey, sessionId, agentId, leadKey, rootKey, depth, messageCount, createdAt, updatedAt)
       VALUES (?, ?, 'main', ?, ?, ?, 0, '2026-12-12', '2026-12-12')`,
    );
    insert.run(LEAD, "sid-lead", null, LEAD, 0);
    insert.run(BRANCH_LEAD, "sid-branch-lead", LEAD, LEAD, 1);
    insert.run(IDLE_CHILD, "sid-idle-child", BRANCH_LEAD, LEAD, 2);
    insert.run(DONE_CHILD, "sid-done-child", BRANCH_LEAD, LEAD, 2);

    const stopNotices: Array<{ sessionKey: string; text: string }> = [];
    releaseStopper = registerSessionStopper({
      stopRuns: () => [],
      cancelHarnessTurn: () => false,
      quiet: async () => ({ wakes: [], queuedInputs: 0 }),
      recordStop: async (notice) => {
        stopNotices.push({ sessionKey: notice.sessionKey, text: notice.text });
      },
    });

    const ep1 = mintFor(IDLE_CHILD);
    const ep2 = mintFor(IDLE_CHILD);

    const branchRun = {
      runId: "run-branch-lead",
      childSessionKey: BRANCH_LEAD,
      requesterSessionKey: LEAD,
      controllerSessionKey: LEAD,
      requesterDisplayKey: "top-lead",
      task: "coordinate branch",
      cleanup: "keep" as const,
      label: "branch-lead",
      createdAt: NOW,
      startedAt: NOW,
    };
    addSubagentRunForTests(branchRun);

    const cfg = loadSessionEntry(LEAD).cfg;
    const controller = resolveSubagentController({
      cfg,
      agentSessionKey: LEAD,
      reach: "descendants",
    });
    const killed = await killControlledSubagentRun({ cfg, controller, entry: branchRun });
    expect(killed.status).toBe("ok");

    // Idle child with 2 notices is halted, its notices revoked, and its stop notice names 2.
    expect(typeof loadSessionEntry(IDLE_CHILD).entry?.haltedAt).toBe("number");
    for (const ep of [ep1, ep2]) {
      expect(getEndpointById(ep.id)).toMatchObject({ revokedReason: "run_terminated" });
      expect(getEndpointById(ep.id)?.revokedAt).not.toBeNull();
    }
    const childStop = stopNotices.find((n) => n.sessionKey === IDLE_CHILD);
    expect(childStop?.text).toContain("The halt cancelled 2 pending run-notice URLs;");

    // Sweeping past expiry delivers zero turns.
    const swept = runSweep(EXPIRES_AFTER_DEFAULT);
    expect(await swept.promise).toEqual({ told: 0, dropped: 0, failed: 0 });
    expect(swept.delivered).toEqual([]);

    // Finished sibling with 0 notices stays un-halted and gets no stop notice.
    expect(loadSessionEntry(DONE_CHILD).entry?.haltedAt).toBeUndefined();
    expect(stopNotices.find((n) => n.sessionKey === DONE_CHILD)).toBeUndefined();
  });
});
