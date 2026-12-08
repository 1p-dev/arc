// Step 3 tests: `backup_status` event-driven wait (`next` / `done` / timeout),
// one-line progress formatting, and end-of-job system notices (including
// restart recovery and page-started silence).

import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionInputTargetNotFoundError, type DeliverSessionInputParams } from "../agents/session-input/types.js";
import { resolveSystemEntryToolDisable } from "../engram/runtime-policy.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { ENGRAM_AGENT_ID } from "../projects/types.js";
import { SYSTEM_ENTRY_MEMORY_POLICY, SYSTEM_ENTRY_TYPE_VALUES } from "../sessions/system-entry.js";
import { writeAudit } from "./audit.js";
import { CENSUS } from "./census.js";
import { MOVE_CODE_PREFIX, type BackupStatusToolOutput } from "./full-contracts.js";
import { effectiveBlockers } from "./import-background.js";
import { discardImport } from "./import-discard.js";
import { emitImportEvent } from "./job-events.js";
import {
  BACKUP_JOB_SYSTEM_ENTRY_TYPE,
  deliverPendingBackupEndNotices,
  installBackupJobNoticeDeliver,
  notifyBackupJobEnded,
  resetBackupJobNoticeCacheForTests,
} from "./job-notice.js";
import { putPull, updatePull } from "./move/store.js";
import {
  announcePreparedSetComplete,
  beginPreparedSet,
  discardPreparedSet,
  failPreparedSet,
  settlePreparedSetPlan,
} from "./prepared-set.js";
import { formatExportProgressLine, formatImportProgressLine } from "./progress.js";
import {
  createExport,
  createImport,
  deleteExport,
  getExport,
  getImport,
  markExportFailed,
  markExportReady,
  setImportStartedBySessionKeyIfUnset,
  updateImportStatus,
} from "./registry.js";
import { reconcileRestoreAfterBoot } from "./restore-reconcile.js";
import { patchRestoreState } from "./restore-state.js";
import { createBackupStatusTool, buildBackupStatusOutput } from "./status-tool.js";
import { runBackupTtlCleanerOnceForTests } from "./ttl-cleaner.js";

const CHAT_A = "agent:main:webchat:chat-a";
const CHAT_B = "agent:other:webchat:chat-b";
const MOVE_CODE_CANARY = `${MOVE_CODE_PREFIX}eyJ1IjoiaHR0cHM6Ly9vbGQuZXhhbXBsZS50ZXN0In0canarysecret`;

function parseToolResult(result: { content: Array<{ type: string; text?: string }> }): BackupStatusToolOutput {
  return JSON.parse(result.content.map((part) => part.text ?? "").join("\n")) as BackupStatusToolOutput;
}

function makeExport(id: string, startedBySessionKey?: string): void {
  createExport({
    id,
    createdBy: startedBySessionKey ? "agent:main" : "operator",
    selection: {},
    scope: { kind: "instance" },
    flags: { includeDependencies: true, includeWorkspaceFiles: true, includeSecrets: false },
    ...(startedBySessionKey ? { startedBySessionKey } : {}),
  });
  beginPreparedSet({ exportId: id, mode: "wholeSet", encrypted: false });
}

describe("backup progress lines", () => {
  it("formats export phase, parts n of m, bytes, and scrubs errors", () => {
    expect(
      formatExportProgressLine({
        status: "building",
        phase: "packing",
        partsReady: 1,
        partsTotal: 3,
        bytes: 163_600_000,
        entitiesDone: 120,
        entitiesTotal: 351,
      }),
    ).toBe("packing (120/351 items) — parts 1 of 3, 163.6 MB");

    const failedLine = formatExportProgressLine({
      status: "failed",
      phase: "failed",
      partsReady: 0,
      partsTotal: null,
      bytes: null,
      error: `boom ${MOVE_CODE_CANARY}`,
    });
    expect(failedLine).toContain("failed — parts 0 of ?, 0 B");
    expect(failedLine).not.toContain("canarysecret");
    expect(failedLine).not.toContain(MOVE_CODE_PREFIX);
  });

  it("formats import phase, parts n of m, bytes, and blockers in plain words", () => {
    const mergeable = formatImportProgressLine({
      status: "previewed",
      phase: "previewing",
      partsReceived: 3,
      partsTotal: 3,
      bytes: 470_900_000,
      blockers: [{ code: "not_fresh", detail: { instanceOnly: true, findings: [] } }],
      errorCode: null,
      pullState: null,
      pullRefusal: null,
      mergeStillPossible: true,
    });
    expect(mergeable).toBe(
      "previewed — parts 3 of 3, 470.9 MB; blocked: A full restore needs a new, empty instance (merge still works).",
    );

    const locked = formatImportProgressLine({
      status: "staged",
      phase: "checking",
      partsReceived: 3,
      partsTotal: 3,
      bytes: 470_900_000,
      blockers: [],
      errorCode: "passphrase_required",
      pullState: null,
      pullRefusal: null,
      mergeStillPossible: false,
    });
    expect(locked).toBe("checking — parts 3 of 3, 470.9 MB; blocked: This backup is encrypted. Enter its passphrase.");
  });
});

