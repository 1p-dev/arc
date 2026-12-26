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
 *
 * Inside a workspace, the gateway's protected stores (config, credentials,
 * pairing, environment files) are not published: a mount of one is refused,
 * and a file the agent file policy protects is not served from any mount,
 * whenever the mount was made.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const workspaceGet = vi.hoisted(() => vi.fn());
/** Run once just before the file open, after the mount's folder was checked: the window #154 names. */
const beforeOpen = vi.hoisted(() => ({ run: undefined as undefined | (() => Promise<void>) }));

vi.mock("../../infra/fs-safe.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../infra/fs-safe.js")>();
  return {
    ...actual,
    openFileWithinRoot: async (params: Parameters<typeof actual.openFileWithinRoot>[0]) => {
      const run = beforeOpen.run;
      beforeOpen.run = undefined;
      await run?.();
      return actual.openFileWithinRoot(params);
    },
  };
});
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

const { initHostSite, createHostSiteTool, hostedSiteFolder, tryServeMountedSite, __resetHostSiteStateForTests } =
  await import("./host-site.js");
const { PAGE_TRANSITIONS_STYLE } = await import("./host-site-page-transitions.js");
const { DEVICE_VIEWPORT_TAG, LOCATION_REPORT_SCRIPT } = await import("./host-site-page-head.js");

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
  beforeOpen.run = undefined;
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

  it("puts the page-transition rule, the viewport and the location report in an HTML page's head, with the length to match, and leaves other files alone", async () => {
    await fs.writeFile(
      path.join(workspaceDir, "site", "about.html"),
      "<!doctype html><html><head><title>About</title></head><body>about</body></html>",
      "utf-8",
    );
    await registerMount("site");

    const about = await get("/about.html");
    expect(about.body).toBe(
      `<!doctype html><html><head>${DEVICE_VIEWPORT_TAG}${LOCATION_REPORT_SCRIPT}${PAGE_TRANSITIONS_STYLE}<title>About</title></head><body>about</body></html>`,
    );
    expect(Number(about.headers["Content-Length"])).toBe(Buffer.byteLength(about.body));
    expect((await get("/assets/app.css")).body).toBe("body{}");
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

  it.runIf(process.platform !== "win32")(
    "does not follow the mount's folder swapped for a link out between its check and the file's open (#154)",
    async () => {
      await fs.writeFile(path.join(outsideDir, "index.html"), "outside the workspace", "utf-8");
      await registerMount("site");
      beforeOpen.run = async () => {
        await fs.rename(path.join(workspaceDir, "site"), path.join(workspaceDir, "site.orig"));
        await fs.symlink(outsideDir, path.join(workspaceDir, "site"));
      };

      const res = await get("/index.html");

      expect(res.status).toBe(404);
      expect(res.body).not.toContain("outside the workspace");
    },
  );

  it("refuses an encoded climb out of the mount", async () => {
    await registerMount("site");

    const res = await get("/..%2F..%2Foutside%2Fprivate.txt");

    expect(res.status).toBe(400);
  });
});

