/**
 * A coding harness's `journal` and `lock` on the Player One MCP: the agent
 * tools themselves, run as the session its credential was bound to, through
 * the MCP answer path (`runMcpSessionTool`). The journal and the lock pool are
 * real, on their own databases; the session rows are a small arc, read where
 * the journal's identity and the lock's holder read them; the session's
 * standing is doubled (`harness-session/standing.test.ts` has its own).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { holdHarnessTurnOrigin, resetHarnessTurnOriginsForTests } from "../../acp/control-plane/harness-turn-origin.js";
import type { DeliverSessionInputParams } from "../../agents/session-input/types.js";
import { loadConfig } from "../../config/config.js";
import { resolveStorePath } from "../../config/sessions/paths.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import {
  clearSessionStoreCacheForTest,
  deleteSessionStoreEntries,
  upsertSessionStoreEntry,
} from "../../config/sessions/store.js";
import { setJournalDbPathForTests } from "../../journal/database.js";
import { JOURNAL_LIMITS } from "../../journal/fields.js";
import { setLockServiceDepsForTests } from "../../locks/service-state.js";
import { claimLock, releaseLock } from "../../locks/service.js";
import { stopLockService } from "../../locks/sweeper.js";
import { readLockClaim } from "../../locks/validate.js";
import { setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import type { HarnessSessionPrincipal } from "../harness-session/credential.js";
import { harnessSessionActor } from "../session-actor.js";
import { runMcpSessionTool } from "../tool-runner.js";

// Hoisted, since the mocks below read them whenever their module is first imported.
const arc = vi.hoisted(() => {
  const main = "agent:main:main";
  const manager = "agent:main:subagent:build-manager";
  const harness = "agent:claude:acp:11111111-1111-4111-8111-111111111111";
  const division = "div-ab12";
  const rows: Record<string, Record<string, unknown>> = {
    [main]: { sessionId: "s-main", label: "main" },
    [manager]: {
      sessionId: "s-manager",
      label: "build-manager",
      spawnedBy: main,
      role: "manager",
      arcTeamsLed: [division],
    },
    [harness]: { sessionId: "s-harness", label: "lc-harness", spawnedBy: manager, role: "worker", arcTeam: division },
  };
  return { manager, harness, division, rows, standing: { ok: true } };
});
const { manager: MANAGER, harness: HARNESS, division: DIVISION } = arc;

vi.mock("../harness-session/standing.js", () => ({
  readHarnessSessionStanding: () =>
    arc.standing.ok ? { ok: true, displayName: "lc-harness" } : { ok: false, reason: "session_gone" },
}));
vi.mock("../../gateway/session-utils.lookup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/session-utils.lookup.js")>()),
  loadSessionEntry: (sessionKey: string) => {
    const canonicalKey = sessionKey.trim().toLowerCase();
    return { canonicalKey, entry: arc.rows[canonicalKey] };
  },
}));
vi.mock("../../sessions/arc-team-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/arc-team-store.js")>()),
  readArcTeamEntryFromStore: (sessionKey: string) => arc.rows[sessionKey.trim().toLowerCase()] ?? null,
}));

const { SESSION_JOURNAL_TOOL, SESSION_LOCK_TOOL } = await import("./session-arc.js");

const session: HarnessSessionPrincipal = {
  credentialId: "hs_test",
  sessionKey: HARNESS,
  agentId: "claude",
  starterSessionKey: MANAGER,
  agent: "claude",
};

let scratch = "";
let delivered: DeliverSessionInputParams[] = [];
let releaseOwnerTurn: (() => void) | undefined;

beforeAll(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-session-arc-"));
  setJournalDbPathForTests(path.join(scratch, "journal.db"));
  setSessionsDbPathForTests(path.join(scratch, "sessions.db"));
});

afterAll(() => {
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  setJournalDbPathForTests(null);
  fs.rmSync(scratch, { recursive: true, force: true });
});

beforeEach(() => {
  arc.standing.ok = true;
  resetHarnessTurnOriginsForTests();
  releaseOwnerTurn = holdHarnessTurnOrigin({
    sessionKey: HARNESS,
    runId: "run-session-arc-owner",
    origin: { origin: "operator", passedOn: false },
  });
  setPlayerOneDbPathForTests(path.join(scratch, `1p-${Date.now()}-${Math.random()}.db`));
  delivered = [];
  setLockServiceDepsForTests({
    deliver: async (params) => {
      delivered.push(params);
      return { deliveryId: `d${delivered.length}`, status: "queued" };
    },
  });
});

afterEach(() => {
  releaseOwnerTurn?.();
  releaseOwnerTurn = undefined;
  resetHarnessTurnOriginsForTests();
  stopLockService();
  setLockServiceDepsForTests(null);
  setPlayerOneDbPathForTests(null);
});

async function call(tool: typeof SESSION_JOURNAL_TOOL, args: Record<string, unknown>) {
  // As the MCP server does: the arguments are parsed against the tool's schema first.
  const parsed = z.object(tool.inputSchema).safeParse(args);
  if (!parsed.success) {
    throw new Error(`arguments refused: ${parsed.error.message}`);
  }
  return await runMcpSessionTool({ tool, actor: harnessSessionActor(session), args: parsed.data });
}

describe("a harness session's journal on the MCP", () => {
  it("writes as the harness's own session, stamped with its manager and its division, and reads it back", async () => {
    const written = await call(SESSION_JOURNAL_TOOL, {
      action: "write",
      kind: "event",
      scale: "task",
      urgency: "routine",
      status: "active",
      note: "Started the parser rewrite",
      files: ["src/parser.ts"],
    });
    expect(written.isError, JSON.stringify(written)).toBeFalsy();
    expect(written.structuredContent).toMatchObject({ written: true, who: "lc-harness" });

    const read = await call(SESSION_JOURNAL_TOOL, { action: "read", scope: "tree" });
    expect(read.isError, JSON.stringify(read)).toBeFalsy();
    const entries = (read.structuredContent as { entries: Array<Record<string, unknown>> }).entries;
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      who: "lc-harness",
      session: HARNESS,
      role: "worker",
      manager: MANAGER,
      status: "active",
      note: "Started the parser rewrite",
      files: ["src/parser.ts"],
    });
    expect(entries[0]?.divisions).toContain(DIVISION);
  });

  it("keeps a harness session's task id as given", async () => {
    const written = await call(SESSION_JOURNAL_TOOL, {
      action: "write",
      kind: "status",
      scale: "task",
      urgency: "routine",
      status: "completed",
      taskId: "T-7",
      note: "Parser done",
    });
    expect(written.isError, JSON.stringify(written)).toBeFalsy();
    const read = await call(SESSION_JOURNAL_TOOL, { action: "read", scope: "tree", taskId: "T-7" });
    const entries = (read.structuredContent as { entries: Array<Record<string, unknown>> }).entries;
    expect(entries).toEqual([expect.objectContaining({ taskId: "T-7", status: "completed", note: "Parser done" })]);
  });

  it("answers the journal's own refusal as a tool error, and writes nothing for a session that no longer stands", async () => {
    const missing = await call(SESSION_JOURNAL_TOOL, { action: "write", kind: "status", note: "half" });
    expect(missing.isError).toBe(true);
    expect(missing.structuredContent).toMatchObject({ code: "invalid_argument" });

    arc.standing.ok = false;
    const refused = await call(SESSION_JOURNAL_TOOL, {
      action: "write",
      kind: "status",
      scale: "task",
      urgency: "routine",
      status: "stopped",
      note: "Should not land",
    });
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent).toMatchObject({ code: "unavailable" });
    arc.standing.ok = true;
    const read = await call(SESSION_JOURNAL_TOOL, { action: "read", scope: "tree", text: "Should not land" });
    expect((read.structuredContent as { entries: unknown[] }).entries).toEqual([]);
  });
  it("writes a headline, which comes back on the entry", async () => {
    const written = await call(SESSION_JOURNAL_TOOL, {
      action: "write",
      kind: "status",
      scale: "task",
      urgency: "major",
      status: "waiting",
      note: "Ready to merge",
      headline: "Waits on the operator: merge",
      taskId: "T-headline",
    });
    expect(written.isError, JSON.stringify(written)).toBeFalsy();
    const read = await call(SESSION_JOURNAL_TOOL, { action: "read", scope: "tree", taskId: "T-headline" });
    const entries = (read.structuredContent as { entries: Array<Record<string, unknown>> }).entries;
    expect(entries[0]).toMatchObject({ headline: "Waits on the operator: merge" });
  });
});

describe("a harness session's lock on the MCP", () => {
  it("claims in the harness's own name and division, shows it held, and releases it", async () => {
    const claimed = await call(SESSION_LOCK_TOOL, {
      action: "claim",
      resource: "test-runner",
      reason: "parser tests",
      ttl_minutes: 15,
    });
    expect(claimed.isError, JSON.stringify(claimed)).toBeFalsy();
    expect(claimed.structuredContent).toMatchObject({ status: "held", resource: "test-runner" });

    const status = await call(SESSION_LOCK_TOOL, { action: "status", resource: "test-runner" });
    expect((status.structuredContent as { holders: unknown[] }).holders).toEqual([
      expect.objectContaining({ session: HARNESS, agent: "claude", division: DIVISION, reason: "parser tests" }),
    ]);

    const released = await call(SESSION_LOCK_TOOL, { action: "release", resource: "test-runner" });
    expect(released.isError, JSON.stringify(released)).toBeFalsy();
    const after = await call(SESSION_LOCK_TOOL, { action: "status", resource: "test-runner" });
    expect(after.structuredContent).toMatchObject({ holders: [], queue: [] });
  });

  it("waits for a busy lock in the harness's own name, and the grant is delivered to the harness's session", async () => {
    const other = { sessionKey: "agent:main:subagent:other-coder", agentId: "main" };
    const otherClaim = readLockClaim({ resource: "test-runner", reason: "other tests", ttl_minutes: 30 });
    if ("error" in otherClaim) {
      throw new Error(otherClaim.error);
    }
    await claimLock(other, otherClaim, { queue: false });

    const waited = await call(SESSION_LOCK_TOOL, {
      action: "wait",
      resource: "test-runner",
      reason: "parser tests",
      ttl_minutes: 15,
      wait_minutes: 30,
    });
    expect(waited.isError, JSON.stringify(waited)).toBeFalsy();
    expect(waited.structuredContent).toMatchObject({ status: "queued", resource: "test-runner", position: 1 });
    expect(delivered).toEqual([]);

    await releaseLock(other.sessionKey, "test-runner");
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({
      sessionKey: HARNESS,
      input: { kind: "system", type: "lock", data: { event: "granted", resource: "test-runner" } },
    });
    const status = await call(SESSION_LOCK_TOOL, { action: "status", resource: "test-runner" });
    expect((status.structuredContent as { holders: unknown[] }).holders).toEqual([
      expect.objectContaining({ session: HARNESS, reason: "parser tests" }),
    ]);
  });

  it("offers no break, a harness's turn never being the operator's, and no on_expire, since a notice never cuts its turn", () => {
    const schema = z.object(SESSION_LOCK_TOOL.inputSchema);
    expect(schema.safeParse({ action: "break", resource: "test-runner", reason: "x" }).success).toBe(false);
    for (const left of ["on_expire", "claim_id"]) {
      expect(Object.keys(SESSION_LOCK_TOOL.inputSchema)).not.toContain(left);
    }
  });

  it("keeps the agent tools' own bounds through the schema conversion", () => {
    const lock = z.object(SESSION_LOCK_TOOL.inputSchema);
    const claimFor = (minutes: number) => ({ action: "claim", resource: "runner", reason: "x", ttl_minutes: minutes });
    expect(lock.safeParse(claimFor(15)).success).toBe(true);
    expect(lock.safeParse(claimFor(0)).success).toBe(false);
    const journal = z.object(SESSION_JOURNAL_TOOL.inputSchema);
    expect(journal.safeParse({ action: "write", note: "x".repeat(JOURNAL_LIMITS.noteInputChars + 1) }).success).toBe(
      false,
    );
    expect(journal.safeParse({ action: "write", status: "maybe" }).success).toBe(false);
  });

  it("allows journal and lock on an owner coding turn and refuses both on outside or unstamped turns", async () => {
    // Owner active coding turn keeps journal and lock working.
    const ownerWrite = await call(SESSION_JOURNAL_TOOL, {
      action: "write",
      kind: "event",
      scale: "task",
      urgency: "routine",
      status: "active",
      note: "Owner coding progress",
    });
    expect(ownerWrite.isError, JSON.stringify(ownerWrite)).toBeFalsy();
    const ownerRead = await call(SESSION_JOURNAL_TOOL, { action: "read", scope: "all", project: "all" });
    expect(ownerRead.isError, JSON.stringify(ownerRead)).toBeFalsy();
    const ownerClaim = await call(SESSION_LOCK_TOOL, {
      action: "claim",
      resource: "owner-runner",
      reason: "owner check",
      ttl_minutes: 10,
    });
    expect(ownerClaim.isError, JSON.stringify(ownerClaim)).toBeFalsy();
    const ownerRelease = await call(SESSION_LOCK_TOOL, { action: "release", resource: "owner-runner" });
    expect(ownerRelease.isError, JSON.stringify(ownerRelease)).toBeFalsy();

    // Active outside turn refuses both journal and lock.
    releaseOwnerTurn?.();
    releaseOwnerTurn = undefined;
    resetHarnessTurnOriginsForTests();
    const releaseOutside = holdHarnessTurnOrigin({
      sessionKey: HARNESS,
      runId: "run-session-arc-outside",
      origin: { origin: "remote", passedOn: true },
    });
    try {
      const outsideRead = await call(SESSION_JOURNAL_TOOL, { action: "read", scope: "all", project: "all" });
      expect(outsideRead.isError).toBe(true);
      expect(outsideRead.structuredContent).toMatchObject({ code: "unavailable", reason: "outside_turn" });

      const outsideWrite = await call(SESSION_JOURNAL_TOOL, {
        action: "write",
        kind: "event",
        scale: "task",
        urgency: "routine",
        status: "active",
        note: "Outside note",
      });
      expect(outsideWrite.isError).toBe(true);
      expect(outsideWrite.structuredContent).toMatchObject({ code: "unavailable", reason: "outside_turn" });

      const outsideClaim = await call(SESSION_LOCK_TOOL, {
        action: "claim",
        resource: "outside-runner",
        reason: "outside",
        ttl_minutes: 10,
      });
      expect(outsideClaim.isError).toBe(true);
      expect(outsideClaim.structuredContent).toMatchObject({ code: "unavailable", reason: "outside_turn" });

      const outsideStatus = await call(SESSION_LOCK_TOOL, { action: "status", resource: "outside-runner" });
      expect(outsideStatus.isError).toBe(true);
      expect(outsideStatus.structuredContent).toMatchObject({ code: "unavailable", reason: "outside_turn" });
    } finally {
      releaseOutside();
    }

    // Between turns after an unstamped/outside turn settles, both journal and lock stay refused.
    const betweenJournal = await call(SESSION_JOURNAL_TOOL, { action: "read", scope: "all" });
    expect(betweenJournal.isError).toBe(true);
    expect(betweenJournal.structuredContent).toMatchObject({ code: "unavailable", reason: "outside_turn" });
    const betweenLock = await call(SESSION_LOCK_TOOL, { action: "status", resource: "outside-runner" });
    expect(betweenLock.isError).toBe(true);
    expect(betweenLock.structuredContent).toMatchObject({ code: "unavailable", reason: "outside_turn" });
  });

  it("allows journal and lock during a turn, between turns, and after restart for coding agents started by an owner agent or owner scheduled job", async () => {
    const storePath = resolveStorePath(loadConfig().session?.store, { agentId: "claude" });
    const verifyJournalAndLock = async (label: string) => {
      const write = await call(SESSION_JOURNAL_TOOL, {
        action: "write",
        kind: "event",
        scale: "task",
        urgency: "routine",
        status: "active",
        note: `Progress ${label}`,
      });
      expect(write.isError, `${label} journal write: ${JSON.stringify(write)}`).toBeFalsy();
      const read = await call(SESSION_JOURNAL_TOOL, { action: "read", scope: "all", project: "all" });
      expect(read.isError, `${label} journal read: ${JSON.stringify(read)}`).toBeFalsy();
      const resource = `runner-${label}`;
      const claim = await call(SESSION_LOCK_TOOL, { action: "claim", resource, reason: label, ttl_minutes: 10 });
      expect(claim.isError, `${label} lock claim: ${JSON.stringify(claim)}`).toBeFalsy();
      const release = await call(SESSION_LOCK_TOOL, { action: "release", resource });
      expect(release.isError, `${label} lock release: ${JSON.stringify(release)}`).toBeFalsy();
    };

    const scheduledMakers = { "owner-job-1": { makerSessionKey: "agent:main:main" } };
    const cases = [
      {
        label: "owner-agent",
        row: { sessionId: "s-harness", updatedAt: Date.now(), messageOrigin: "operator" as const, spawnedBy: MANAGER },
        turnOrigin: { origin: "operator" as const, passedOn: true },
      },
      {
        label: "owner-scheduled-job",
        row: {
          sessionId: "s-harness",
          updatedAt: Date.now(),
          messageOrigin: "operator" as const,
          spawnedBy: "agent:main:cron:owner-job-1",
          scheduledJobs: ["owner-job-1"],
          scheduledJobMakers: scheduledMakers,
        },
        turnOrigin: {
          origin: "operator" as const,
          passedOn: true,
          scheduledJobs: ["owner-job-1"],
          scheduledJobMakers: scheduledMakers,
        },
      },
    ];

    releaseOwnerTurn?.();
    releaseOwnerTurn = undefined;
    try {
      for (const entry of cases) {
        resetHarnessTurnOriginsForTests();
        clearSessionStoreCacheForTest();
        await upsertSessionStoreEntry({ storePath, sessionKey: HARNESS, entry: entry.row });

        // During the turn.
        const releaseTurn = holdHarnessTurnOrigin({
          sessionKey: HARNESS,
          runId: `run-${entry.label}`,
          origin: entry.turnOrigin,
        });
        try {
          await verifyJournalAndLock(`${entry.label}-active`);
        } finally {
          releaseTurn();
        }

        // Between turns (in-process after the turn settled).
        await verifyJournalAndLock(`${entry.label}-between`);

        // Between turns after a gateway restart with only the stored row left.
        resetHarnessTurnOriginsForTests();
        clearSessionStoreCacheForTest();
        await verifyJournalAndLock(`${entry.label}-restarted`);
      }
    } finally {
      resetHarnessTurnOriginsForTests();
      await deleteSessionStoreEntries({ storePath, sessionKeys: [HARNESS] });
      clearSessionStoreCacheForTest();
    }
  });
});