describe("backup_status wait (event-driven, no disk polling)", () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "backup-wait-"));
    setOrchestrationDbPathForTests(join(directory, "orchestration.db"));
  });

  afterEach(() => {
    vi.useRealTimers();
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(null);
    rmSync(directory, { recursive: true, force: true });
  });

  it("waitFor: 'next' returns on an export phase change and at timeout", async () => {
    vi.useFakeTimers();
    makeExport("exp-next");
    const tool = createBackupStatusTool();

    const pending = tool.execute("call-next", {
      wait: { id: "exp-next", waitFor: "next", timeoutSeconds: 60 },
    });
    await Promise.resolve();
    // Phase moves from preparing -> packing via prepared-set event.
    settlePreparedSetPlan("exp-next", { mode: "wholeSet", summary: null });

    const out = parseToolResult((await pending) as never);
    expect(out.wait).toMatchObject({
      id: "exp-next",
      kind: "export",
      waitFor: "next",
      timedOut: false,
    });
    expect(out.backups[0]?.phase).toBe("packing");
    expect(out.wait?.progress).toContain("packing");

    // No further event -> returns current state at timeout.
    const timed = tool.execute("call-timeout", {
      wait: { id: "exp-next", waitFor: "next", timeoutSeconds: 5 },
    });
    await vi.advanceTimersByTimeAsync(5_000);
    const outTimed = parseToolResult((await timed) as never);
    expect(outTimed.wait).toMatchObject({
      id: "exp-next",
      kind: "export",
      waitFor: "next",
      timedOut: true,
    });
    expect(outTimed.backups[0]?.phase).toBe("packing");
  });

  it("waitFor: 'done' ignores intermediate export phase changes and resolves on complete, failed, and discarded", async () => {
    vi.useFakeTimers();
    const tool = createBackupStatusTool();

    // 1. Complete
    makeExport("exp-done");
    const waitComplete = tool.execute("call-done", {
      wait: { id: "exp-done", waitFor: "done", timeoutSeconds: 120 },
    });
    await Promise.resolve();
    settlePreparedSetPlan("exp-done", { mode: "wholeSet", summary: null });
    // Still waiting after intermediate phase change.
    let resolved = false;
    void waitComplete.then(() => {
      resolved = true;
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(resolved).toBe(false);

    markExportReady("exp-done", 2, 2_000_000, Date.now() + 60_000);
    announcePreparedSetComplete("exp-done", 2, "wholeSet");
    const completeOut = parseToolResult((await waitComplete) as never);
    expect(completeOut.wait).toMatchObject({ id: "exp-done", kind: "export", waitFor: "done", timedOut: false });
    expect(completeOut.backups[0]?.status).toBe("ready");
    expect(completeOut.backups[0]?.bytes).toBe(2_000_000);

    // 2. Failed
    makeExport("exp-fail");
    const waitFail = tool.execute("call-fail", {
      wait: { id: "exp-fail", waitFor: "done", timeoutSeconds: 60 },
    });
    await Promise.resolve();
    markExportFailed("exp-fail", "disk full");
    failPreparedSet("exp-fail", "disk full");
    const failOut = parseToolResult((await waitFail) as never);
    expect(failOut.wait?.timedOut).toBe(false);
    expect(failOut.backups[0]?.status).toBe("failed");
    expect(failOut.wait?.progress).toContain("disk full");

    // 3. Discarded (row deleted while waiting)
    makeExport("exp-discard");
    const waitDiscard = tool.execute("call-discard", {
      wait: { id: "exp-discard", waitFor: "done", timeoutSeconds: 60 },
    });
    await Promise.resolve();
    discardPreparedSet("exp-discard");
    deleteExport("exp-discard");
    const discardOut = parseToolResult((await waitDiscard) as never);
    expect(discardOut.wait).toMatchObject({
      id: "exp-discard",
      kind: "export",
      waitFor: "done",
      timedOut: false,
    });
    expect(discardOut.wait?.progress).toContain("discarded");
  });

  it("waitFor: 'next' and 'done' work on imports for phase change, timeout, complete, failed, and discarded", async () => {
    vi.useFakeTimers();
    const tool = createBackupStatusTool();

    createImport("imp-wait", "agent:main", { startedBySessionKey: CHAT_A });
    updateImportStatus("imp-wait", "staged", { partCount: 2, partsReceived: 2 });
    patchRestoreState("imp-wait", { phase: "checking", bytesReceived: 5_000_000 });

    // `next` wakes on phase change checking -> previewing.
    const waitNext = tool.execute("call-imp-next", {
      wait: { id: "imp-wait", waitFor: "next", timeoutSeconds: 30 },
    });
    await Promise.resolve();
    updateImportStatus("imp-wait", "previewing");
    patchRestoreState("imp-wait", { phase: "previewing" });
    const nextOut = parseToolResult((await waitNext) as never);
    expect(nextOut.wait).toMatchObject({ id: "imp-wait", kind: "import", waitFor: "next", timedOut: false });
    expect(nextOut.imports[0]?.status).toBe("previewing");
    expect(nextOut.imports[0]?.parts).toEqual({ received: 2, total: 2 });
    expect(nextOut.imports[0]?.bytes).toBe(5_000_000);

    // `next` also wakes when preview finishes (status previewing -> previewed, even though phase stays previewing).
    const waitPreviewed = tool.execute("call-imp-previewed", {
      wait: { id: "imp-wait", waitFor: "next", timeoutSeconds: 30 },
    });
    await Promise.resolve();
    updateImportStatus("imp-wait", "previewed");
    emitImportEvent({ kind: "settled", importId: "imp-wait", status: "previewed", phase: "previewing" });
    const previewedOut = parseToolResult((await waitPreviewed) as never);
    expect(previewedOut.wait?.timedOut).toBe(false);
    expect(previewedOut.imports[0]?.status).toBe("previewed");

    // `done` ignores non-terminal phase changes and wakes on applied.
    const waitDone = tool.execute("call-imp-done", {
      wait: { id: "imp-wait", waitFor: "done", timeoutSeconds: 60 },
    });
    await Promise.resolve();
    updateImportStatus("imp-wait", "applying");
    patchRestoreState("imp-wait", { phase: "applying" });
    let settled = false;
    void waitDone.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(settled).toBe(false);

    updateImportStatus("imp-wait", "applied", { appliedAt: Date.now() });
    patchRestoreState("imp-wait", { phase: "done" });
    emitImportEvent({ kind: "settled", importId: "imp-wait", status: "applied", phase: "done" });
    const doneOut = parseToolResult((await waitDone) as never);
    expect(doneOut.wait?.timedOut).toBe(false);
    expect(doneOut.imports[0]?.status).toBe("applied");

    // `done` wakes on discarded (`discardImport`).
    createImport("impCancel1", "agent:main", { startedBySessionKey: CHAT_A });
    updateImportStatus("impCancel1", "staged");
    const waitCancel = tool.execute("call-imp-cancel", {
      wait: { id: "impCancel1", waitFor: "done", timeoutSeconds: 60 },
    });
    await Promise.resolve();
    const discarded = await discardImport({ importId: "impCancel1", actor: "agent:main", sessionKey: CHAT_A });
    expect(discarded.ok).toBe(true);
    const cancelOut = parseToolResult((await waitCancel) as never);
    expect(cancelOut.wait?.timedOut).toBe(false);
    expect(cancelOut.imports[0]?.status).toBe("cancelled");

    // Timeout on an idle staged import.
    createImport("imp-idle", "agent:main", { startedBySessionKey: CHAT_A });
    updateImportStatus("imp-idle", "staged");
    const waitTimeout = tool.execute("call-imp-timeout", {
      wait: { id: "imp-idle", waitFor: "done", timeoutSeconds: 3 },
    });
    await vi.advanceTimersByTimeAsync(3_000);
    const timeoutOut = parseToolResult((await waitTimeout) as never);
    expect(timeoutOut.wait?.timedOut).toBe(true);
    expect(timeoutOut.imports[0]?.status).toBe("staged");
  });

  it("returns immediately for an already-ended job and refuses unknown or mismatched ids", async () => {
    createImport("imp-already", "operator");
    updateImportStatus("imp-already", "failed", { error: "already failed" });
    const tool = createBackupStatusTool();

    const alreadyOut = parseToolResult(
      (await tool.execute("call-already", {
        wait: { id: "imp-already", waitFor: "done", timeoutSeconds: 60 },
      })) as never,
    );
    expect(alreadyOut.wait?.timedOut).toBe(false);
    expect(alreadyOut.imports[0]?.status).toBe("failed");

    const missing = await tool.execute("call-missing", {
      wait: { id: "does-not-exist", waitFor: "done", timeoutSeconds: 10 },
    });
    expect((missing.details as { status?: string })?.status).toBe("error");

    const mismatch = await tool.execute("call-mismatch", {
      importId: "imp-already",
      wait: { id: "other-id", waitFor: "done", timeoutSeconds: 10 },
    });
    expect((mismatch.details as { status?: string })?.status).toBe("error");
  });
});

