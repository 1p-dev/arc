import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ensureHostApp / removeHostApp (T-992c9b4b8aec): a permanent app an operator extension owns in the one
// `site-mounts.json` registry. Registered only (the boot autostart launches it), idempotent, updated in place, never
// taken over from another owner, and stopped before it is removed.

const stopApp = vi.hoisted(() => vi.fn());
const restartApp = vi.hoisted(() => vi.fn());
const requireWorkspaceBasePathAccess = vi.hoisted(() => vi.fn());

// Workspace access allows everything here, so only the explicit operator-owned refusal can stop the hosting tool.
vi.mock("../../workspaces/access.js", () => ({
  requireWorkspaceBasePathAccess: (...args: unknown[]) => requireWorkspaceBasePathAccess(...args),
}));
vi.mock("./host-app/player-one-admin-binding.js", () => ({
  ensureStableBinding: vi.fn(),
  releasePublicAllocation: vi.fn(),
  describePublicUrl: vi.fn(() => ({ publicUrl: null })),
  liveBindingsFor: vi.fn(async () => undefined),
}));

vi.mock("./host-app/supervisor.js", () => ({
  appLogs: vi.fn(),
  appRuntime: vi.fn(() => ({ running: false, awaitingRespawn: false })),
  defaultSpawn: vi.fn(),
  launchApp: vi.fn(),
  restartApp: (...args: unknown[]) => restartApp(...args),
  stopApp: (...args: unknown[]) => stopApp(...args),
}));
vi.mock("../../platform/player-one-admin/client.js", () => ({
  createPlayerOneAdminClientFromEnv: () => null,
}));
vi.mock("../../gateway/loopback/subagent-backend.js", () => ({
  createPluginSubagentBackend: vi.fn(),
  createLoopbackGatewaySubagentBackend: vi.fn(),
  shouldFallbackToLoopbackSubagent: () => false,
}));

const { initHostSite, ensureOperatorHostApp, removeOperatorHostApp, createHostSiteTool, __resetHostSiteStateForTests } =
  await import("./host-site.js");
const { shouldAutostart } = await import("./host-app/reconciler.js");

