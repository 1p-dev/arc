/**
 * The hosting registry loader: what happens to hosted sites when the one read
 * of `site-mounts.json` fails.
 *
 * Issue #364 -- a permanent static mount that was still registered, still
 * pointing at its workspace, returned 404 through its established public URL
 * after a runtime restart, then 200 later with nothing replaced.
 *
 * A registered mount can only 404 if the in-memory registry does not contain
 * it (a missing workspace answers 410, and a missing file 404s only when the
 * content really is gone). The loader reads the file once per process and
 * caches the result on globalThis forever, so a single transient read failure
 * -- at boot, which is exactly when `initHostSite` fires it -- makes every
 * hosted site on the instance 404 until the process is restarted.
 *
 * The failure injected here is a real one, not a mocked rejection: a directory
 * sitting where the registry file belongs makes `fs.readFile` throw EISDIR.
 * Any read fault (EACCES mid-chown, EMFILE under boot pressure, EIO) lands on
 * the same catch.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const workspaceGet = vi.fn();

vi.mock("../../runtime/src/workspaces/manager.js", () => ({
  workspaceGet: (id: string) => workspaceGet(id),
}));
vi.mock("../../runtime/src/agents/tools/host-app/supervisor.js", () => ({
  appLogs: vi.fn(),
  appRuntime: vi.fn(),
  defaultSpawn: vi.fn(),
  launchApp: vi.fn(),
  restartApp: vi.fn(),
  stopApp: vi.fn(),
}));
vi.mock("../../runtime/src/platform/player-one-admin/client.js", () => ({
  createPlayerOneAdminClientFromEnv: () => null,
}));
vi.mock("../../runtime/src/agents/tools/host-app/player-one-admin-binding.js", () => ({
  ensureStableBinding: vi.fn(),
  releasePublicAllocation: vi.fn(),
  describePublicUrl: vi.fn(() => ({ publicUrl: null })),
  liveBindingsFor: vi.fn(async () => undefined),
}));
vi.mock("../../runtime/src/gateway/loopback/client.js", () => ({
  withLoopbackGateway: vi.fn(),
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
}));
vi.mock("../../runtime/src/gateway/loopback/subagent-backend.js", () => ({
  createPluginSubagentBackend: vi.fn(),
  createLoopbackGatewaySubagentBackend: vi.fn(),
  shouldFallbackToLoopbackSubagent: () => false,
}));
const requireWorkspaceBasePathAccess = vi.fn();

vi.mock("../../runtime/src/workspaces/access.js", () => ({
  requireWorkspaceBasePathAccess: (...args: unknown[]) => requireWorkspaceBasePathAccess(...args),
}));

const {
  initHostSite,
  createHostSiteTool,
  reconcileHostApps,
  tryServeMountedSite,
  __resetHostSiteStateForTests,
} = await import("../../runtime/src/agents/tools/host-site.js");

const MOUNT_ID = "a1b2c3d4e5f60718293a4b5c6d7e8f90";

/** Minimal ServerResponse stand-in: records the status and body it was given. */
function fakeRes() {
  return {
    status: 0 as number,
    body: "" as string,
    headers: {} as Record<string, string>,
    writeHead(status: number, headers?: Record<string, string>) {
      this.status = status;
      this.headers = headers ?? {};
    },
    end(chunk?: string | Buffer) {
      this.body = chunk ? String(chunk) : "";
    },
  };
}

let stateDir = "";
let workspaceDir = "";

/** The registry exactly as a healthy instance holds it: one permanent static mount. */
function registryJson(): string {
  return (
    JSON.stringify(
      {
        [MOUNT_ID]: {
          id: MOUNT_ID,
          kind: "static",
          workspaceId: "ws-1",
          dirPath: "site",
          createdAt: 1_755_000_000_000,
        },
      },
      null,
      2,
    ) + "\n"
  );
}

beforeEach(async () => {
  __resetHostSiteStateForTests();
  workspaceGet.mockReset();
  requireWorkspaceBasePathAccess.mockReset();
  stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "host-site-state-"));
  workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "host-site-ws-"));
  await fs.mkdir(path.join(workspaceDir, "site"), { recursive: true });
  await fs.writeFile(path.join(workspaceDir, "site", "index.html"), "<h1>live</h1>", "utf-8");
  workspaceGet.mockResolvedValue({ id: "ws-1", localPath: workspaceDir });
  requireWorkspaceBasePathAccess.mockResolvedValue({
    workspace: { id: "ws-1", localPath: workspaceDir },
    basePath: "site",
  });
});

afterEach(async () => {
  __resetHostSiteStateForTests();
  await fs.rm(stateDir, { recursive: true, force: true });
  await fs.rm(workspaceDir, { recursive: true, force: true });
});

/** Serve the mount's index.html the way the /__files__ route does. */
async function serve() {
  const res = fakeRes();
  const handled = await tryServeMountedSite(MOUNT_ID, "/", `/__files__/${MOUNT_ID}/`, res, { kind: "own-origin" });
  return { handled, res };
}

