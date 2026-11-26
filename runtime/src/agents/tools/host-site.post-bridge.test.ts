/**
 * The interactive-page post bridge (local-ai #4). `__post__` answered 503
 * "host-site API not initialised" on every tenant from v0.3.255: the HTTP
 * routes had become core registrations and handed host-site a recorder api
 * with no runtime, and the bridge refused to run without one. A route handler
 * has no request scope, so the loopback gateway connection is the path that
 * lands the turn; it is taken straight away when the api carries no runtime.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { workspaceGet } = vi.hoisted(() => ({
  workspaceGet: vi.fn<(id: string) => Promise<{ id: string; localPath: string } | undefined>>(),
}));
const backends = vi.hoisted(() => ({
  loopbackRuns: [] as Array<Record<string, unknown>>,
  loopbackOpened: 0,
  pluginOpened: 0,
  loopbackFails: false,
}));

vi.mock("../../workspaces/manager.js", () => ({
  workspaceGet: (id: string) => workspaceGet(id),
}));
vi.mock("../../workspaces/access.js", () => ({
  requireWorkspaceBasePathAccess: vi.fn(),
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
  createPluginSubagentBackend: vi.fn(() => {
    backends.pluginOpened += 1;
    return {
      kind: "plugin-runtime",
      run: async () => {
        throw new Error("subagent methods are only available during a gateway request");
      },
      close: async () => undefined,
    };
  }),
  createLoopbackGatewaySubagentBackend: vi.fn(async () => {
    backends.loopbackOpened += 1;
    if (backends.loopbackFails) {
      throw new Error("PLAYER_ONE_GATEWAY_TOKEN is not set in the plugin environment");
    }
    return {
      kind: "loopback",
      run: async (request: Record<string, unknown>) => {
        backends.loopbackRuns.push(request);
        return { runId: "run-1" };
      },
      close: async () => undefined,
    };
  }),
  shouldFallbackToLoopbackSubagent: (error: unknown) =>
    /only available during a gateway request/.test(error instanceof Error ? error.message : String(error)),
}));

const { HOST_SITE_POST_TOKEN_HEADER } = await import("../../canon/wire-headers.js");
const {
  HOST_SITE_SHIM_FILE,
  HOST_SITE_SHIM_GLOBAL,
  initHostSite,
  tryServeMountedSite,
  tryServeMountedSitePost,
  __resetHostSiteStateForTests,
} = await import("./host-site.js");
const vm = await import("node:vm");

const MOUNT_ID = "0f1e2d3c4b5a69788796a5b4c3d2e1f0";
const POST_TOKEN = "post-token-for-the-test-mount"; // secret-scan-ok -- fixture
const OWNER = "agent:main:aa:11111111-2222-3333-4444-555555555555";

function fakeRes() {
  return {
    status: 0 as number,
    body: "" as string,
    writeHead(status: number) {
      this.status = status;
    },
    end(chunk?: string | Buffer) {
      this.body = chunk ? String(chunk) : "";
    },
  };
}

function fakeReq(body: unknown, headers: Record<string, string>) {
  // A real readable: the handler attaches its listeners after it has looked
  // the mount up, so the body must wait for them rather than be emitted first.
  const req = Readable.from([Buffer.from(JSON.stringify(body))]) as Readable & { headers: Record<string, string> };
  req.headers = headers;
  return req;
}

const sameOrigin = { host: "tenant.example", origin: "https://tenant.example" };
const OWN_ORIGIN = { kind: "own-origin" } as const;

async function post(body: unknown, headers: Record<string, string> = {}) {
  const res = fakeRes();
  const req = fakeReq(body, { ...sameOrigin, [HOST_SITE_POST_TOKEN_HEADER]: POST_TOKEN, ...headers });
  await tryServeMountedSitePost(MOUNT_ID, "__post__", req, res, OWN_ORIGIN);
  return { status: res.status, body: res.body ? JSON.parse(res.body) : undefined };
}

let root = "";

beforeEach(async () => {
  __resetHostSiteStateForTests();
  backends.loopbackRuns = [];
  backends.loopbackOpened = 0;
  backends.pluginOpened = 0;
  backends.loopbackFails = false;
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "host-site-post-bridge-")));
  const stateDir = path.join(root, "state");
  await fs.mkdir(stateDir, { recursive: true });
  const registry = {
    [MOUNT_ID]: {
      id: MOUNT_ID,
      kind: "static",
      workspaceId: "ws-1",
      dirPath: "site",
      createdAt: 1_755_000_000_000,
      postToken: POST_TOKEN,
      ownerSessionKey: OWNER,
      ownerAgentId: "main",
    },
  };
  await fs.writeFile(path.join(stateDir, "site-mounts.json"), `${JSON.stringify(registry, null, 2)}\n`, "utf-8");
  workspaceGet.mockResolvedValue({ id: "ws-1", localPath: path.join(root, "workspace") });
  // The recorder api the HTTP routes used to pass: a logger and a route registrar, no runtime.
  initHostSite(stateDir, { logger: { warn: () => undefined, info: () => undefined } });
});

afterEach(async () => {
  __resetHostSiteStateForTests();
  await fs.rm(root, { recursive: true, force: true });
});

describe("the interactive-page post bridge", () => {
  it("lands PlayerOne.message() in the owner session through the loopback when the api carries no runtime", async () => {
    const { status, body } = await post({ kind: "message", text: "test" });

    expect(status).toBe(200);
    expect(body).toMatchObject({ kind: "message", injected: true });
    expect(backends.pluginOpened).toBe(0);
    expect(backends.loopbackOpened).toBe(1);
    expect(backends.loopbackRuns).toEqual([
      expect.objectContaining({ sessionKey: OWNER, message: "test", deliver: false }),
    ]);
  });

  it("falls back to the loopback when the in-process backend has no request scope", async () => {
    initHostSite(path.join(root, "state"), {
      logger: { warn: () => undefined },
      runtime: { subagent: { run: async () => undefined } },
    });

    const { status } = await post({ kind: "reply", text: "chosen", data: { pick: 2 } });

    expect(status).toBe(200);
    expect(backends.pluginOpened).toBe(1);
    expect(backends.loopbackOpened).toBe(1);
    expect(backends.loopbackRuns[0]?.message).toContain(`[[e:web-page-reply mount=${MOUNT_ID}]]`);
    expect(backends.loopbackRuns[0]?.message).toContain('"pick": 2');
  });

  it("answers 502 with the reason when no path can reach the gateway, never 503 not_ready", async () => {
    backends.loopbackFails = true;

    const { status, body } = await post({ kind: "message", text: "test" });

    expect(status).toBe(502);
    expect(body.error).toBe("inject_failed");
    expect(body.message).toContain("PLAYER_ONE_GATEWAY_TOKEN");
  });

  it("still refuses a wrong token and a cross-origin post before touching any backend", async () => {
    expect((await post({ kind: "message", text: "x" }, { [HOST_SITE_POST_TOKEN_HEADER]: "wrong" })).status).toBe(403);
    expect((await post({ kind: "message", text: "x" }, { origin: "https://evil.example" })).status).toBe(403);
    expect(backends.loopbackOpened).toBe(0);
  });
});

/**
 * The shim a hosted page loads (operator ruling 29: `__1p.js`, global
 * `PlayerOne`), and the name an older build served it under, which pages an
 * agent wrote then still load (ruling 45: `__easy.js`, global `Easy`).
 */