describe("operator extension host apps", () => {
  let stateDir: string;
  let spec: { id: string; name: string; argv: string[]; cwd: string };

  async function registry(): Promise<Record<string, Record<string, unknown>>> {
    return JSON.parse(await fs.readFile(path.join(stateDir, "site-mounts.json"), "utf8"));
  }

  beforeEach(async () => {
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "host-site-operator-"));
    __resetHostSiteStateForTests();
    initHostSite(stateDir);
    stopApp.mockReset();
    stopApp.mockResolvedValue(undefined);
    restartApp.mockReset();
    requireWorkspaceBasePathAccess.mockReset();
    requireWorkspaceBasePathAccess.mockResolvedValue({ workspace: { id: "ws-1", localPath: stateDir }, basePath: "" });
    spec = {
      id: "cliproxyapi",
      name: "Router",
      argv: [
        "/etc/1p/tools/cliproxyapi/cli-proxy-api",
        "-config",
        path.join(stateDir, "services/cliproxyapi/config.yaml"),
      ],
      cwd: path.join(stateDir, "services/cliproxyapi"),
    };
  });

  afterEach(async () => {
    __resetHostSiteStateForTests();
    await fs.rm(stateDir, { recursive: true, force: true });
  });

  it("registers a permanent, portless, autostarting app it owns, and launches nothing", async () => {
    expect(await ensureOperatorHostApp("player-one-cloud", spec)).toEqual({
      ok: true,
      id: "cliproxyapi",
      created: true,
      changed: false,
    });
    const row = (await registry()).cliproxyapi;
    expect(row).toMatchObject({
      id: "cliproxyapi",
      workspaceId: "",
      name: "Router",
      kind: "app",
      permanent: true,
      operatorOwner: "player-one-cloud",
      app: { argv: spec.argv, cwd: spec.cwd, autostart: true },
    });
    expect(row.appState).toBeUndefined();
    expect((row.app as Record<string, unknown>).port).toBeUndefined();
    // The boot autostart picks it up.
    expect(shouldAutostart(row as never)).toBe(true);
  });

  it("is idempotent, and updates the spec in place when it changes", async () => {
    await ensureOperatorHostApp("player-one-cloud", spec);
    const first = await fs.readFile(path.join(stateDir, "site-mounts.json"), "utf8");
    expect(await ensureOperatorHostApp("player-one-cloud", spec)).toEqual({
      ok: true,
      id: "cliproxyapi",
      created: false,
      changed: false,
    });
    expect(await fs.readFile(path.join(stateDir, "site-mounts.json"), "utf8")).toBe(first);

    const moved = {
      ...spec,
      argv: ["/etc/1p/tools/cliproxyapi/cli-proxy-api", "-config", path.join(spec.cwd, "v2.yaml")],
    };
    expect(await ensureOperatorHostApp("player-one-cloud", moved)).toEqual({
      ok: true,
      id: "cliproxyapi",
      created: false,
      changed: true,
    });
    expect((await registry()).cliproxyapi).toMatchObject({
      app: { argv: moved.argv },
      operatorOwner: "player-one-cloud",
    });
  });

  it("never takes over or removes a row another owner made", async () => {
    await ensureOperatorHostApp("player-one-cloud", spec);
    expect(await ensureOperatorHostApp("another-extension", spec)).toMatchObject({ ok: false, code: "id_taken" });
    expect(await removeOperatorHostApp("another-extension", "cliproxyapi")).toMatchObject({
      ok: false,
      code: "not_owner",
    });
    expect(stopApp).not.toHaveBeenCalled();
    expect((await registry()).cliproxyapi).toMatchObject({ operatorOwner: "player-one-cloud" });
  });

  it("refuses a spec outside the state directory or with a relative binary", async () => {
    for (const bad of [
      { ...spec, cwd: "/tmp/elsewhere" },
      { ...spec, cwd: path.join(stateDir, "..", "escape") },
      { ...spec, argv: ["cli-proxy-api"] },
      { ...spec, argv: [] },
      { ...spec, id: "Has Caps" },
      { ...spec, port: 0 },
    ]) {
      expect(await ensureOperatorHostApp("player-one-cloud", bad)).toMatchObject({ ok: false, code: "invalid_params" });
    }
  });

  it("stops the app before removing its row, keeps the row if the stop fails, and is idempotent", async () => {
    await ensureOperatorHostApp("player-one-cloud", spec);

    stopApp.mockResolvedValueOnce({ error: "app cliproxyapi is running unsupervised as pid 42" });
    expect(await removeOperatorHostApp("player-one-cloud", "cliproxyapi")).toMatchObject({
      ok: false,
      code: "stop_failed",
    });
    expect((await registry()).cliproxyapi).toBeDefined();

    expect(await removeOperatorHostApp("player-one-cloud", "cliproxyapi")).toEqual({ ok: true, removed: true });
    expect(stopApp).toHaveBeenLastCalledWith("cliproxyapi", expect.anything());
    expect((await registry()).cliproxyapi).toBeUndefined();

    expect(await removeOperatorHostApp("player-one-cloud", "cliproxyapi")).toEqual({ ok: true, removed: false });
  });

  // Review P3-1 (#1052): the agent's hosting tool neither lists nor touches a row an operator extension owns.
  it("is invisible to the hosting tool, and every hosting action on it is refused", async () => {
    await ensureOperatorHostApp("player-one-cloud", spec);
    const before = await fs.readFile(path.join(stateDir, "site-mounts.json"), "utf8");
    const tool = createHostSiteTool({ agentId: "main", sessionKey: "agent:main:main" });

    const listed = JSON.parse((await tool.execute("call", { action: "list" })).content[0].text);
    expect(JSON.stringify(listed)).not.toContain("cliproxyapi");

    for (const action of ["promote", "stop", "restart", "logs", "unmount"]) {
      const answer = JSON.parse((await tool.execute("call", { action, id: "cliproxyapi" })).content[0].text);
      expect(answer).toMatchObject({ error: "operator_owned" });
    }
    expect(stopApp).not.toHaveBeenCalled();
    expect(restartApp).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(stateDir, "site-mounts.json"), "utf8")).toBe(before);
  });
});
