import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { workspaceHandlers } from "../../runtime/src/gateway/server-methods/workspace.js";

/**
 * The mount, sync-status and provider methods, driven through the runtime's own
 * handler table.
 * Third of the three suites written before the cutover; coverage plan in
 * TESTS.md section N.
 *
 * The rclone-backed members of these families (mount.add, sync, syncAll,
 * remotes.*, remote.*, oauth.*, rclone.status, sharepoint.*) are NOT here and
 * are recorded as N/A with their reason: they start a real transfer or read
 * rclone's own config, and the layers that own that behaviour have their own
 * suites. What is left is everything answerable from the stores.
 */
type Responded = [ok: boolean, payload?: unknown, error?: unknown];

let directory: string;
let previousBase: string | undefined;
const handlers = new Map<string, (opts: { params: Record<string, unknown>; respond: (...a: Responded) => void }) => Promise<void> | void>();

async function call(method: string, params: Record<string, unknown> = {}): Promise<Responded> {
  const handler = handlers.get(method);
  if (!handler) throw new Error(`no handler registered for ${method}`);
  const seen: Responded[] = [];
  await handler({ params, respond: (...args: Responded) => { seen.push(args); } });
  if (seen.length !== 1) throw new Error(`${method} responded ${seen.length} times`);
  return seen[0]!;
}

async function ok<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  const [success, payload] = await call(method, params);
  if (!success) throw new Error(`${method} failed: ${JSON.stringify(payload)}`);
  return payload as T;
}

async function makeWorkspace(name: string): Promise<{ id: string; localPath: string }> {
  return await ok<{ id: string; localPath: string }>("workspace.create", { name });
}

