/**
 * Hosting never serves what crossed from another instance (private-repo/1p/shared-
 * documents, security review finding 17): a share member's incoming send under
 * `shared/<tag>/incoming/` and the A2A transfer inbox answer as missing from a
 * mount of the workspace root, and a mount inside either tree is refused, so a
 * member's `index.html` never runs on the gateway origin. A share's own copies
 * under `shared/<tag>/` are the agent's work and are served as before.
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
vi.mock("../../platform/player-one-admin/client.js", () => ({
  createPlayerOneAdminClientFromEnv: () => null,
}));
vi.mock("./host-app/player-one-admin-binding.js", () => ({
  ensureStableBinding: vi.fn(),
  releasePublicAllocation: vi.fn(),
  describePublicUrl: vi.fn(() => ({ publicUrl: null })),
  liveBindingsFor: vi.fn(async () => undefined),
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
  await tryServeMountedSite(MOUNT_ID, rest, `/__files__/${MOUNT_ID}${rest}`, res, { kind: "own-origin" });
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

describe("hosting never serves what crossed", () => {
  beforeEach(async () => {
    const incoming = path.join(workspaceDir, "shared", "0123456789abcdef", "incoming", "aaaa", "bbbb");
    await fs.mkdir(incoming, { recursive: true });
    await fs.writeFile(path.join(incoming, "x.html"), "<script>member</script>", "utf-8");
    await fs.mkdir(path.join(workspaceDir, "inbox", "0123"), { recursive: true });
    await fs.writeFile(path.join(workspaceDir, "inbox", "0123", "x.html"), "<script>peer</script>", "utf-8");
    await fs.writeFile(path.join(workspaceDir, "shared", "0123456789abcdef", "x.html"), "<h1>our copy</h1>", "utf-8");
  });

  it("answers a mount of the workspace root 404 for an incoming send and the inbox and serves a share's copy", async () => {
    await registerMount("");

    for (const rest of ["/shared/0123456789abcdef/incoming/aaaa/bbbb/x.html", "/inbox/0123/x.html"]) {
      const res = await get(rest);
      expect(res.status, rest).toBe(404);
      expect(res.body, rest).not.toContain("<script>");
    }
    expect((await get("/shared/0123456789abcdef/x.html")).body).toBe("<h1>our copy</h1>");
  });

  it("does not serve an incoming send reached through a link inside the site", async () => {
    await fs.symlink(path.join(workspaceDir, "shared"), path.join(workspaceDir, "site", "linked"));
    await registerMount("");

    const res = await get("/site/linked/0123456789abcdef/incoming/aaaa/bbbb/x.html");
    expect(res.status).toBe(404);
  });

  it.each(["shared/0123456789abcdef/incoming", "shared/0123456789abcdef/incoming/aaaa", "inbox", "inbox/0123"])(
    "refuses a mount root at %s",
    async (dirPath) => {
      requireWorkspaceBasePathAccess.mockResolvedValue({
        workspace: { id: "ws-1", localPath: workspaceDir },
        basePath: dirPath,
      });
      initHostSite(stateDir);

      const result = await createHostSiteTool({ agentId: "writer", sessionKey: "agent:writer:main" }).execute("call", {
        action: "mount",
        workspaceId: "ws-1",
        dirPath,
      });

      expect(JSON.parse(result.content[0].text)).toMatchObject({ error: "protected_path" });
    },
  );

  it("serves nothing from a mount of an incoming folder made before the check", async () => {
    await registerMount("shared/0123456789abcdef/incoming/aaaa/bbbb");

    expect((await get("/x.html")).status).toBe(404);
  });
});
