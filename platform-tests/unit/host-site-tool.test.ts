import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppRuntimeInfo } from "../../runtime/src/agents/tools/host-app/supervisor.js";

// Supervisor is mocked so the tool test never spawns a real process.
const sup = vi.hoisted(() => ({
  launchApp: vi.fn(async () => ({ pid: 111 })),
  stopApp: vi.fn(async (): Promise<{ error?: string } | undefined> => undefined),
  restartApp: vi.fn(async () => ({ pid: 222 })),
  appLogs: vi.fn(() => ["listening on :5173"]),
  appRuntime: vi.fn((): AppRuntimeInfo => ({ running: true, awaitingRespawn: false, pid: 111 })),
}));
vi.mock("../../runtime/src/agents/tools/host-app/supervisor.js", () => ({
  ...sup,
  defaultSpawn: () => {
    throw new Error("defaultSpawn must not be called in the tool test");
  },
}));
// Set per-test in freshState() to a real temp dir (the `mount` action stats it).
let wsDir = "";
vi.mock("../../runtime/src/workspaces/manager.js", () => ({
  workspaceGet: async (id: string) => (id === "ws1" ? { id: "ws1", localPath: wsDir } : undefined),
}));
vi.mock("../../runtime/src/workspaces/access.js", () => ({
  requireWorkspaceBasePathAccess: async (id: string, basePath: string | undefined) => {
    if (id !== "ws1") throw new Error("workspace_not_found_or_inaccessible");
    return {
      workspace: { id: "ws1", localPath: wsDir },
      basePath,
      access: { use: true, manage: true, scope: "owner" },
    };
  },
}));
vi.mock("../../runtime/src/gateway/loopback/client.js", () => ({
  withLoopbackGateway: vi.fn(),
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
}));
vi.mock("../../runtime/src/gateway/loopback/subagent-backend.js", () => ({
  createPluginSubagentBackend: () => ({ run: async () => ({}), close: async () => undefined }),
  createLoopbackGatewaySubagentBackend: async () => ({ run: async () => ({}), close: async () => undefined }),
  shouldFallbackToLoopbackSubagent: () => false,
}));

import {
  __resetHostSiteStateForTests,
  createHostSiteTool,
  HOSTED_LINK_PRIVACY_NOTICE,
  initHostSite,
  launchHostApp,
  listHostApps,
  reconcileHostApps,
  startHostAppsAutostartOnce,
} from "../../runtime/src/agents/tools/host-site.js";

type ToolResult = { content: Array<{ type: "text"; text: string }> };

async function freshState(): Promise<void> {
  const seed = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const stateDir = path.join(os.tmpdir(), `host-site-tool-${seed}`);
  wsDir = path.join(os.tmpdir(), `host-site-ws-${seed}`);
  await fs.mkdir(stateDir, { recursive: true });
  await fs.mkdir(wsDir, { recursive: true });
  initHostSite(stateDir);
}

function makeTool() {
  return createHostSiteTool({ sessionKey: "sess1", agentId: "main" });
}

// Asserted on the WORDS, not only on the exported constant: an absent notice
// and an absent constant are both undefined, and `toBe` alone would pass on a
// build that carries neither.
function expectPrivacyNotice(result: Record<string, unknown>): void {
  expect(String(result.notice)).toContain("anyone who has it can open the page");
  expect(result.notice).toBe(HOSTED_LINK_PRIVACY_NOTICE);
}

async function run(
  tool: ReturnType<typeof makeTool>,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const res = (await (tool.execute as (id: string, p: Record<string, unknown>) => Promise<ToolResult>)(
    "call_test",
    params,
  )) as ToolResult;
  return JSON.parse(res.content[0]!.text);
}