function seedMount(workspaceId: string, mountId: string): void {
  const now = new Date().toISOString();
  const db = getDb();
  db.prepare("INSERT OR IGNORE INTO workspace_remotes (id, provider, remoteName, createdAt) VALUES (?, ?, ?, ?)")
    .run("remote-1", "gdrive", "gdrive-test", now);
  db.prepare(
    `INSERT INTO workspace_mount_points
       (id, workspaceId, remoteId, remotePath, localSubPath, direction, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(mountId, workspaceId, "remote-1", "Backlog", "Drive/Backlog", "bisync", now);
}

beforeEach(() => {
  handlers.clear();
  directory = mkdtempSync(join(tmpdir(), "workspace-rpc-mounts-"));
  setPlayerOneDbPathForTests(":memory:");
  setDbPathForTests(":memory:");
  previousBase = process.env.WORKSPACE_BASE_PATH;
  process.env.WORKSPACE_BASE_PATH = join(directory, "workspaces");
  for (const [name, handler] of Object.entries(workspaceHandlers)) {
    handlers.set(name, handler as never);
  }
});

afterEach(() => {
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  if (previousBase === undefined) delete process.env.WORKSPACE_BASE_PATH;
  else process.env.WORKSPACE_BASE_PATH = previousBase;
  rmSync(directory, { recursive: true, force: true });
});

describe("workspace.mount.list", () => {
  it("answers, though nothing in the product calls it", async () => {
    const ws = await makeWorkspace("Reports");
    expect(await ok("workspace.mount.list", { workspaceId: ws.id })).toEqual([]);

    seedMount(ws.id, "mount-1");
    const mounts = await ok<Array<{ id: string; localSubPath: string }>>("workspace.mount.list", {
      workspaceId: ws.id,
    });
    expect(mounts.map((mount) => mount.id)).toEqual(["mount-1"]);

    // Pinned as a shape rather than as behaviour anyone depends on: this
    // method has NO caller in the UI, which reads mounts from workspace.get
    // instead. It still moves in the cutover -- deleting a live advertised
    // method is a product decision, not a lane's.
  });
});

describe("workspace.get is where the UI actually reads mounts", () => {
  it("carries the mount, and loses it when mount.remove takes it away", async () => {
    const ws = await makeWorkspace("Reports");
    seedMount(ws.id, "mount-1");

    const before = await ok<{ mounts: Array<{ id: string }> }>("workspace.get", { id: ws.id });
    expect(before.mounts.map((mount) => mount.id)).toEqual(["mount-1"]);

    await ok("workspace.mount.remove", { workspaceId: ws.id, mountId: "mount-1" });

    // The caller discards mount.remove's payload and re-reads workspace.get,
    // so this listing is the contract rather than the removal's own answer.
    const after = await ok<{ mounts: unknown[] }>("workspace.get", { id: ws.id });
    expect(after.mounts).toEqual([]);
  });
});

describe("workspace.mount.preflight", () => {
  it("refuses an empty selection before it goes near rclone", async () => {
    const ws = await makeWorkspace("Reports");
    seedMount(ws.id, "mount-1");

    const [success, payload] = await call("workspace.mount.preflight", {
      workspaceId: ws.id,
      remoteId: "remote-1",
      remotePaths: [],
      direction: "bisync",
    });

    // This is the only part of preflight answerable without a real remote:
    // sizing the chosen folders needs rclone. The `decision`/`message`/
    // `sizelessFiles` fields the capacity dialog renders are therefore N/A
    // here (TESTS.md N23), and the policy behind them is pinned where it
    // lives, in workspace-mount-capacity{,-guard}.test.ts.
    expect(success).toBe(false);
    expect(payload).toMatchObject({
      error: "workspace_mount_preflight_failed",
      message: "Choose at least one cloud folder to sync.",
    });
  });
});

describe("workspace.sync.status", () => {
  function seedOperation(id: string, status: string, error?: string): void {
    getDb()
      .prepare(
        `INSERT INTO sync_operations
           (id, jobId, remoteId, mountId, direction, status, startedAt, completedAt, error, bytesTransferred, resync)
         VALUES (?, 'job-1', 'remote-1', 'mount-1', 'bisync', ?, ?, ?, ?, 0, 0)`,
      )
      .run(id, status, "2026-08-01T00:00:00.000Z", "2026-08-01T00:01:00.000Z", error ?? null);
  }

  it("reads back the four fields the sync bar renders", async () => {
    seedOperation("op-1", "done");
    const status = await ok<{
      status: string; error: string | null; startedAt: string; completedAt: string;
    }>("workspace.sync.status", { operationId: "op-1" });

    expect(status.status).toBe("done");
    expect(status.startedAt).toBe("2026-08-01T00:00:00.000Z");
    expect(status.completedAt).toBe("2026-08-01T00:01:00.000Z");
    expect(status).toHaveProperty("error");
  });

  it("carries a failure's error text, which is the whole point of polling it", async () => {
    seedOperation("op-2", "failed", "rclone: quota exceeded");
    const status = await ok<{ status: string; error: string }>("workspace.sync.status", {
      operationId: "op-2",
    });
    expect(status.status).toBe("failed");
    expect(status.error).toContain("quota exceeded");
  });

  it("says not_found for an operation that never existed", async () => {
    const [success, payload] = await call("workspace.sync.status", { operationId: "op-missing" });
    expect(success).toBe(false);
    expect(payload).toMatchObject({
      error: "not_found",
      message: "Sync operation op-missing not found.",
    });
  });
});

describe("workspace.providers.list", () => {
  it("describes the connect form the UI renders field by field", async () => {
    const providers = await ok<Array<{
      provider: string; configured: boolean; kind: string;
      fields?: Array<Record<string, unknown>>;
    }>>("workspace.providers.list", {});

    expect(providers.length).toBeGreaterThan(0);
    for (const provider of providers) {
      expect(typeof provider.provider).toBe("string");
      expect(typeof provider.configured).toBe("boolean");
      expect(typeof provider.kind).toBe("string");
    }
    // The one method in its family that needs no rclone process: the field
    // descriptors are a static table, and the UI builds a form out of them.
    const withFields = providers.find((provider) => (provider.fields?.length ?? 0) > 0);
    if (withFields) {
      const field = withFields.fields![0]!;
      expect(field).toHaveProperty("name");
      expect(field).toHaveProperty("type");
    }
  });
});
