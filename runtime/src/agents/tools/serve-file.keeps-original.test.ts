/**
 * serve_file never touches a file it did not create (#856).
 *
 * The `serve` action registers the caller's own path, usually a workspace
 * file, and every way a serve ends (the TTL sweep, a fetch after expiry, a
 * `list` that prunes, an explicit `remove`) unlinked `entry.filePath`. That is
 * right for `write_and_serve`, whose file is a temporary copy made for the
 * serve, and it deleted the original for `serve`: four project workspace files
 * went missing ten minutes after a background job served them, with no delete
 * on record, while a fifth file in the same folder that was not served stayed.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetMaintenanceRegistrationsForTest,
  type MaintenanceScheduler,
  startMaintenanceScheduler,
} from "../../gateway/maintenance-scheduler.js";
import { __resetPeriodicTasksForTest } from "../../infra/periodic-tasks.js";
import { SERVED_FILE_CLEANUP_JOB, createServeFileTool, serveFileHttpHandler } from "./serve-file.js";

// The served files sit in a workspace the agent may read (#864 checks that);
// the workspace access layer is stubbed to say so for this test's folder.
const workspace = vi.hoisted(() => ({ root: "" }));
vi.mock("../../workspaces/access.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../workspaces/access.js")>()),
  requireWorkspacePathAccess: async (target: string) => {
    if (workspace.root && target.startsWith(`${workspace.root}${path.sep}`)) {
      return { workspace: { id: "ws-test", localPath: workspace.root }, basePath: undefined, entitlement: "workspace" };
    }
    throw new Error("workspace_not_found_or_inaccessible");
  },
}));

// host_site mounts share the /__files__ namespace and are asked first; none
// exists here, so the handler falls through to the ephemeral file.
vi.mock("./host-site.js", () => ({
  tryServeMountedSite: async () => false,
  tryServeMountedSitePost: async () => false,
}));

const MINUTE = 60_000;

let dir: string;
// The minute sweep is a job on the gateway's maintenance scheduler (#13).
let gateway: MaintenanceScheduler;

function resetServeFileState(): void {
  const g = globalThis as Record<string, unknown>;
  delete g.__serveFileStore;
  delete g.__serveFileCleanup;
}

async function run(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  // One agent throughout: `list` and `remove` act only on the caller's own serves.
  const result = await createServeFileTool({ agentId: "writer" }).execute("call", params);
  return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

/** GET /__files__/<token>/<name> through the real handler; the status and body. */
async function fetchServed(url: string): Promise<{ status: number; body: Buffer }> {
  const res = new PassThrough() as PassThrough & { writeHead: (status: number) => void; statusCode: number };
  res.statusCode = 0;
  res.writeHead = (status: number) => {
    res.statusCode = status;
  };
  const chunks: Buffer[] = [];
  res.on("data", (chunk: Buffer) => chunks.push(chunk));
  const ended = new Promise<void>((resolve) => res.on("end", () => resolve()));
  await serveFileHttpHandler({ method: "GET", url, headers: {} }, res);
  await ended;
  return { status: res.statusCode, body: Buffer.concat(chunks) };
}

/**
 * Let the fire-and-forget unlinks a serve's end started finish. They run on
 * the thread pool, so wait on real filesystem round trips behind them rather
 * than on the event loop alone.
 */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    await fs.promises.stat(dir);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function writeWorkspaceFile(name: string, bytes: Buffer): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, bytes);
  return file;
}

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "serve-file-keeps-original-")));
  workspace.root = dir;
  resetServeFileState();
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout", "performance"] });
  vi.setSystemTime(new Date("2026-09-24T04:12:00.000Z"));
  __resetMaintenanceRegistrationsForTest();
  gateway = startMaintenanceScheduler({
    jobs: [],
    acceptRegistrations: true,
    log: { info: () => {}, warn: () => {}, error: () => {} },
  });
});

