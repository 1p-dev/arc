/**
 * The boot reconciliation has a call site.
 *
 * `private-repo/1p/plans/compaction-events/PLAN.md` section 7 item 1: the decision
 * (`reconcileInterruptedCompactions`) and the writer
 * (`applyCompactionReconciliation`) landed tested, and nothing called them at
 * startup -- so a compaction the process died in the middle of read as
 * "compacting" forever, to every client, because the phase is derived from the
 * durable entries alone. It is wired next to the stale active-run marker repair
 * and bounded to the sessions that repair already walks.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COMPACTION_INTERRUPTED_BY_RESTART } from "../agents/compaction-service.js";
import { appendCompactionStatusToTranscript } from "../agents/compaction-status.js";
import { playerOneStatePath } from "../canon/paths.js";
import { clearSessionStoreCacheForTest, upsertSessionStoreEntry } from "../config/sessions.js";
import { recoverInterruptedRuns } from "./active-runs.js";

const SESSION_KEY = "agent:main:webchat:dm:compaction-boot";

let stateDir = "";
let previousStateDir: string | undefined;
let transcriptPath = "";

type StatusRow = { state: string; operationId: string; reason?: string };

function writeTranscript(file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const header = JSON.stringify({
    type: "session",
    version: 3,
    id: "00000000-0000-4000-8000-00000000c0de",
    timestamp: new Date(0).toISOString(),
    cwd: path.dirname(file),
  });
  const first = JSON.stringify({
    type: "message",
    id: "00000001",
    parentId: null,
    timestamp: new Date(1000).toISOString(),
    message: { role: "user", content: [{ type: "text", text: "hello" }] },
  });
  fs.writeFileSync(file, `${header}\n${first}\n`);
}

function readStatusRows(): StatusRow[] {
  const rows: StatusRow[] = [];
  for (const line of fs.readFileSync(transcriptPath, "utf8").split("\n")) {
    if (!line.trim()) {
      continue;
    }
    let parsed: { message?: { playerOneSystem?: { type?: string; data?: Record<string, unknown> } } };
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const meta = parsed.message?.playerOneSystem;
    if (meta?.type !== "compaction" || meta.data?.event !== "status") {
      continue;
    }
    rows.push(meta.data as unknown as StatusRow);
  }
  return rows;
}

function seedStaleRun(sessionKey = SESSION_KEY): void {
  fs.writeFileSync(
    path.join(stateDir, "active-runs.json"),
    JSON.stringify([{ sessionKey, runId: "interrupted-run", instanceId: "previous-gateway", startedAt: Date.now() }]),
  );
}

async function boot() {
  const deliver = vi.fn(() => ({ deliveryId: "ordinary", status: "queued" as const }));
  const summary = await recoverInterruptedRuns({
    deliver,
    deliverWithRunAuthority: () => deliver(),
  });
  return { summary, deliver };
}

beforeEach(async () => {
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-compaction-boot-"));
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  clearSessionStoreCacheForTest();
  transcriptPath = path.join(stateDir, "agents", "main", "sessions", "session.jsonl");
  writeTranscript(transcriptPath);
  await upsertSessionStoreEntry({
    storePath: playerOneStatePath("agents", "main", "sessions", "sessions.json"),
    sessionKey: SESSION_KEY,
    entry: { sessionId: "session", sessionFile: transcriptPath, updatedAt: 1_700_000_000_000 } as never,
  });
});

afterEach(() => {
  clearSessionStoreCacheForTest();
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("boot closes a compaction the restart interrupted", () => {
  it("writes a terminal edge for the open episode and leaves the closed one alone", async () => {
    appendCompactionStatusToTranscript({
      transcriptPath,
      sessionKey: SESSION_KEY,
      operationId: "ep-done",
      state: "requested",
    });
    appendCompactionStatusToTranscript({
      transcriptPath,
      sessionKey: SESSION_KEY,
      operationId: "ep-done",
      state: "completed",
    });
    appendCompactionStatusToTranscript({
      transcriptPath,
      sessionKey: SESSION_KEY,
      operationId: "ep-open",
      state: "requested",
    });
    appendCompactionStatusToTranscript({
      transcriptPath,
      sessionKey: SESSION_KEY,
      operationId: "ep-open",
      state: "running",
    });
    seedStaleRun();

    const { summary } = await boot();

    // The run recovery itself is unchanged: the repair rides beside it.
    expect(summary.found).toBe(1);
    expect(summary.queued).toBe(1);

    const rows = readStatusRows();
    expect(rows.map((row) => `${row.operationId}:${row.state}`)).toEqual([
      "ep-done:requested",
      "ep-done:completed",
      "ep-open:requested",
      "ep-open:running",
      "ep-open:failed",
    ]);
    expect(rows.at(-1)?.reason).toBe(COMPACTION_INTERRUPTED_BY_RESTART);
  });

  it("writes nothing when every episode is closed", async () => {
    appendCompactionStatusToTranscript({
      transcriptPath,
      sessionKey: SESSION_KEY,
      operationId: "ep-1",
      state: "requested",
    });
    appendCompactionStatusToTranscript({
      transcriptPath,
      sessionKey: SESSION_KEY,
      operationId: "ep-1",
      state: "completed",
    });
    seedStaleRun();

    await boot();

    expect(readStatusRows().map((row) => row.state)).toEqual(["requested", "completed"]);

    // Control: the same fixture IS writable, so the assertion above is about the
    // reconciliation deciding there is nothing to close, not about a failed write.
    appendCompactionStatusToTranscript({
      transcriptPath,
      sessionKey: SESSION_KEY,
      operationId: "ep-2",
      state: "running",
    });
    seedStaleRun();
    await boot();
    expect(readStatusRows().map((row) => row.state)).toEqual(["requested", "completed", "running", "failed"]);
  });

  it("repairs once: a second boot finds the episode already closed", async () => {
    appendCompactionStatusToTranscript({
      transcriptPath,
      sessionKey: SESSION_KEY,
      operationId: "ep-1",
      state: "running",
    });
    seedStaleRun();
    await boot();
    const afterFirst = readStatusRows();

    seedStaleRun();
    await boot();

    expect(readStatusRows()).toEqual(afterFirst);
  });

  it("a session whose transcript cannot be resolved still recovers its run", async () => {
    seedStaleRun("agent:main:webchat:dm:no-such-session");

    const { summary } = await boot();

    expect(summary.queued).toBe(1);
    expect(summary.failed).toBe(0);
    expect(readStatusRows()).toEqual([]);
  });
});