describe("the gateway's protected stores inside a workspace", () => {
  // An operator-added workspace (a home folder, say) can contain the gateway's
  // state. The agent file policy keeps its stores private there, for hosting
  // as for every other agent file tool.
  const previousEnv = {
    PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
    PLAYER_ONE_CONFIG_PATH: process.env.PLAYER_ONE_CONFIG_PATH,
  };
  let gatewayState = "";

  beforeEach(async () => {
    gatewayState = path.join(workspaceDir, "gateway-state");
    process.env.PLAYER_ONE_STATE_DIR = gatewayState;
    process.env.PLAYER_ONE_CONFIG_PATH = path.join(gatewayState, "1p.json");
    await fs.mkdir(path.join(gatewayState, "devices"), { recursive: true });
    await fs.writeFile(path.join(gatewayState, "devices", "paired.json"), "device tokens", "utf-8");
    await fs.writeFile(path.join(gatewayState, "1p.json"), "gateway config", "utf-8");
    await fs.writeFile(path.join(gatewayState, ".env"), "endpoint key", "utf-8");
    await fs.writeFile(path.join(gatewayState, "notes.txt"), "plain notes", "utf-8");
  });

  afterEach(() => {
    for (const [name, value] of Object.entries(previousEnv)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  });

  it("refuses to mount a protected store", async () => {
    requireWorkspaceBasePathAccess.mockResolvedValue({
      workspace: { id: "ws-1", localPath: workspaceDir },
      basePath: "gateway-state/devices",
    });
    initHostSite(stateDir);

    const result = await createHostSiteTool({ agentId: "writer", sessionKey: "agent:writer:main" }).execute("call", {
      action: "mount",
      workspaceId: "ws-1",
      dirPath: "gateway-state/devices",
    });

    expect(JSON.parse(result.content[0].text)).toMatchObject({ error: "protected_path" });
  });

  it("serves none of the protected files from a mount that contains them", async () => {
    await registerMount("gateway-state");

    for (const rest of ["/devices/paired.json", "/1p.json", "/.env"]) {
      const res = await get(rest);
      expect(res.status, rest).toBe(404);
      expect(res.body, rest).not.toMatch(/device tokens|gateway config|endpoint key/);
    }
    expect((await get("/notes.txt")).body).toBe("plain notes");
  });

  it("serves nothing from a mount of a protected store made before the check", async () => {
    await registerMount("gateway-state/devices");

    const res = await get("/paired.json");

    expect(res.status).toBe(404);
    expect(res.body).not.toContain("device tokens");
  });

  it("still serves a hardlinked asset", async () => {
    await fs.link(path.join(workspaceDir, "site", "assets", "app.css"), path.join(workspaceDir, "site", "linked.css"));
    await registerMount("site");

    expect((await get("/linked.css")).body).toBe("body{}");
  });
});

describe("secret-bearing files in a site folder", () => {
  const files: Record<string, string> = {
    ".env": "PRIVATE env file",
    ".env.local": "PRIVATE local env file",
    ".env.production": "PRIVATE production env file",
    ".env.example": "template with no values",
    ".git/config": "PRIVATE repository config",
    ".npmrc": "PRIVATE npm config",
    ".ssh/id_ed25519": "PRIVATE key",
    "nested/.env": "PRIVATE nested env file",
    ".well-known/security.txt": "Contact: https://example.test/report",
    ".well-known/x": "well-known x",
    ".nojekyll": "",
    ".htaccess": "Options -Indexes",
    ".vite/manifest.json": "{}",
  };

  beforeEach(async () => {
    for (const [relative, content] of Object.entries(files)) {
      const target = path.join(workspaceDir, "site", relative);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, content, "utf-8");
    }
    await registerMount("site");
  });

  it("answers as missing for environment files, a Git repository, npm credentials and SSH keys", async () => {
    for (const rest of [
      "/.env",
      "/.env.local",
      "/.env.production",
      "/.git/config",
      "/.git/",
      "/.npmrc",
      "/.ssh/id_ed25519",
      "/nested/.env",
      "/.ENV",
      "/%2eenv",
      "/assets/../.env",
      "/.git%2fconfig",
    ]) {
      const res = await get(rest);
      expect(res.status, rest).toBe(404);
      expect(res.body, rest).not.toMatch(/PRIVATE/);
    }
  });

  it.runIf(process.platform !== "win32")(
    "answers as missing through a linked folder that leads to a Git repository or SSH keys",
    async () => {
      // The request names an innocent folder; the link inside the site leads
      // to `.git` or `.ssh`, so the rule is read on the path actually opened.
      await fs.symlink(".git", path.join(workspaceDir, "site", "x"));
      await fs.symlink(".ssh", path.join(workspaceDir, "site", "keys"));
      await fs.mkdir(path.join(workspaceDir, "site", "nested"), { recursive: true });
      await fs.symlink("../.git", path.join(workspaceDir, "site", "nested", "repo"));

      for (const rest of ["/x/config", "/keys/id_ed25519", "/nested/repo/config", "/x/"]) {
        const res = await get(rest);
        expect(res.status, rest).toBe(404);
        expect(res.body, rest).not.toMatch(/PRIVATE/);
      }
    },
  );

  it.runIf(process.platform !== "win32")(
    "still serves through a linked folder that leads to ordinary files",
    async () => {
      await fs.symlink("assets", path.join(workspaceDir, "site", "static"));
      await fs.symlink(".well-known", path.join(workspaceDir, "site", "wk"));

      expect((await get("/static/app.css")).body).toBe("body{}");
      expect((await get("/wk/x")).body).toBe("well-known x");
    },
  );

  it("still serves every other dotfile, the .env.example template and the site itself", async () => {
    expect((await get("/.env.example")).body).toBe("template with no values");
    expect((await get("/.well-known/x")).body).toBe("well-known x");
    expect((await get("/.well-known/security.txt")).status).toBe(200);
    expect((await get("/.nojekyll")).status).toBe(200);
    expect((await get("/.htaccess")).body).toBe("Options -Indexes");
    expect((await get("/.vite/manifest.json")).body).toBe("{}");
    expect((await get("/")).body).toContain("live");
    expect((await get("/assets/app.css")).body).toBe("body{}");
  });

  it.each([
    { dirPath: ".git", rest: "/config", file: ".git/config", content: "PRIVATE repo config" },
    { dirPath: "sub/.ssh", rest: "/id_ed25519", file: "sub/.ssh/id_ed25519", content: "PRIVATE ssh key" },
    { dirPath: ".env.d", rest: "/secret.txt", file: ".env.d/secret.txt", content: "PRIVATE env dir" },
  ])(
    "serves nothing when a persisted mount root itself is under $dirPath",
    async ({ dirPath, rest, file, content }) => {
      const absFile = path.join(workspaceDir, file);
      await fs.mkdir(path.dirname(absFile), { recursive: true });
      await fs.writeFile(absFile, content, "utf-8");
      await registerMount(dirPath);

      const res = await get(rest);
      expect(res.status, dirPath).toBe(404);
      expect(res.body, dirPath).not.toContain("PRIVATE");
    },
  );

  it.runIf(process.platform !== "win32")(
    "serves nothing when a persisted mount root is a symlink to .git inside the workspace",
    async () => {
      const gitConfig = path.join(workspaceDir, ".git", "config");
      await fs.mkdir(path.dirname(gitConfig), { recursive: true });
      await fs.writeFile(gitConfig, "PRIVATE repo config", "utf-8");
      await fs.symlink(".git", path.join(workspaceDir, "public-repo"));
      await registerMount("public-repo");

      const res = await get("/config");
      expect(res.status).toBe(404);
      expect(res.body).not.toContain("PRIVATE");
    },
  );

  it.each([".git", "sub/.ssh", ".env.d"])("refuses to mount a secret-bearing directory %s", async (dirPath) => {
    const absDir = path.join(workspaceDir, dirPath);
    await fs.mkdir(absDir, { recursive: true });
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
  });

  it.runIf(process.platform !== "win32")("refuses to mount a workspace symlink that points to .git", async () => {
    await fs.mkdir(path.join(workspaceDir, ".git"), { recursive: true });
    await fs.symlink(".git", path.join(workspaceDir, "linked-git"));
    requireWorkspaceBasePathAccess.mockResolvedValue({
      workspace: { id: "ws-1", localPath: workspaceDir },
      basePath: "linked-git",
    });
    initHostSite(stateDir);

    const result = await createHostSiteTool({ agentId: "writer", sessionKey: "agent:writer:main" }).execute("call", {
      action: "mount",
      workspaceId: "ws-1",
      dirPath: "linked-git",
    });

    expect(JSON.parse(result.content[0].text)).toMatchObject({ error: "protected_path" });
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

describe("the folder of a hosted site", () => {
  const address = `/__files__/${MOUNT_ID}/`;
  afterEach(() => vi.unstubAllEnvs());

  async function registerEntry(entry: Record<string, unknown>): Promise<void> {
    const registry = {
      [MOUNT_ID]: { id: MOUNT_ID, workspaceId: "ws-1", dirPath: "site", createdAt: 1_755_000_000_000, ...entry },
    };
    await fs.writeFile(path.join(stateDir, "site-mounts.json"), JSON.stringify(registry), "utf-8");
    initHostSite(stateDir);
  }

  it("is relative to its workspace, and told for that workspace alone", async () => {
    await registerMount("site/");
    await expect(hostedSiteFolder(address, "ws-1")).resolves.toBe("site");
    await expect(hostedSiteFolder(`/__files__/${MOUNT_ID}`, "ws-1")).resolves.toBe("site");
    await expect(hostedSiteFolder(address, "ws-2")).resolves.toBeUndefined();
    await expect(hostedSiteFolder("/__files__/unknown/", "ws-1")).resolves.toBeUndefined();
  });

  it("is empty for the workspace's root", async () => {
    await registerMount("");
    await expect(hostedSiteFolder(address, "ws-1")).resolves.toBe("");
  });

  it("is told for this instance's own addresses, and for no other host with the same path", async () => {
    vi.stubEnv("PLAYER_ONE_PUBLIC_URL", "https://arc.example");
    vi.stubEnv("PLAYER_ONE_CONTENT_URL", "https://content.example");
    await registerMount("site");
    await expect(hostedSiteFolder(`https://content.example${address}`, "ws-1")).resolves.toBe("site");
    await expect(hostedSiteFolder(`https://arc.example${address}`, "ws-1")).resolves.toBe("site");
    for (const other of [
      "https://elsewhere.example",
      "http://content.example",
      "//elsewhere.example",
      "http://same-site.invalid",
    ]) {
      await expect(hostedSiteFolder(`${other}${address}`, "ws-1"), other).resolves.toBeUndefined();
    }
  });

  it.each(["/etc", "../outside", "site/../../outside"])(
    "is not told for a registry entry that says %s",
    async (dirPath) => {
      await registerMount(dirPath);
      await expect(hostedSiteFolder(address, "ws-1")).resolves.toBeUndefined();
    },
  );

  it("is not told when a link leads it out of the workspace, or the workspace is gone", async () => {
    await fs.symlink(outsideDir, path.join(workspaceDir, "linked"));
    await registerMount("linked");
    await expect(hostedSiteFolder(address, "ws-1")).resolves.toBeUndefined();
    await registerMount("site");
    workspaceGet.mockResolvedValue(null);
    await expect(hostedSiteFolder(address, "ws-1")).resolves.toBeUndefined();
  });

  it("is not told for a managed app or an expired site", async () => {
    await registerEntry({ kind: "app" });
    await expect(hostedSiteFolder(address, "ws-1")).resolves.toBeUndefined();
    __resetHostSiteStateForTests();
    await registerEntry({ kind: "static", expiresAt: 1 });
    await expect(hostedSiteFolder(address, "ws-1")).resolves.toBeUndefined();
  });
});