describe("hosting registry load faults (#364)", () => {
  it("serves a registered mount when the registry reads cleanly", async () => {
    await fs.writeFile(path.join(stateDir, "site-mounts.json"), registryJson(), "utf-8");
    initHostSite(stateDir);

    const { handled, res } = await serve();
    expect(handled).toBe(true);
    expect(res.status).toBe(200);
    expect(res.body).toContain("live");
  });

  it("never answers 'no such mount' while the registry is unreadable", async () => {
    // Falling through to the ephemeral lookup answers 404, which states that
    // the site does not exist. We do not know that. The fault has to reach the
    // route boundary, which turns it into a 500 and logs it.
    const registryPath = path.join(stateDir, "site-mounts.json");
    await fs.mkdir(registryPath);
    initHostSite(stateDir);

    await expect(serve()).rejects.toThrow();
  });

  it("recovers the mount once a transient registry read fault clears", async () => {
    // Boot: the registry file cannot be read. `initHostSite` fires the load
    // during register(), so this is the fault landing at its likeliest moment.
    const registryPath = path.join(stateDir, "site-mounts.json");
    await fs.mkdir(registryPath);
    initHostSite(stateDir);
    await serve().catch(() => undefined);

    // The fault clears -- the registry was intact on disk the whole time, which
    // is what the reporter confirmed after the incident.
    await fs.rmdir(registryPath);
    await fs.writeFile(registryPath, registryJson(), "utf-8");

    // The reported bug: the process cached the failed read as "no mounts exist"
    // and answered 404 for every hosted site until someone restarted the
    // runtime, which is why the URL came back on its own later.
    const afterFault = await serve();
    expect(afterFault.handled).toBe(true);
    expect(afterFault.res.status).toBe(200);
    expect(afterFault.res.body).toContain("live");
  });

  it("boots without an unhandled rejection when the registry is unreadable", async () => {
    // A registry fault now propagates, so every fire-and-forget caller needs a
    // catch. Node turns an unhandled rejection into process exit, and both of
    // these run during register(), so a missed catch here is not a 404 -- it is
    // a runtime that crash-loops on boot and takes the whole instance with it.
    await fs.mkdir(path.join(stateDir, "site-mounts.json"));

    const rejections: unknown[] = [];
    const onRejection = (err: unknown) => rejections.push(err);
    process.on("unhandledRejection", onRejection);
    try {
      // Exactly what registerHttpRoutes does, in order.
      expect(() => initHostSite(stateDir)).not.toThrow();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(rejections).toEqual([]);

      // The boot autostart reports the fault to its caller, which catches it
      // (plugin/src/register/http-routes.ts). It must not resolve as though
      // the instance genuinely has nothing to relaunch.
      await expect(reconcileHostApps()).rejects.toThrow();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });

  it("logs the fault once, with the path and the reason, not once per request", async () => {
    // #364 was undiagnosable because this path was silent. It must be logged --
    // and bounded, because the read now retries per request, so a volume that
    // stays broken under load would bury the log it is meant to explain.
    const warn = vi.fn();
    await fs.mkdir(path.join(stateDir, "site-mounts.json"));
    initHostSite(stateDir, { logger: { warn } });

    for (let i = 0; i < 5; i++) await serve().catch(() => undefined);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("site-mounts.json");
    expect(warn.mock.calls[0]?.[0]).toContain("EISDIR");

    // A different fault is a different fact, so it is never suppressed.
    await fs.rmdir(path.join(stateDir, "site-mounts.json"));
    await fs.writeFile(path.join(stateDir, "site-mounts.json"), "{ nope", "utf-8");
    await serve().catch(() => undefined);

    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[1]?.[0]).toContain("JSON");
  });

  it("logs a registry write that never reached disk", async () => {
    // A mount that failed to persist used to be visible only to whoever asked
    // for it, and came back later as "my site vanished on restart".
    const warn = vi.fn();
    await fs.writeFile(path.join(stateDir, "site-mounts.json"), registryJson(), "utf-8");
    initHostSite(stateDir, { logger: { warn } });
    await serve(); // load the registry cleanly first

    // Make the write fail: the atomic rename cannot land on a directory.
    await fs.rm(path.join(stateDir, "site-mounts.json"));
    await fs.mkdir(path.join(stateDir, "site-mounts.json"));

    const result = await createHostSiteTool({}).execute("call-1", {
      action: "mount",
      workspaceId: "ws-1",
      dirPath: "site",
    });

    expect(JSON.stringify(result)).toContain("error");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("write failed");
  });

  it("never overwrites a registry it could not read", async () => {
    // The severe half of the same defect: an empty registry cached from a
    // failed read is written back by the next mount, so one unreadable boot
    // permanently destroys every other hosted site on the instance.
    const registryPath = path.join(stateDir, "site-mounts.json");
    const corrupt = '{ "not": valid json';
    await fs.writeFile(registryPath, corrupt, "utf-8");
    initHostSite(stateDir);

    await createHostSiteTool({}).execute("call-1", {
      action: "mount",
      workspaceId: "ws-1",
      dirPath: "site",
    });

    expect(await fs.readFile(registryPath, "utf-8")).toBe(corrupt);
  });

  it("treats an absent registry as genuinely empty and stops re-reading it", async () => {
    // A fresh instance has no file. That is not a fault, and it must not turn
    // into a disk read on every request to a hosted URL.
    initHostSite(stateDir);

    expect((await serve()).handled).toBe(false);

    // Writing the registry afterwards must not be picked up out of nowhere:
    // an empty registry is a real answer, cached like a successful load.
    await fs.writeFile(path.join(stateDir, "site-mounts.json"), registryJson(), "utf-8");
    expect((await serve()).handled).toBe(false);
  });

  it("does not let concurrent requests race the registry into different states", async () => {
    await fs.writeFile(path.join(stateDir, "site-mounts.json"), registryJson(), "utf-8");
    initHostSite(stateDir);

    const results = await Promise.all([serve(), serve(), serve(), serve()]);
    for (const { handled, res } of results) {
      expect(handled).toBe(true);
      expect(res.status).toBe(200);
    }
  });
});