afterEach(() => {
  void gateway.stop({ timeoutMs: 0 });
  __resetMaintenanceRegistrationsForTest();
  __resetPeriodicTasksForTest();
  vi.useRealTimers();
  resetServeFileState();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("serving an existing file", () => {
  it("leaves the file in place, byte for byte, after the serve is fetched and expires", async () => {
    const bytes = Buffer.from("quarterly figures\n\u0000ÿbinary tail", "utf-8");
    const file = writeWorkspaceFile("report.pdf", bytes);

    const served = await run({ action: "serve", path: file, ttlMinutes: 5 });
    const fetched = await fetchServed(String(served.url));
    expect(fetched.status).toBe(200);
    expect(fetched.body.equals(bytes)).toBe(true);

    // Past the TTL: the minute sweep runs, then a late fetch finds it expired.
    await vi.advanceTimersByTimeAsync(6 * MINUTE);
    await settle();
    expect((await fetchServed(String(served.url))).status).toBe(404);
    await settle();

    expect(fs.existsSync(file)).toBe(true);
    expect(fs.readFileSync(file).equals(bytes)).toBe(true);
  });

  it("leaves the file in place however the serve ends: list pruning or remove", async () => {
    const pruned = writeWorkspaceFile("pruned.csv", Buffer.from("a,b\n1,2\n"));
    const removed = writeWorkspaceFile("removed.png", Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    await run({ action: "serve", path: pruned, ttlMinutes: 1 });
    const second = await run({ action: "serve", path: removed, ttlMinutes: 30 });
    vi.setSystemTime(Date.now() + 2 * MINUTE);
    await run({ action: "list" });
    await run({ action: "remove", token: second.token });
    await settle();

    expect(fs.readFileSync(pruned, "utf-8")).toBe("a,b\n1,2\n");
    expect([...fs.readFileSync(removed)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });
});

describe("serving content written for the serve", () => {
  it("still deletes its own temporary copy when the serve ends", async () => {
    const served = await run({
      action: "write_and_serve",
      base64: Buffer.from("one-time preview").toString("base64"),
      filename: "preview.txt",
      ttlMinutes: 1,
    });
    const store = (globalThis as Record<string, unknown>).__serveFileStore as Map<string, { filePath: string }>;
    const tempCopy = store.get(String(served.token))!.filePath;
    expect(fs.existsSync(tempCopy)).toBe(true);

    await run({ action: "remove", token: served.token });
    for (let i = 0; i < 200 && fs.existsSync(tempCopy); i += 1) {
      await settle();
    }

    expect(fs.existsSync(tempCopy)).toBe(false);
  });
});

describe("the expiry sweep", () => {
  it("runs once a minute on the maintenance scheduler, ending a serve whose time is up and deleting the copy made for it", async () => {
    const intervals = vi.spyOn(globalThis, "setInterval");
    try {
      const served = await run({
        action: "write_and_serve",
        base64: Buffer.from("swept preview").toString("base64"),
        filename: "swept.txt",
        ttlMinutes: 1,
      });
      expect(gateway.snapshot().jobs.map((job) => [job.name, job.intervalMs])).toEqual([
        [SERVED_FILE_CLEANUP_JOB, MINUTE],
      ]);
      expect(gateway.tasks.listTasks().tasks[0]).toMatchObject({ label: "Served file cleanup" });
      expect(intervals).not.toHaveBeenCalled();
      const store = (globalThis as Record<string, unknown>).__serveFileStore as Map<string, { filePath: string }>;
      const servedKey = String(served.token);
      const tempCopy = store.get(servedKey)!.filePath;

      // The first sweep finds it at the end of its minute, not past it.
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(store.has(servedKey)).toBe(true);
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(store.has(servedKey)).toBe(false);
      for (let i = 0; i < 200 && fs.existsSync(tempCopy); i += 1) {
        await settle();
      }
      expect(fs.existsSync(tempCopy)).toBe(false);
      expect(gateway.snapshot().jobs[0]).toMatchObject({ runs: 2, lastOutcome: "ok" });
    } finally {
      intervals.mockRestore();
    }
  });
});
