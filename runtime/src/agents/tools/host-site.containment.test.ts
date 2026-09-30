/**
 * A hosted mount serves files from inside its own workspace and nowhere else.
 *
 * The route needs no session: the id in the address is the whole of its
 * protection. So the directory a mount names is checked on every request, not
 * only when the mount is made: `dirPath` must be relative with no `..`
 * segment, and the directory it names, links followed, must be inside the
 * workspace's real root. A file is opened inside the mount's real root, so a
 * link that leads out of the mount is not served either. The registry entries
 * below are written straight to `site-mounts.json`, as the registry is read.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const workspaceGet = vi.hoisted(() => vi.fn());
const requireWorkspaceBasePathAccess = vi.hoisted(() => vi.fn());

vi.mock("../../workspaces/manager.js", () => ({
  workspaceGet: (id: string) => workspaceGet(id),
}));
vi.mock("../../workspaces/access.js", () => ({
  requireWorkspaceBasePathAccess: (...args: unknown[]) => requireWorkspaceBasePathAccess(...args),
}));
vi.mock("./host-app/supervisor.js", () => ({
  appLogs: vi.fn(),
  appRuntime: vi.fn(),
  defaultSpawn: vi.fn(),
  launchApp: vi.fn(),
  restartApp: vi.fn(),
  stopApp: vi.fn(),
}));
vi.mock("../../platform/easy-admin/client.js", () => ({
  createEasyAdminClientFromEnv: () => null,
}));
vi.mock("./host-app/easy-admin-binding.js", () => ({
  ensureStableBinding: vi.fn(),
  releasePublicAllocation: vi.fn(),
}));
vi.mock("../../gateway/loopback/subagent-backend.js", () => ({
  createPluginSubagentBackend: vi.fn(),
  createLoopbackGatewaySubagentBackend: vi.fn(),
  shouldFallbackToLoopbackSubagent: () => false,
}));

const { initHostSite, createHostSiteTool, tryServeMountedSite, __resetHostSiteStateForTests } =
  await import("./host-site.js");

const MOUNT_ID = "0f1e2d3c4b5a69788796a5b4c3d2e1f0";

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

let root = "";
let stateDir = "";
let workspaceDir = "";
let outsideDir = "";

async function registerMount(dirPath: string): Promise<void> {
  const registry = {
    [MOUNT_ID]: { id: MOUNT_ID, kind: "static", workspaceId: "ws-1", dirPath, createdAt: 1_755_000_000_000 },
  };
  await fs.writeFile(path.join(stateDir, "site-mounts.json"), `${JSON.stringify(registry, null, 2)}\n`, "utf-8");
  initHostSite(stateDir);
}

async function get(rest: string) {
  const res = fakeRes();
  await tryServeMountedSite(MOUNT_ID, rest, `/__files__/${MOUNT_ID}${rest}`, res);
  return res;
}

beforeEach(async () => {
  __resetHostSiteStateForTests();
  workspaceGet.mockReset();
  requireWorkspaceBasePathAccess.mockReset();
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "host-site-containment-")));
  stateDir = path.join(root, "state");
  workspaceDir = path.join(root, "workspace");
  outsideDir = path.join(root, "outside");
  await fs.mkdir(stateDir, { recursive: true });
  await fs.mkdir(path.join(workspaceDir, "site", "assets"), { recursive: true });
  await fs.mkdir(outsideDir, { recursive: true });
  await fs.writeFile(path.join(workspaceDir, "site", "index.html"), "<h1>live</h1>", "utf-8");
  await fs.writeFile(path.join(workspaceDir, "site", "assets", "app.css"), "body{}", "utf-8");
  await fs.writeFile(path.join(outsideDir, "private.txt"), "outside the workspace", "utf-8");
  workspaceGet.mockResolvedValue({ id: "ws-1", localPath: workspaceDir });
});

afterEach(async () => {
  __resetHostSiteStateForTests();
  await fs.rm(root, { recursive: true, force: true });
});

describe("serving a mount", () => {
  it("serves the mount's own files and redirects a directory to its slash form", async () => {
    await registerMount("site");

    const index = await get("/");
    expect(index.status).toBe(200);
    expect(index.body).toContain("live");
    expect((await get("/assets/app.css")).body).toBe("body{}");
    expect((await get("/assets")).status).toBe(301);
  });

  it("serves nothing for a mount whose directory is absolute", async () => {
    await registerMount(outsideDir);

    const res = await get("/private.txt");

    expect(res.status).not.toBe(200);
    expect(res.body).not.toContain("outside the workspace");
  });

  it("serves nothing for a mount whose directory climbs out of the workspace", async () => {
    await registerMount("../outside");

    const res = await get("/private.txt");

    expect(res.status).not.toBe(200);
    expect(res.body).not.toContain("outside the workspace");
  });

  it.runIf(process.platform !== "win32")("serves nothing for a mount whose directory is a link out", async () => {
    await fs.symlink(outsideDir, path.join(workspaceDir, "linked"));
    await registerMount("linked");

    const res = await get("/private.txt");

    expect(res.status).not.toBe(200);
    expect(res.body).not.toContain("outside the workspace");
  });

  it.runIf(process.platform !== "win32")("does not follow a link inside the mount that leads out", async () => {
    await fs.symlink(path.join(outsideDir, "private.txt"), path.join(workspaceDir, "site", "notes.txt"));
    await fs.symlink(outsideDir, path.join(workspaceDir, "site", "more"));
    await registerMount("site");

    for (const rest of ["/notes.txt", "/more/private.txt"]) {
      const res = await get(rest);
      expect(res.status).toBe(404);
      expect(res.body).not.toContain("outside the workspace");
    }
  });

  it("refuses an encoded climb out of the mount", async () => {
    await registerMount("site");

    const res = await get("/..%2F..%2Foutside%2Fprivate.txt");

    expect(res.status).toBe(400);
  });
});

describe("making a mount", () => {
  it.runIf(process.platform !== "win32")("refuses a directory that is a link out of the workspace", async () => {
    await fs.symlink(outsideDir, path.join(workspaceDir, "linked"));
    requireWorkspaceBasePathAccess.mockResolvedValue({
      workspace: { id: "ws-1", localPath: workspaceDir },
      basePath: "linked",
    });
    initHostSite(stateDir);

    const result = await createHostSiteTool({ agentId: "writer", sessionKey: "agent:writer:main" }).execute("call", {
      action: "mount",
      workspaceId: "ws-1",
      dirPath: "linked",
    });

    expect(JSON.parse(result.content[0].text)).toMatchObject({ error: "bad_dir_path" });
  });

  it("still mounts a real directory inside the workspace", async () => {
    requireWorkspaceBasePathAccess.mockResolvedValue({
      workspace: { id: "ws-1", localPath: workspaceDir },
      basePath: "site",
    });
    initHostSite(stateDir);

    const result = await createHostSiteTool({ agentId: "writer", sessionKey: "agent:writer:main" }).execute("call", {
      action: "mount",
      workspaceId: "ws-1",
      dirPath: "site",
    });

    expect(JSON.parse(result.content[0].text)).toMatchObject({ dirPath: "site", url: expect.any(String) });
  });
});
