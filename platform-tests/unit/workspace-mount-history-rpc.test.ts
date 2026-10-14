import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { workspaceMountActionHandlers } from "../../runtime/src/gateway/server-methods/workspace-mount-actions.js";

/**
 * `workspace.mount.history` and `workspace.mount.resync`, pinned before the
 * cutover moves this file's three methods into the runtime.
 * `workspace.mount.progress` already has its own suite; these two had none.
 *
 * History is what the UI shows when an operator asks why a folder is not
 * syncing, so the `runs[]` fields are a render contract. Resync is
 * fire-and-forget by design: it answers immediately and the outcome lands in
 * `sync_operations`.
 */
type Responded = [ok: boolean, payload?: unknown, error?: unknown];

let directory: string;
const handlers = new Map<string, (opts: { params: Record<string, unknown>; respond: (...a: Responded) => void }) => Promise<void> | void>();

async function call(method: string, params: Record<string, unknown> = {}): Promise<Responded> {
  const handler = handlers.get(method);
  if (!handler) throw new Error(`no handler for ${method}`);
  const seen: Responded[] = [];
  await handler({ params, respond: (...args: Responded) => { seen.push(args); } });
  return seen[0]!;
}

function seedMount(workspaceId: string, mountId: string): void {
  const now = new Date().toISOString();
  const db = getDb();
  db.prepare("INSERT OR IGNORE INTO workspace_remotes (id, provider, remoteName, createdAt) VALUES (?, ?, ?, ?)")
    .run("remote-1", "gdrive", "gdrive-test", now);
  db.prepare(
    `INSERT INTO workspace_mount_points
       (id, workspaceId, remoteId, remotePath, localSubPath, direction, createdAt)
     VALUES (?, ?, ?, 'Backlog', 'Drive/Backlog', 'bisync', ?)`,
  ).run(mountId, workspaceId, "remote-1", now);
}