afterEach(() => {
  __resetHostSiteStateForTests();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("hosting tool actions", () => {
  it("host-app registers a permanent app and launches it", async () => {
    await freshState();
    const tool = makeTool();
    const res = await run(tool, {
      action: "host-app",
      workspaceId: "ws1",
      argv: ["node", "server.js"],
      port: 5173,
      name: "My App",
    });
    expect(res.kind).toBe("app");
    expect(res.permanent).toBe(true);
    expect(res.launched).toBe(true);
    expect(res.pid).toBe(111);
    expect(sup.launchApp).toHaveBeenCalledOnce();

    const list = await run(tool, { action: "list" });
    const mounts = list.mounts as Array<Record<string, unknown>>;
    expect(mounts).toHaveLength(1);
    expect(mounts[0]).toMatchObject({ kind: "app", permanent: true, status: "running", port: 5173 });
  });

  it("host-app rejects missing argv, invalid port, and public without port", async () => {
    await freshState();
    const tool = makeTool();
    expect((await run(tool, { action: "host-app", workspaceId: "ws1", port: 5173 })).error).toBe("missing_params");
    expect((await run(tool, { action: "host-app", workspaceId: "ws1", argv: ["x"], port: 0 })).error).toBe(
      "missing_params",
    );
    expect((await run(tool, { action: "host-app", workspaceId: "ws1", argv: ["x"], public: true })).error).toBe(
      "missing_params",
    );
  });

  it("host-app with no port registers a permanent background service", async () => {
    await freshState();
    const tool = makeTool();
    const res = await run(tool, {
      action: "host-app",
      workspaceId: "ws1",
      argv: ["tailscaled", "--tun=userspace-networking"],
      name: "tailscaled",
    });
    expect(res.kind).toBe("app");
    expect(res.permanent).toBe(true);
    expect(res.launched).toBe(true);
    expect(res.port).toBeNull();
    expect(res.publicUrl).toBeNull();
    expect(String(res.hint)).toContain("background service");
    expect(sup.launchApp).toHaveBeenCalledOnce();

    const list = await run(tool, { action: "list" });
    const mounts = list.mounts as Array<Record<string, unknown>>;
    expect(mounts).toHaveLength(1);
    expect(mounts[0]).toMatchObject({
      kind: "app",
      permanent: true,
      status: "running",
      port: null,
      publicUrl: null,
    });
  });

  it("logs / stop / restart drive the supervisor", async () => {
    await freshState();
    const tool = makeTool();
    const { id } = await run(tool, {
      action: "host-app",
      workspaceId: "ws1",
      command: "npx -y serve -l 5173 -s .",
      port: 5173,
    });

    expect((await run(tool, { action: "logs", id })).logs).toEqual(["listening on :5173"]);

    await run(tool, { action: "stop", id });
    expect(sup.stopApp).toHaveBeenCalledWith(id, expect.anything());

    const restart = await run(tool, { action: "restart", id });
    expect(restart.restarted).toBe(true);
    expect(restart.pid).toBe(222);
  });

  it("promote makes a static mount permanent and drops its TTL", async () => {
    await freshState();
    const tool = makeTool();
    const mount = await run(tool, {
      action: "mount",
      workspaceId: "ws1",
      ttlMinutes: 60,
    });
    const id = mount.id as string;

    const promoted = await run(tool, { action: "promote", id });
    expect(promoted).toMatchObject({ permanent: true, kind: "static" });

    const list = await run(tool, { action: "list" });
    const entry = (list.mounts as Array<Record<string, unknown>>).find((m) => m.id === id)!;
    expect(entry.permanent).toBe(true);
    expect(entry.expiresAt).toBeNull();
  });

  it("unmount kills a managed app before removing it", async () => {
    await freshState();
    const tool = makeTool();
    const { id } = await run(tool, {
      action: "host-app",
      workspaceId: "ws1",
      argv: ["node", "s.js"],
      port: 4000,
    });
    const res = await run(tool, { action: "unmount", id });
    expect(res.removed).toBe(true);
    expect(sup.stopApp).toHaveBeenCalledWith(id, expect.anything());
  });

  it("uses Player One Admin directly for public binding, boot reconciliation and teardown", async () => {
    vi.stubEnv("PLAYER_ONE_ADMIN_API_URL", "https://admin.example");
    vi.stubEnv("PLAYER_ONE_ADMIN_INSTANCE_TOKEN", "instance-token");
    let phase: "create" | "reconcile" | "list" | "teardown" = "create";
    const calls: Array<{ method: string; path: string; authorization: string | null }> = [];
    const renamed = { id: "binding-1", port: 5173, domain: "renamed.example", isActive: true, status: "live" };
    const personal = { id: "binding-p", port: 5173, domain: "shop.example.org", isActive: true, status: "live" };
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const path = String(input).replace("https://admin.example", "");
      calls.push({
        method,
        path,
        authorization: new Headers(init?.headers).get("authorization"),
      });
      const value =
        method === "POST" && path === "/api/sidecar/sites"
          ? { domain: "stable.example", port: 5173 }
          : method === "GET" && path === "/api/sidecar/bindings"
            ? phase === "create"
              ? [{ id: "binding-1", port: 5173, domain: "stable.example", isActive: true }]
              : phase === "reconcile"
                ? // Renamed in the dashboard, and on another port than the app's.
                  [{ ...renamed, port: 9999 }]
                : [renamed, personal]
            : method === "POST" && path === "/api/sidecar/sites/9999/move"
              ? { port: 5173, bindings: [renamed] }
              : undefined;
      return {
        ok: true,
        status: 200,
        text: async () => (value === undefined ? "" : JSON.stringify(value)),
      } as Response;
    });
    vi.stubGlobal("fetch", fetchImpl);
    await freshState();
    const tool = makeTool();

    const hosted = await run(tool, {
      action: "host-app",
      workspaceId: "ws1",
      argv: ["node", "server.js"],
      port: 5173,
      public: true,
    });
    expect(hosted.publicUrl).toBe("https://stable.example/");
    // The public URL is an address, so the result says the link is private.
    expectPrivacyNotice(hosted);

    phase = "reconcile";
    await expect(reconcileHostApps()).resolves.toEqual({ launched: 1, total: 1 });

    // The agent reports the name the site has now, with the platform's status
    // and the address a person added to the app.
    phase = "list";
    const listed = await run(tool, { action: "list" });
    expect((listed.mounts as Array<Record<string, unknown>>)[0]).toMatchObject({
      publicUrl: "https://renamed.example/",
      publicUrlStatus: "live",
      otherPublicUrls: ["https://shop.example.org/"],
    });

    phase = "teardown";
    const removed = await run(tool, { action: "unmount", id: hosted.id });
    // The stop removes every address on the port, a person's own included, and says which.
    expect(removed.publicAddressesRemoved).toEqual(["renamed.example", "shop.example.org"]);

    expect(calls.map(({ method, path }) => `${method} ${path}`)).toEqual([
      "POST /api/sidecar/sites",
      "GET /api/sidecar/bindings",
      // Boot: found by id after the rename, and moved, never deleted and made again.
      "GET /api/sidecar/bindings",
      "POST /api/sidecar/sites/9999/move",
      "GET /api/sidecar/bindings",
      // Teardown stops the SITE rather than deleting its bindings. Plan quota
      // counts sites, and the old delete-only teardown freed nothing, so every
      // hosted app leaked a site until the tenant hit its plan limit (#188).
      "GET /api/sidecar/bindings",
      "POST /api/sidecar/sites/5173/stop",
    ]);
    expect(calls.every((call) => call.authorization === "Bearer instance-token")).toBe(true);
  });

  it("never touches Player One Admin for a portless background service, even with it configured", async () => {
    vi.stubEnv("PLAYER_ONE_ADMIN_API_URL", "https://admin.example");
    vi.stubEnv("PLAYER_ONE_ADMIN_INSTANCE_TOKEN", "instance-token");
    const fetchImpl = vi.fn(async () => {
      throw new Error("Player One Admin must not be called for a portless service");
    });
    vi.stubGlobal("fetch", fetchImpl);
    await freshState();
    const tool = makeTool();

    const hosted = await run(tool, {
      action: "host-app",
      workspaceId: "ws1",
      argv: ["tailscaled", "--tun=userspace-networking"],
      name: "tailscaled",
    });
    expect(hosted.launched).toBe(true);

    // Boot reconcile relaunches the service without any URL re-registration.
    await expect(reconcileHostApps()).resolves.toEqual({ launched: 1, total: 1 });

    // Teardown has no public allocation to release.
    const removed = await run(tool, { action: "unmount", id: hosted.id });
    expect(removed.removed).toBe(true);
    expect(removed.publicAllocationWarnings).toBeUndefined();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  // A hosted address is guarded by nothing but the unguessable id inside it, so
  // every result that hands one over says so, once (operator ruling 2026-09-02).
  it("hands back a link privacy notice with every address it returns", async () => {
    await freshState();
    const tool = makeTool();

    const mounted = await run(tool, { action: "mount", workspaceId: "ws1" });
    expect(String(mounted.url)).toMatch(/^\/__files__\/[0-9a-f]{32}\/$/);
    expectPrivacyNotice(mounted);

    const listed = await run(tool, { action: "list" });
    expect(listed.mounts as unknown[]).toHaveLength(1);
    expectPrivacyNotice(listed);

    const promoted = await run(tool, { action: "promote", id: mounted.id });
    expect(promoted.permanent).toBe(true);
    expectPrivacyNotice(promoted);

    // The wording carries the whole point: holding the link is the entire
    // access check, so the operator has to be told before they pass it on.
    expect(HOSTED_LINK_PRIVACY_NOTICE).toContain("anyone who has it can open the page");
    expect(HOSTED_LINK_PRIVACY_NOTICE).toContain("shared only with people");
  });

  it("returns the full content-origin URL from mount and list when a content host is configured", async () => {
    vi.stubEnv("PLAYER_ONE_PUBLIC_URL", "https://app.example.com");
    vi.stubEnv("PLAYER_ONE_CONTENT_URL", "https://content.example.com");
    await freshState();
    const tool = makeTool();

    const mounted = await run(tool, { action: "mount", workspaceId: "ws1" });
    const id = String(mounted.id);
    expect(mounted.url).toBe(`https://content.example.com/__files__/${id}/`);
    expect(mounted.sandboxed).toBeUndefined();
    // Panel hint keeps the relative /__files__/ path so PanelHost's sameOriginPath tracking works.
    expect(String(mounted.hint)).toContain(`url: "/__files__/${id}/"`);

    const listed = await run(tool, { action: "list" });
    const mounts = listed.mounts as Array<Record<string, unknown>>;
    expect(mounts).toHaveLength(1);
    expect(mounts[0]?.url).toBe(`https://content.example.com/__files__/${id}/`);
  });

  it("falls back to the public origin when no content host is set, and to a relative path when neither is set", async () => {
    vi.stubEnv("PLAYER_ONE_PUBLIC_URL", "https://selfhosted.example");
    vi.stubEnv("PLAYER_ONE_CONTENT_URL", "");
    await freshState();
    const tool = makeTool();

    const mounted = await run(tool, { action: "mount", workspaceId: "ws1" });
    const id = String(mounted.id);
    expect(mounted.url).toBe(`https://selfhosted.example/__files__/${id}/`);
    expect(mounted.sandboxed).toBe(true);

    const listed = await run(tool, { action: "list" });
    const mounts = listed.mounts as Array<Record<string, unknown>>;
    expect(mounts[0]?.url).toBe(`https://selfhosted.example/__files__/${id}/`);
  });

  it("leaves the notice off results that carry no address", async () => {
    await freshState();
    const tool = makeTool();

    // Nothing hosted yet, so the list hands back no address at all.
    expect((await run(tool, { action: "list" })).notice).toBeUndefined();

    const service = await run(tool, {
      action: "host-app",
      workspaceId: "ws1",
      argv: ["tailscaled", "--tun=userspace-networking"],
    });
    expect(service.publicUrl).toBeNull();
    expect(service.notice).toBeUndefined();

    // Control: the same list now holds an entry with an address, and does
    // carry the notice, so the assertions above are not passing on a typo.
    expectPrivacyNotice(await run(tool, { action: "list" }));

    expect((await run(tool, { action: "logs", id: service.id })).notice).toBeUndefined();
    expect((await run(tool, { action: "stop", id: service.id })).notice).toBeUndefined();
    expect((await run(tool, { action: "unmount", id: service.id })).notice).toBeUndefined();
  });

  it("keeps hosting list and site-mounts.json in agreement when disk state drifts", async () => {
    const seed = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const stateDir = path.join(os.tmpdir(), `host-site-agree-${seed}`);
    wsDir = path.join(os.tmpdir(), `host-site-ws-agree-${seed}`);
    await fs.mkdir(stateDir, { recursive: true });
    await fs.mkdir(wsDir, { recursive: true });
    initHostSite(stateDir);
    const tool = makeTool();

    const hosted = await run(tool, {
      action: "host-app",
      workspaceId: "ws1",
      argv: ["/opt/bin/cli-proxy-api", "-config", "config.yaml"],
      name: "cliproxyapi-local",
    });
    const id = String(hosted.id);
    const registryPath = path.join(stateDir, "site-mounts.json");

    // Case 1: disk says "failed" while supervisor still reports the process running.
    const rawFailed = JSON.parse(await fs.readFile(registryPath, "utf-8")) as Record<string, any>;
    rawFailed[id].appState = { status: "failed", lastError: "gave up after 6 rapid crashes" };
    await fs.writeFile(registryPath, JSON.stringify(rawFailed, null, 2) + "\n", "utf-8");

    sup.appRuntime.mockReturnValue({ running: true, awaitingRespawn: false, pid: 111 });
    const listWhileRunning = await run(tool, { action: "list" });
    const rowWhileRunning = (listWhileRunning.mounts as Array<Record<string, unknown>>)[0]!;
    const diskWhileRunning = JSON.parse(await fs.readFile(registryPath, "utf-8")) as Record<string, any>;
    expect(rowWhileRunning.status).toBe("running");
    expect(diskWhileRunning[id].appState.status).toBe("running");

    // Case 2: disk says "failed" and supervisor has no live process -> both agree on "failed".
    const rawFailed2 = JSON.parse(await fs.readFile(registryPath, "utf-8")) as Record<string, any>;
    rawFailed2[id].appState = { status: "failed", lastError: "crashed" };
    await fs.writeFile(registryPath, JSON.stringify(rawFailed2, null, 2) + "\n", "utf-8");

    sup.appRuntime.mockReturnValue({ running: false, awaitingRespawn: false, pid: undefined });
    const listWhenDown = await run(tool, { action: "list" });
    const rowWhenDown = (listWhenDown.mounts as Array<Record<string, unknown>>)[0]!;
    const diskWhenDown = JSON.parse(await fs.readFile(registryPath, "utf-8")) as Record<string, any>;
    expect(rowWhenDown.status).toBe("failed");
    expect(diskWhenDown[id].appState.status).toBe("failed");

    // Case 3: awaitingRespawn -> list and registry agree on "crashed" (with awaitingRespawn: true).
    sup.appRuntime.mockReturnValue({ running: false, awaitingRespawn: true, pid: undefined });
    const listAwaiting = await run(tool, { action: "list" });
    const rowAwaiting = (listAwaiting.mounts as Array<Record<string, unknown>>)[0]!;
    const diskAwaiting = JSON.parse(await fs.readFile(registryPath, "utf-8")) as Record<string, any>;
    expect(rowAwaiting.status).toBe("crashed");
    expect(rowAwaiting.awaitingRespawn).toBe(true);
    expect(diskAwaiting[id].appState.status).toBe("crashed");

    // Case 4: listHostApps() agrees with hosting list and site-mounts.json from the same source.
    sup.appRuntime.mockReturnValue({ running: true, awaitingRespawn: false, pid: 111 });
    const apps = await listHostApps();
    expect(apps[0]?.appState?.status).toBe("running");
    const diskAfterListHostApps = JSON.parse(await fs.readFile(registryPath, "utf-8")) as Record<string, any>;
    expect(diskAfterListHostApps[id].appState.status).toBe("running");
  });

  it("runs boot autostart at most once per boot via startHostAppsAutostartOnce", async () => {
    await freshState();
    const tool = makeTool();
    await run(tool, {
      action: "host-app",
      workspaceId: "ws1",
      argv: ["/opt/bin/cli-proxy-api", "-config", "config.yaml"],
      name: "cliproxyapi-local",
    });
    sup.launchApp.mockClear();

    const logger = { info: vi.fn(), warn: vi.fn() };
    expect(startHostAppsAutostartOnce(logger)).toBe(true);
    expect(startHostAppsAutostartOnce(logger)).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(sup.launchApp).toHaveBeenCalledTimes(1);
  });

  it("resets a failed loopback router on fresh boot only (startHostAppsAutostartOnce & launchHostApp resetFailedOnBoot), while skipping failed customer apps", async () => {
    const seed = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const stateDir = path.join(os.tmpdir(), `host-site-router-reset-${seed}`);
    wsDir = path.join(os.tmpdir(), `host-site-ws-router-reset-${seed}`);
    await fs.mkdir(stateDir, { recursive: true });
    await fs.mkdir(wsDir, { recursive: true });
    const warn = vi.fn();
    const info = vi.fn();

    const registryPath = path.join(stateDir, "site-mounts.json");
    const seededMounts = {
      "router-failed": {
        id: "router-failed",
        workspaceId: "ws1",
        dirPath: "",
        name: "cliproxyapi-local",
        createdAt: 1_700_000_000_000,
        kind: "app",
        permanent: true,
        app: {
          argv: ["/opt/bin/cli-proxy-api", "-config", "config.yaml"],
          autostart: true,
          respawn: { maxRetries: 5, windowMs: 600_000 },
        },
        appState: {
          status: "failed",
          restartsInWindow: 6,
          lastExitCode: 0,
          lastError: "gave up after 6 rapid crashes within the window",
        },
      },
      "router-stopped": {
        id: "router-stopped",
        workspaceId: "ws1",
        dirPath: "",
        name: "cliproxyapi-stopped",
        createdAt: 1_700_000_000_000,
        kind: "app",
        permanent: true,
        app: {
          argv: ["/opt/bin/cli-proxy-api", "-config", "other.yaml"],
          autostart: true,
          respawn: { maxRetries: 5, windowMs: 600_000 },
        },
        appState: { status: "stopped" },
      },
      "customer-failed": {
        id: "customer-failed",
        workspaceId: "ws1",
        dirPath: "",
        name: "customer-svc",
        createdAt: 1_700_000_000_000,
        kind: "app",
        permanent: true,
        app: {
          argv: ["node", "customer.js"],
          port: 5173,
          autostart: true,
          respawn: { maxRetries: 5, windowMs: 600_000 },
        },
        appState: { status: "failed", restartsInWindow: 5, lastError: "crash loop" },
      },
    };
    await fs.writeFile(registryPath, JSON.stringify(seededMounts, null, 2) + "\n", "utf-8");
    initHostSite(stateDir, { logger: { info, warn } });

    sup.appRuntime.mockReturnValue({ running: false, awaitingRespawn: false, pid: undefined });
    sup.launchApp.mockClear();

    // Non-boot reconcileHostApps() does not reset failed routers on its own.
    const nonBoot = await reconcileHostApps();
    expect(nonBoot).toEqual({ launched: 0, total: 0 });
    expect(sup.launchApp).not.toHaveBeenCalled();

    // Fresh boot via startHostAppsAutostartOnce resets & relaunches the failed router (self-hosted path).
    expect(startHostAppsAutostartOnce({ info, warn })).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(sup.launchApp).toHaveBeenCalledTimes(1);
    expect(sup.launchApp).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "router-failed",
        appState: expect.objectContaining({ status: "starting", restartsInWindow: 0 }),
      }),
      expect.anything(),
    );
    expect(
      warn.mock.calls.some(([msg]) => String(msg).includes("skipped") && String(msg).includes("customer-failed")),
    ).toBe(true);
    expect(
      warn.mock.calls.some(([msg]) => String(msg).includes("skipped") && String(msg).includes("router-stopped")),
    ).toBe(true);

    // Hosted pre-listen path (launchHostApp with resetFailedOnBoot) also recovers a router that failed after exit 0.
    __resetHostSiteStateForTests();
    await fs.writeFile(registryPath, JSON.stringify(seededMounts, null, 2) + "\n", "utf-8");
    initHostSite(stateDir, { logger: { info, warn } });
    sup.launchApp.mockClear();
    const hosted = await launchHostApp("router-failed", { resetFailedOnBoot: true });
    expect(hosted).not.toHaveProperty("error");
    expect(sup.launchApp).toHaveBeenCalledTimes(1);
  });

  it("surfaces stopApp fail-closed errors from hosting stop and keeps the row intact on unmount", async () => {
    await freshState();
    const tool = makeTool();
    const hosted = await run(tool, {
      action: "host-app",
      workspaceId: "ws1",
      argv: ["/opt/bin/cli-proxy-api", "-config", "config.yaml"],
      name: "cliproxyapi-local",
    });
    const id = String(hosted.id);

    sup.stopApp.mockResolvedValueOnce({ error: "app did not exit after SIGTERM and SIGKILL" });
    const stopRes = await run(tool, { action: "stop", id });
    expect(stopRes.error).toBe("stop_failed");
    expect(String(stopRes.message)).toContain("SIGKILL");

    sup.stopApp.mockResolvedValueOnce({ error: "app is running unsupervised as pid 8317" });
    const unmountRes = await run(tool, { action: "unmount", id });
    expect(unmountRes.error).toBe("stop_failed");
    expect(String(unmountRes.message)).toContain("unsupervised as pid 8317");

    // Registry row must still exist so the live process is not orphaned.
    const listed = await run(tool, { action: "list" });
    expect((listed.mounts as Array<{ id: string }>).some((m) => m.id === id)).toBe(true);
  });
});