describe("end-of-job system notices (once per job, starting chat only, survives restart)", () => {
  let directory: string;
  let dbPath: string;
  let delivered: DeliverSessionInputParams[];

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "backup-notice-"));
    dbPath = join(directory, "orchestration.db");
    setOrchestrationDbPathForTests(dbPath);
    delivered = [];
    resetBackupJobNoticeCacheForTests();
    installBackupJobNoticeDeliver(async (params) => {
      delivered.push(params);
      return { deliveryId: `del-${delivered.length}`, status: "queued" };
    });
  });

  afterEach(() => {
    installBackupJobNoticeDeliver(undefined);
    resetBackupJobNoticeCacheForTests();
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(null);
    rmSync(directory, { recursive: true, force: true });
  });

  it("fires once per job end, only to the starting chat, with no page pointer or secret", async () => {
    makeExport("exp-chat", CHAT_A);
    markExportReady("exp-chat", 3, 470_900_000, Date.now() + 60_000);
    expect(await notifyBackupJobEnded({ kind: "export", id: "exp-chat", outcome: "completed" })).toBe(true);
    // Second call (or boot sweep) sends nothing more.
    expect(await notifyBackupJobEnded({ kind: "export", id: "exp-chat", outcome: "completed" })).toBe(false);
    expect(await deliverPendingBackupEndNotices()).toEqual({ sent: 0, failed: 0 });

    expect(delivered).toHaveLength(1);
    const notice = delivered[0];
    expect(notice.sessionKey).toBe(CHAT_A);
    expect(notice.idempotencyKey).toBe("backup-job:export:exp-chat");
    expect(notice.input.kind).toBe("system");
    if (notice.input.kind === "system") {
      expect(notice.input.type).toBe(BACKUP_JOB_SYSTEM_ENTRY_TYPE);
      expect(notice.input.text).toContain("exp-chat");
      expect(notice.input.text).toContain("completed");
      expect(notice.input.text).toContain("backup_status");
      expect(notice.input.text).not.toContain("/admin/backups");
    }

    // Another chat calling apply/discard on chat A's import never redirects the notice away from chat A.
    createImport("impChat1", "agent:main", { startedBySessionKey: CHAT_A });
    setImportStartedBySessionKeyIfUnset("impChat1", CHAT_B);
    expect(getImport("impChat1")?.startedBySessionKey).toBe(CHAT_A);
    const outcome = await discardImport({ importId: "impCancelMissing1", actor: "agent:other", sessionKey: CHAT_B });
    expect(outcome.ok).toBe(false);
    const discarded = await discardImport({ importId: "impChat1", actor: "agent:other", sessionKey: CHAT_B });
    expect(discarded.ok).toBe(true);
    // Wait a tick for the fire-and-forget notify in discardImport.
    await Promise.resolve();
    await Promise.resolve();
    expect(delivered).toHaveLength(2);
    expect(delivered[1].sessionKey).toBe(CHAT_A);
    expect(delivered[1].idempotencyKey).toBe("backup-job:import:impChat1");
    expect(delivered[1].input.kind === "system" && delivered[1].input.data?.outcome).toBe("discarded");
  });

  it("reports applied with counts and omits stale preview instanceOnly blockers (Gate A 4.0.50-dev shape)", async () => {
    const previewBlockers = [
      {
        code: "too_new" as const,
        detail: { instanceOnly: true, sourceRuntimeVersion: "4.0.50-dev", runtimeVersion: "4.0.49" },
      },
      {
        code: "not_fresh" as const,
        detail: { instanceOnly: true, findings: ["projects"] },
      },
    ];
    // Confirm the merge apply was valid (instanceOnly blockers apply only to full restores, not merges).
    expect(effectiveBlockers(previewBlockers, false)).toEqual([]);
    expect(effectiveBlockers(previewBlockers, true)).toHaveLength(2);

    // 1. Applied merge import whose counts come from the `import.apply` audit row (no applyResult on restoreJson).
    createImport("impGateA1", "agent:main", { startedBySessionKey: CHAT_A });
    updateImportStatus("impGateA1", "applied", { partCount: 3, partsReceived: 3, appliedAt: Date.now() });
    patchRestoreState("impGateA1", {
      phase: "done",
      bytesReceived: 470_900_000,
      preview: {
        summary: {
          sourceRuntimeVersion: "4.0.50-dev",
          sourceInstanceLabel: null,
          counts: {},
          restoredBytes: 470_900_000,
          hasInstanceEntity: true,
          includesSecrets: false, // secret-scan-ok: a flag, not a credential
          encrypted: false,
        },
        fullRestore: true,
        fresh: null,
        blockers: previewBlockers,
        counts: { new: 205, collision: 26, missingDep: 0 },
        projectMappings: [],
        itemProblems: [],
        itemProblemCount: 0,
        brings: [],
        leftBehind: [],
        leftBehindCount: 0,
        replacesBuiltIns: null,
        requiresTargetProject: false,
        projects: [],
      },
    });
    writeAudit("agent:main", "import.apply", "impGateA1", { applied: 205, skipped: 26, fullRestore: false });

    expect(await notifyBackupJobEnded({ kind: "import", id: "impGateA1", outcome: "completed" })).toBe(true);
    expect(delivered).toHaveLength(1);
    const notice = delivered[0];
    expect(notice.sessionKey).toBe(CHAT_A);
    if (notice.input.kind === "system") {
      expect(notice.input.text).toContain("was applied (205 applied, 26 skipped)");
      expect(notice.input.text).toContain("applied (205 applied, 26 skipped) — parts 3 of 3, 470.9 MB");
      expect(notice.input.text).not.toContain("blocked:");
      expect(notice.input.text).not.toContain("newer version");
      expect(notice.input.text).not.toContain("too_new");
      expect(notice.input.data?.applied).toBe(205);
      expect(notice.input.data?.skipped).toBe(26);
    }

    // `backup_status` progress line for the same applied import also reports applied with counts and no stale blocker.
    const tool = createBackupStatusTool();
    const statusOut = parseToolResult((await tool.execute("call-gate-a", { importId: "impGateA1" })) as never);
    expect(statusOut.imports[0]?.progress).toBe("applied (205 applied, 26 skipped) — parts 3 of 3, 470.9 MB");

    // 2. Restore state `applyResult` works directly too (without relying on audit rows), and cancelled/failed
    //    imports never echo stale preview `too_new` blockers.
    createImport("impGateA2", "agent:main", { startedBySessionKey: CHAT_A });
    updateImportStatus("impGateA2", "applied", { partCount: 2, partsReceived: 2, appliedAt: Date.now() });
    patchRestoreState("impGateA2", {
      phase: "done",
      bytesReceived: 12_000_000,
      applyResult: { applied: 14, skipped: 0 },
      preview: {
        summary: {
          sourceRuntimeVersion: "4.0.50-dev",
          sourceInstanceLabel: null,
          counts: {},
          restoredBytes: 12_000_000,
          hasInstanceEntity: true,
          includesSecrets: false, // secret-scan-ok: a flag, not a credential
          encrypted: false,
        },
        fullRestore: true,
        fresh: null,
        blockers: previewBlockers,
        counts: { new: 14, collision: 0, missingDep: 0 },
        projectMappings: [],
        itemProblems: [],
        itemProblemCount: 0,
        brings: [],
        leftBehind: [],
        leftBehindCount: 0,
        replacesBuiltIns: null,
        requiresTargetProject: false,
        projects: [],
      },
    });
    expect(await notifyBackupJobEnded({ kind: "import", id: "impGateA2", outcome: "completed" })).toBe(true);
    if (delivered[1]?.input.kind === "system") {
      expect(delivered[1].input.text).toContain("was applied (14 applied, 0 skipped)");
      expect(delivered[1].input.text).not.toContain("blocked:");
    }

    const cancelledLine = formatImportProgressLine({
      status: "cancelled",
      phase: "done",
      partsReceived: 3,
      partsTotal: 3,
      bytes: 470_900_000,
      blockers: previewBlockers,
      errorCode: null,
      pullState: null,
      pullRefusal: null,
      mergeStillPossible: false,
    });
    expect(cancelledLine).toBe("cancelled — parts 3 of 3, 470.9 MB");

    const failedLine = formatImportProgressLine({
      status: "failed",
      phase: "done",
      partsReceived: 3,
      partsTotal: 3,
      bytes: 470_900_000,
      blockers: previewBlockers,
      errorCode: null,
      pullState: null,
      pullRefusal: null,
      mergeStillPossible: false,
      error: "disk full",
    });
    expect(failedLine).toBe("failed — parts 3 of 3, 470.9 MB; disk full");
  });

  it("keeps real blockers in plain words on refused, failed, and still-staged/previewed imports", async () => {
    // 1. Refused pull -> both end notice and backup_status name the refusal in plain words.
    createImport("impRefused1", "agent:main", { startedBySessionKey: CHAT_A });
    const now = Date.now();
    putPull({
      importId: "impRefused1",
      createdAt: now,
      createdBy: "agent:main",
      origin: "https://old.example.test",
      sourcePeerId: "peer-old",
      exportId: "exp-old",
      keyId: "key-1",
      signingKey: "test-signing-key", // secret-scan-ok: unit test fixture
      claim: "test-claim",
      state: "claiming",
    });
    updatePull("impRefused1", { state: "refused", refusal: "expired", refusalDetail: null }, now + 1);
    updateImportStatus("impRefused1", "failed", { error: "pull refused: expired" });

    expect(await notifyBackupJobEnded({ kind: "import", id: "impRefused1", outcome: "failed" })).toBe(true);
    expect(delivered).toHaveLength(1);
    if (delivered[0]?.input.kind === "system") {
      expect(delivered[0].input.text).toContain(
        "blocked: That code has expired. Ask for a new code on the old instance.",
      );
    }
    const tool = createBackupStatusTool();
    const refusedStatus = parseToolResult((await tool.execute("call-refused", { importId: "impRefused1" })) as never);
    expect(refusedStatus.imports[0]?.progress).toContain(
      "failed — parts 0 of ?, 0 B; blocked: That code has expired. Ask for a new code on the old instance.",
    );

    // 2. Failed import with a real (non-instanceOnly) schema too_new blocker -> named in both notice and backup_status.
    createImport("impSchemaNew1", "agent:main", { startedBySessionKey: CHAT_A });
    updateImportStatus("impSchemaNew1", "failed", { partCount: 2, partsReceived: 2 });
    patchRestoreState("impSchemaNew1", {
      phase: "done",
      bytesReceived: 8_000_000,
      preview: {
        summary: {
          sourceRuntimeVersion: "9.0.0",
          sourceInstanceLabel: null,
          counts: {},
          restoredBytes: 8_000_000,
          hasInstanceEntity: false,
          includesSecrets: false, // secret-scan-ok: a flag, not a credential
          encrypted: false,
        },
        fullRestore: false,
        fresh: null,
        blockers: [{ code: "too_new", detail: { schemaVersion: 99, newestSupported: 7 } }],
        counts: { new: 0, collision: 0, missingDep: 0 },
        projectMappings: [],
        itemProblems: [],
        itemProblemCount: 0,
        brings: [],
        leftBehind: [],
        leftBehindCount: 0,
        replacesBuiltIns: null,
        requiresTargetProject: false,
        projects: [],
      },
    });
    expect(await notifyBackupJobEnded({ kind: "import", id: "impSchemaNew1", outcome: "failed" })).toBe(true);
    expect(delivered).toHaveLength(2);
    if (delivered[1]?.input.kind === "system") {
      expect(delivered[1].input.text).toContain(
        "failed — parts 2 of 2, 8.0 MB; blocked: This backup is from a newer version of Player One. Update this instance first.",
      );
    }
    const schemaStatus = parseToolResult(
      (await tool.execute("call-schema-new", { importId: "impSchemaNew1" })) as never,
    );
    expect(schemaStatus.imports[0]?.progress).toBe(
      "failed — parts 2 of 2, 8.0 MB; blocked: This backup is from a newer version of Player One. Update this instance first.",
    );

    // 3. Still-previewed full-restore import with real blockers (`not_fresh` + `wont_fit`) -> names blocker in words.
    createImport("impPreviewBlk1", "agent:main", { startedBySessionKey: CHAT_A });
    updateImportStatus("impPreviewBlk1", "previewed", { partCount: 3, partsReceived: 3 });
    patchRestoreState("impPreviewBlk1", {
      phase: "previewing",
      bytesReceived: 470_900_000,
      preview: {
        summary: {
          sourceRuntimeVersion: "4.0.49",
          sourceInstanceLabel: null,
          counts: {},
          restoredBytes: 470_900_000,
          hasInstanceEntity: true,
          includesSecrets: false, // secret-scan-ok: a flag, not a credential
          encrypted: false,
        },
        fullRestore: true,
        fresh: null,
        blockers: [{ code: "not_fresh", detail: { instanceOnly: true, findings: ["projects"] } }],
        counts: { new: 10, collision: 0, missingDep: 0 },
        projectMappings: [],
        itemProblems: [],
        itemProblemCount: 0,
        brings: [],
        leftBehind: [],
        leftBehindCount: 0,
        replacesBuiltIns: null,
        requiresTargetProject: false,
        projects: [],
      },
    });
    const previewStatus = parseToolResult(
      (await tool.execute("call-preview-blk", { importId: "impPreviewBlk1" })) as never,
    );
    expect(previewStatus.imports[0]?.progress).toBe(
      "previewed — parts 3 of 3, 470.9 MB; blocked: A full restore needs a new, empty instance (merge still works).",
    );

    // 4. Still-staged encrypted import (`passphrase_required`) -> names blocker in words.
    const lockedOut = buildBackupStatusOutput({
      backups: [],
      imports: [
        {
          createdAt: new Date(now).toISOString(),
          status: {
            importId: "impLocked1",
            status: "staged",
            phase: "checking",
            source: "upload",
            preview: null,
            hold: null,
            checklist: [],
            error: null,
            errorCode: "passphrase_required",
          },
          partsReceived: 3,
          partCount: 3,
          bytes: 470_900_000,
          pull: null,
          unrestorable: { items: [], nextCursor: null, total: 0 },
        },
      ],
      audit: [],
    });
    expect(lockedOut.imports[0]?.progress).toBe(
      "checking — parts 3 of 3, 470.9 MB; blocked: This backup is encrypted. Enter its passphrase.",
    );
  });

  it("scrubs move codes and download tokens out of failed notices", async () => {
    makeExport("exp-secret-err", CHAT_A);
    markExportFailed("exp-secret-err", `failed near ${MOVE_CODE_CANARY} and /__files__/secretToken123/part.zip`);
    expect(await notifyBackupJobEnded({ kind: "export", id: "exp-secret-err", outcome: "failed" })).toBe(true);
    const raw = JSON.stringify(delivered[0]);
    expect(raw).not.toContain("canarysecret");
    expect(raw).not.toContain("secretToken123");
    expect(raw).not.toContain(MOVE_CODE_PREFIX);
  });

  it("sends NO notice for jobs started on the page", async () => {
    makeExport("exp-page"); // no startedBySessionKey
    markExportReady("exp-page", 1, 1024, Date.now() + 60_000);
    expect(await notifyBackupJobEnded({ kind: "export", id: "exp-page", outcome: "completed" })).toBe(false);

    createImport("imp-page", "operator"); // no startedBySessionKey
    updateImportStatus("imp-page", "applied", { appliedAt: Date.now() });
    expect(await notifyBackupJobEnded({ kind: "import", id: "imp-page", outcome: "completed" })).toBe(false);

    expect(await deliverPendingBackupEndNotices()).toEqual({ sent: 0, failed: 0 });
    expect(delivered).toHaveLength(0);
  });

  it("survives a restart mid-job and sends one notice when settled or completed after restart", async () => {
    // 1. Export running when gateway restarts -> DB reopened -> TTL cleaner fails interrupted export -> one notice.
    makeExport("exp-restart", CHAT_A);
    // Simulate gateway restart: drop in-memory prepared-set run and reopen DB.
    discardPreparedSet("exp-restart");
    // Restore row back to building as it was right before the crash.
    getOrchestrationDb().prepare("UPDATE backup_exports SET status = 'building' WHERE id = ?").run("exp-restart");
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(dbPath);
    expect(getExport("exp-restart")?.startedBySessionKey).toBe(CHAT_A);

    await runBackupTtlCleanerOnceForTests();
    expect(delivered).toHaveLength(1);
    expect(delivered[0].sessionKey).toBe(CHAT_A);
    expect(delivered[0].idempotencyKey).toBe("backup-job:export:exp-restart");
    expect(delivered[0].input.kind === "system" && delivered[0].input.data?.outcome).toBe("failed");

    // Boot recovery pass after TTL cleaner must NOT send a duplicate.
    expect(await deliverPendingBackupEndNotices()).toEqual({ sent: 0, failed: 0 });
    expect(delivered).toHaveLength(1);

    // 2. Import applying when gateway restarts, settled BEFORE sessionInput is installed, then boot pass sends one notice.
    createImport("imp-restart", "agent:main", { startedBySessionKey: CHAT_A });
    updateImportStatus("imp-restart", "applying");
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(dbPath);

    // Simulate early boot before sessionInputService binds.
    installBackupJobNoticeDeliver(undefined);
    await reconcileRestoreAfterBoot();
    expect(getImport("imp-restart")?.status).toBe("needs_attention");
    expect(getImport("imp-restart")?.endNoticeSentAt).toBeNull();
    expect(delivered).toHaveLength(1);

    // Now sessionInput binds and boot recovery pass runs.
    installBackupJobNoticeDeliver(async (params) => {
      delivered.push(params);
      return { deliveryId: `del-${delivered.length}`, status: "queued" };
    });
    expect(await deliverPendingBackupEndNotices()).toEqual({ sent: 1, failed: 0 });
    expect(delivered).toHaveLength(2);
    expect(delivered[1].sessionKey).toBe(CHAT_A);
    expect(delivered[1].idempotencyKey).toBe("backup-job:import:imp-restart");
    expect(delivered[1].input.kind === "system" && delivered[1].input.data?.outcome).toBe("needs_attention");

    // Re-running boot pass sends nothing more.
    expect(await deliverPendingBackupEndNotices()).toEqual({ sent: 0, failed: 0 });
    expect(delivered).toHaveLength(2);
  });

  it("retries after transient delivery errors and stops permanently on missing target session", async () => {
    createImport("imp-transient", "agent:main", { startedBySessionKey: CHAT_A });
    updateImportStatus("imp-transient", "applied", { appliedAt: Date.now() });

    // Transient failure releases claim so retry succeeds.
    installBackupJobNoticeDeliver(async () => {
      throw new Error("queue temporarily unavailable");
    });
    expect(await deliverPendingBackupEndNotices()).toEqual({ sent: 0, failed: 1 });
    expect(getImport("imp-transient")?.endNoticeSentAt).toBeNull();

    installBackupJobNoticeDeliver(async (params) => {
      delivered.push(params);
      return { deliveryId: "ok", status: "queued" };
    });
    expect(await deliverPendingBackupEndNotices()).toEqual({ sent: 1, failed: 0 });
    expect(delivered).toHaveLength(1);

    // Missing session keeps claim so recovery does not loop forever.
    createImport("imp-gone", "agent:main", { startedBySessionKey: CHAT_B });
    updateImportStatus("imp-gone", "failed", { error: "bad archive" });
    installBackupJobNoticeDeliver(async () => {
      throw new SessionInputTargetNotFoundError("deleted", "session_missing");
    });
    expect(await deliverPendingBackupEndNotices()).toEqual({ sent: 0, failed: 0 });
    expect(getImport("imp-gone")?.endNoticeSentAt).not.toBeNull();
  });
});