function seedRun(
  mountId: string,
  startedAt: string,
  status: string,
  extra: { error?: string; resync?: number; completedAt?: string | null; bytes?: number } = {},
): void {
  getDb()
    .prepare(
      `INSERT INTO sync_operations
         (id, jobId, remoteId, mountId, direction, status, startedAt, completedAt, error, bytesTransferred, resync)
       VALUES (?, 'job-1', 'remote-1', ?, 'bisync', ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      `op-${mountId}-${startedAt}`, mountId, status, startedAt,
      extra.completedAt === undefined ? startedAt : extra.completedAt,
      extra.error ?? null, extra.bytes ?? 0, extra.resync ?? 0,
    );
}

beforeEach(() => {
  handlers.clear();
  directory = mkdtempSync(join(tmpdir(), "mount-history-"));
  setPlayerOneDbPathForTests(":memory:");
  setDbPathForTests(":memory:");
  for (const [name, handler] of Object.entries(workspaceMountActionHandlers)) {
    handlers.set(name, handler as never);
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("workspace.mount.history", () => {
  it("returns the run fields the history panel renders", async () => {
    seedMount("ws-1", "mount-1");
    seedRun("mount-1", "2026-08-01T00:00:00.000Z", "done", {
      completedAt: "2026-08-01T00:00:30.000Z", bytes: 2048,
    });

    const [ok, payload] = await call("workspace.mount.history", {
      workspaceId: "ws-1", mountId: "mount-1",
    });
    expect(ok).toBe(true);
    const { runs } = payload as { runs: Array<Record<string, unknown>> };
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      id: "op-mount-1-2026-08-01T00:00:00.000Z",
      status: "done",
      startedAt: "2026-08-01T00:00:00.000Z",
      completedAt: "2026-08-01T00:00:30.000Z",
      durationMs: 30_000,
      bytesTransferred: 2048,
      resync: false,
    });
  });

  it("marks a re-baseline, because a successful one still deleted nothing (#492)", async () => {
    seedMount("ws-1", "mount-1");
    seedRun("mount-1", "2026-08-02T00:00:00.000Z", "done", { resync: 1 });

    const [, payload] = await call("workspace.mount.history", {
      workspaceId: "ws-1", mountId: "mount-1",
    });
    // The flag is why an operator cannot read "done" as "my deletions
    // propagated": a resync pass copies what is missing and deletes nothing.
    expect((payload as { runs: Array<{ resync: boolean }> }).runs[0]!.resync).toBe(true);
  });

  it("classifies a failure into the friendly line the panel shows", async () => {
    seedMount("ws-1", "mount-1");
    seedRun("mount-1", "2026-08-03T00:00:00.000Z", "failed", { error: "directory not found" });

    const [, payload] = await call("workspace.mount.history", {
      workspaceId: "ws-1", mountId: "mount-1",
    });
    const run = (payload as { runs: Array<Record<string, unknown>> }).runs[0]!;
    expect(run.status).toBe("failed");
    // friendlyError/errorKind come from the shared classifier, so the panel
    // never shows a raw rclone line.
    expect(run).toHaveProperty("friendlyError");
    expect(run).toHaveProperty("errorKind");
  });

  it("newest first, and the limit clamps into 1..50 with 10 by default", async () => {
    seedMount("ws-1", "mount-1");
    for (let i = 1; i <= 12; i += 1) {
      seedRun("mount-1", `2026-08-${String(i).padStart(2, "0")}T00:00:00.000Z`, "done");
    }
    const runs = async (limit?: unknown) => {
      const [, payload] = await call("workspace.mount.history", {
        workspaceId: "ws-1", mountId: "mount-1", ...(limit === undefined ? {} : { limit }),
      });
      return (payload as { runs: Array<{ startedAt: string }> }).runs;
    };

    const first = await runs();
    expect(first).toHaveLength(10);
    expect(first[0]!.startedAt).toBe("2026-08-12T00:00:00.000Z");
    expect(await runs(3)).toHaveLength(3);
    expect(await runs(999)).toHaveLength(12);
    // Same asymmetry the cloud TOOL has, and for the same reason: 0 is falsy
    // so it falls back to the default ten, while -5 is truthy and clamps to
    // the floor of one.
    expect(await runs(0)).toHaveLength(10);
    expect(await runs(-5)).toHaveLength(1);
  });

  it("refuses a mount from another workspace -- and does it with a different code than the TOOL", async () => {
    seedMount("ws-1", "mount-mine");
    seedMount("ws-2", "mount-theirs");

    const [ok, payload] = await call("workspace.mount.history", {
      workspaceId: "ws-1", mountId: "mount-theirs",
    });
    expect(ok).toBe(false);
    // The RPC says `mount_point_not_found` / "Cloud folder not found." where
    // workspace_cloud_history says `mount_not_found` and names the workspace.
    // Two surfaces over one query, two vocabularies -- recorded rather than
    // reconciled, because a move is not the commit that changes either.
    expect(payload).toMatchObject({
      error: "mount_point_not_found",
      message: "Cloud folder not found.",
    });
  });
});

describe("workspace.mount.resync", () => {
  it("answers immediately and does not wait for the re-baseline", async () => {
    seedMount("ws-1", "mount-1");
    const [ok, payload] = await call("workspace.mount.resync", {
      workspaceId: "ws-1", mountId: "mount-1",
    });
    // Fire-and-forget by design: a full re-baseline of a big drive runs far
    // longer than a request should block, and the outcome lands in
    // sync_operations for workspace.mount.history to report.
    expect(ok).toBe(true);
    expect(payload).toMatchObject({ started: true, mountId: "mount-1" });
  });

  it("refuses a mount from another workspace before starting anything", async () => {
    seedMount("ws-1", "mount-mine");
    seedMount("ws-2", "mount-theirs");
    const [ok, payload] = await call("workspace.mount.resync", {
      workspaceId: "ws-1", mountId: "mount-theirs",
    });
    expect(ok).toBe(false);
    expect(payload).toMatchObject({ error: "mount_point_not_found" });
  });
});

/**
 * verify-43: both ids are bound straight into the mount-ownership lookup, so a
 * call missing one made better-sqlite3 refuse the bind and each method returned
 * its own `*_failed` code carrying `Provided value cannot be bound to SQLite
 * parameter 2.` -- a driver sentence naming an argument position in a query the
 * caller never saw. Harmless while refusal sentences were being swallowed;
 * an operator reads it now.
 */
describe("the mount methods refuse a call that names no target", () => {
  const methods = [
    "workspace.mount.resync",
    "workspace.mount.history",
    "workspace.mount.progress",
  ] as const;

  it.each(methods)("%s says which argument is missing", async (method) => {
    seedMount("ws-1", "mount-1");

    const [okNoWorkspace, missingWorkspace] = await call(method, { mountId: "mount-1" });
    expect(okNoWorkspace).toBe(false);
    expect(missingWorkspace).toEqual({
      error: "missing_param",
      message: "workspaceId is required.",
    });

    const [okNoMount, missingMount] = await call(method, { workspaceId: "ws-1" });
    expect(okNoMount).toBe(false);
    expect(missingMount).toEqual({ error: "missing_param", message: "mountId is required." });

    // A blank id is not a valid id either, and refusing it beats the
    // "Cloud folder not found." a lookup on "" would have answered.
    const [okBlank, blank] = await call(method, { workspaceId: "  ", mountId: "mount-1" });
    expect(okBlank).toBe(false);
    expect(blank).toEqual({ error: "missing_param", message: "workspaceId is required." });

    // The string nobody should ever read again.
    for (const payload of [missingWorkspace, missingMount, blank]) {
      expect(JSON.stringify(payload)).not.toMatch(/SQLite parameter/);
    }
  });

  // The control. Without it the guard could refuse everything and the cases
  // above would still pass: each method must still reach the store and answer
  // from it for a well-formed call.
  it.each(methods)("%s still reaches the store when both ids are given", async (method) => {
    seedMount("ws-1", "mount-1");

    const [ok, payload] = await call(method, { workspaceId: "ws-1", mountId: "mount-1" });

    expect(ok).toBe(true);
    expect(payload).not.toMatchObject({ error: "missing_param" });

    // And the ownership check still runs, on a mount that exists but is not
    // this workspace's -- proving the guard did not replace it.
    seedMount("ws-2", "mount-theirs");
    const [okTheirs, theirs] = await call(method, {
      workspaceId: "ws-1",
      mountId: "mount-theirs",
    });
    expect(okTheirs).toBe(false);
    expect(theirs).toMatchObject({ error: "mount_point_not_found" });
  });
});

/**
 * The census: after verify-43 removed the missing-id bind error from these
 * catches, what is left is a real fault -- and better-sqlite3 puts its own text
 * in `error.message`. The three methods rendered it straight to the caller.
 *
 * The fixture is the leak: dropping the table the handler queries makes the
 * driver throw with its own vocabulary in the message.
 */
describe("a failed mount query does not render the driver's words", () => {
  const methods = [
    "workspace.mount.progress",
    "workspace.mount.history",
    "workspace.mount.resync",
  ] as const;
  const expected: Record<string, { error: string; message: string }> = {
    "workspace.mount.progress": {
      error: "mount_progress_failed",
      message: "Failed to read sync progress.",
    },
    "workspace.mount.history": {
      error: "mount_history_failed",
      message: "Failed to read sync history.",
    },
    "workspace.mount.resync": {
      error: "mount_resync_failed",
      message: "Failed to start resync.",
    },
  };

  it.each(methods)("%s answers its own sentence", async (method) => {
    seedMount("ws-1", "mount-1");
    getDb().prepare("DROP TABLE workspace_mount_points").run();

    const [ok, payload] = await call(method, { workspaceId: "ws-1", mountId: "mount-1" });

    // This IS the fixture control: with the table present every one of these
    // succeeds, so a `false` here is proof the drop really did fault and the
    // catch really did run.
    expect(ok).toBe(false);
    expect(payload).toEqual(expected[method]);
    expect(JSON.stringify(payload)).not.toMatch(/no such table|sqlite/i);
  });
});