describe("the shim a hosted page loads", () => {
  async function get(rel: string) {
    await fs.mkdir(path.join(root, "workspace", "site"), { recursive: true });
    const res = fakeRes() as ReturnType<typeof fakeRes> & { headers?: Record<string, unknown> };
    const writeHead = res.writeHead.bind(res);
    res.writeHead = (status: number, headers?: Record<string, unknown>) => {
      writeHead(status);
      res.headers = headers;
    };
    await tryServeMountedSite(MOUNT_ID, rel, `/__files__/${MOUNT_ID}/${rel}`, res, OWN_ORIGIN);
    return res;
  }

  /** Run a served shim against a fake page, and post through each global it defines. */
  async function runShim(source: string) {
    const fetched: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
    const window: Record<string, unknown> = {};
    const fetch = async (url: string, init: { headers: Record<string, string>; body: string }) => {
      fetched.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return { ok: true, json: async () => ({ ok: true }) };
    };
    vm.runInNewContext(source, { window, fetch, console });
    return { window, fetched };
  }

  it("serves __1p.js, defining PlayerOne with this mount's token baked in", async () => {
    expect(HOST_SITE_SHIM_FILE).toBe("__1p.js");
    expect(HOST_SITE_SHIM_GLOBAL).toBe("PlayerOne");
    const res = await get("__1p.js");
    expect(res.status).toBe(200);
    expect(res.headers?.["Content-Type"]).toBe("application/javascript; charset=utf-8");
    const { window, fetched } = await runShim(res.body);
    expect(Object.keys(window)).toEqual(["PlayerOne"]);
    await (window.PlayerOne as { reply(text: string, data: unknown): Promise<unknown> }).reply("Picked", {
      hex: "#fff",
    });
    expect(fetched).toEqual([
      {
        url: `/__files__/${MOUNT_ID}/__post__`,
        headers: { "Content-Type": "application/json", [HOST_SITE_POST_TOKEN_HEADER]: POST_TOKEN },
        body: { kind: "reply", text: "Picked", data: { hex: "#fff" } },
      },
    ]);
  });

  it("serves the older build's __easy.js, defining Easy, which posts back the same way", async () => {
    const res = await get("__easy.js");
    expect(res.status).toBe(200);
    const { window, fetched } = await runShim(res.body);
    expect(Object.keys(window)).toEqual(["Easy"]);
    await (window.Easy as { message(text: string): Promise<unknown> }).message("hello");
    expect(fetched[0]?.headers[HOST_SITE_POST_TOKEN_HEADER]).toBe(POST_TOKEN);
    expect(fetched[0]?.body).toEqual({ kind: "message", text: "hello" });
  });

  it("serves no shim under any other name", async () => {
    for (const rel of ["__playerOne.js", "__player_one.js", "__Easy.js", "__1p.js/", "x/__1p.js", "__1p.jsx"]) {
      const res = await get(rel);
      expect(res.body, rel).not.toContain("Auto-generated by hosting");
    }
  });

  it("takes a post from a page still running the older shim, under the old header name", async () => {
    const legacyHeader = HOST_SITE_POST_TOKEN_HEADER.replace(/^x-player-one-/u, "x-easy-");
    const res = fakeRes();
    const req = fakeReq({ kind: "message", text: "old page" }, { ...sameOrigin, [legacyHeader]: POST_TOKEN });
    await tryServeMountedSitePost(MOUNT_ID, "__post__", req, res, OWN_ORIGIN);
    expect(res.status).toBe(200);
    expect(backends.loopbackRuns).toEqual([expect.objectContaining({ sessionKey: OWNER, message: "old page" })]);

    const wrong = fakeRes();
    await tryServeMountedSitePost(
      MOUNT_ID,
      "__post__",
      fakeReq({ kind: "message", text: "x" }, { ...sameOrigin, [legacyHeader]: "wrong" }),
      wrong,
      OWN_ORIGIN,
    );
    expect(wrong.status).toBe(403);
    const none = fakeRes();
    await tryServeMountedSitePost(
      MOUNT_ID,
      "__post__",
      fakeReq({ kind: "message", text: "x" }, { ...sameOrigin }),
      none,
      OWN_ORIGIN,
    );
    expect(none.status).toBe(401);
  });
});