describe("backup-job system entry policy and census isolation", () => {
  it("registers backup-job as a kept, ordinary tool-capable system entry denied to Engram", () => {
    expect(SYSTEM_ENTRY_TYPE_VALUES).toContain(BACKUP_JOB_SYSTEM_ENTRY_TYPE);
    expect(SYSTEM_ENTRY_MEMORY_POLICY[BACKUP_JOB_SYSTEM_ENTRY_TYPE]).toBe("keep");
    expect(
      resolveSystemEntryToolDisable({
        agentId: "main",
        lane: undefined,
        inputType: BACKUP_JOB_SYSTEM_ENTRY_TYPE,
        inputDataKind: undefined,
        admission: undefined,
      }),
    ).toBeUndefined();
    expect(
      resolveSystemEntryToolDisable({
        agentId: ENGRAM_AGENT_ID,
        lane: undefined,
        inputType: BACKUP_JOB_SYSTEM_ENTRY_TYPE,
        inputDataKind: undefined,
        admission: undefined,
      }),
    ).toBe(true);
  });

  it("keeps backup_exports and backup_imports out of exports so startedBySessionKey never travels", () => {
    const exportsEntry = CENSUS.find(
      (entry) =>
        entry.store.kind === "table" &&
        entry.store.database === "orchestration.db" &&
        entry.store.table === "backup_exports",
    );
    const importsEntry = CENSUS.find(
      (entry) =>
        entry.store.kind === "table" &&
        entry.store.database === "orchestration.db" &&
        entry.store.table === "backup_imports",
    );
    expect(exportsEntry?.owner).toBe("leave");
    expect(importsEntry?.owner).toBe("leave");
  });

  it("migrates an existing orchestration.db lacking startedBySessionKey and endNoticeSentAt idempotently", () => {
    const dir = mkdtempSync(join(tmpdir(), "backup-migrate-"));
    const dbFile = join(dir, "orchestration.db");
    try {
      const require = createRequire(import.meta.url);
      const { DatabaseSync: Sqlite } = require("node:sqlite") as { DatabaseSync: new (path: string) => DatabaseSync };
      // Seed an older store whose backup_exports and backup_imports predate these columns.
      const legacy = new Sqlite(dbFile);
      legacy.exec(`
        CREATE TABLE backup_exports (
          id TEXT PRIMARY KEY, createdAt INTEGER NOT NULL, createdBy TEXT NOT NULL,
          selectionJson TEXT NOT NULL, includeSecrets INTEGER NOT NULL DEFAULT 0,
          includeWorkspaceFiles INTEGER NOT NULL DEFAULT 0, includeDependencies INTEGER NOT NULL DEFAULT 1,
          status TEXT NOT NULL, partCount INTEGER, totalBytes INTEGER, ttlExpiresAt INTEGER, error TEXT
        );
        CREATE TABLE backup_imports (
          id TEXT PRIMARY KEY, createdAt INTEGER NOT NULL, createdBy TEXT NOT NULL,
          status TEXT NOT NULL, exportId TEXT, partCount INTEGER,
          partsReceived INTEGER NOT NULL DEFAULT 0, appliedAt INTEGER,
          diffJson TEXT, resolutionJson TEXT, error TEXT
        );
      `);
      legacy.close();

      setOrchestrationDbPathForTests(dbFile);
      const db = getOrchestrationDb();
      const exportCols = (db.prepare("PRAGMA table_info(backup_exports)").all() as Array<{ name: string }>).map(
        (col) => col.name,
      );
      const importCols = (db.prepare("PRAGMA table_info(backup_imports)").all() as Array<{ name: string }>).map(
        (col) => col.name,
      );
      expect(exportCols).toEqual(expect.arrayContaining(["startedBySessionKey", "endNoticeSentAt"]));
      expect(importCols).toEqual(expect.arrayContaining(["startedBySessionKey", "endNoticeSentAt"]));

      // Reopening is a no-op and preserves migrated rows cleanly.
      closeOrchestrationDb();
      setOrchestrationDbPathForTests(dbFile);
      expect(getOrchestrationDb()).toBeDefined();
    } finally {
      closeOrchestrationDb();
      setOrchestrationDbPathForTests(null);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
