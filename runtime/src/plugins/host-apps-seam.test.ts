import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getDiscoveredModels,
  refreshProviderDiscovery,
  refreshProviderDiscoveryNow,
  resetDiscoveryCacheForTests,
} from "../agents/providers/discovery-cache.js";
import type { ProviderRecord } from "../agents/providers/store.js";
import {
  getHostAppProvidersRevision,
  getHostAppRuntime,
  HOSTED_ROUTER_EMPTY_KEEPS_TRIAL,
  isHostAppRestoreHoldActive,
  launchHostApp,
  listDiscoverableProviders,
  listHostApps,
  notifyHostAppOperator,
  reconcileHostApps,
  refreshProviderDiscoveryNow as sdkRefreshProviderDiscoveryNow,
} from "../plugin-sdk/host-apps.js";
import { registerHostAppsBridge, type HostAppsBridge } from "./host-apps-bridge.js";
import { buildPluginLoaderAliasMap, OPERATOR_ONLY_PLUGIN_SDK_SUBPATHS } from "./sdk-alias.js";

afterEach(() => {
  registerHostAppsBridge(null);
  resetDiscoveryCacheForTests();
  vi.restoreAllMocks();
});

describe("plugin-sdk/host-apps operator-only boundary", () => {
  it("omits operator-only subpaths from regular plugin aliases and includes them for operator extensions", () => {
    expect(OPERATOR_ONLY_PLUGIN_SDK_SUBPATHS.has("host-apps")).toBe(true);

    const regularAliases = buildPluginLoaderAliasMap(import.meta.url);
    expect(regularAliases["player-one/plugin-sdk/host-apps"]).toBeUndefined();

    const operatorAliases = buildPluginLoaderAliasMap(import.meta.url, { includeOperatorOnly: true });
    expect(operatorAliases["player-one/plugin-sdk/host-apps"]).toMatch(/plugin-sdk\/host-apps\.(ts|js)$/);
    expect(HOSTED_ROUTER_EMPTY_KEEPS_TRIAL).toBe(true);
  });

  it("delegates to the registered host-apps bridge and degrades safely when uninitialised", async () => {
    expect(getHostAppRuntime("missing")).toEqual({ running: false, awaitingRespawn: false });
    expect(isHostAppRestoreHoldActive()).toBe(false);
    expect(getHostAppProvidersRevision()).toBe(0);
    expect(listDiscoverableProviders()).toEqual([]);
    await expect(sdkRefreshProviderDiscoveryNow()).resolves.toBeUndefined();
    await expect(notifyHostAppOperator({ message: "test", prompt: "test" })).resolves.toBeUndefined();

    const calls: string[] = [];
    const bridge: HostAppsBridge = {
      listHostApps: async () => {
        calls.push("listHostApps");
        return [];
      },
      launchHostApp: async (id, opts) => {
        calls.push(`launchHostApp:${id}:${Boolean(opts?.resetFailedOnBoot)}`);
        return { pid: 4321 };
      },
      reconcileHostApps: async (opts) => {
        calls.push(`reconcileHostApps:${[...(opts?.skipIds ?? [])].join(",")}`);
        return { launched: 1, total: 1 };
      },
      getHostAppRuntime: (id) => {
        calls.push(`getHostAppRuntime:${id}`);
        return { running: true, awaitingRespawn: false, pid: 4321 };
      },
      isRestoreHoldActive: () => true,
      getProvidersRevision: () => 7,
      listDiscoverableProviders: () => [
        {
          id: "cliproxy",
          type: "cliproxy",
          baseUrl: "http://127.0.0.1:8317/v1",
          enabled: true,
          discovery: true,
          discoveredModelCount: 0,
        },
      ],
      refreshProviderDiscoveryNow: async (opts) => {
        calls.push(`refresh:${(opts?.providerIds ?? []).join(",")}`);
      },
      notifyOperator: async (params) => {
        calls.push(`notify:${params.dedupeKey ?? ""}`);
      },
    };
    registerHostAppsBridge(bridge);

    expect(await listHostApps()).toEqual([]);
    expect(await launchHostApp("router-1", { resetFailedOnBoot: true })).toEqual({ pid: 4321 });
    expect(await reconcileHostApps({ skipIds: ["router-1"] })).toEqual({ launched: 1, total: 1 });
    expect(getHostAppRuntime("router-1")).toEqual({ running: true, awaitingRespawn: false, pid: 4321 });
    expect(isHostAppRestoreHoldActive()).toBe(true);
    expect(getHostAppProvidersRevision()).toBe(7);
    expect(listDiscoverableProviders()).toHaveLength(1);
    await sdkRefreshProviderDiscoveryNow({ providerIds: ["cliproxy"] });
    await notifyHostAppOperator({ message: "m", prompt: "p", dedupeKey: "k1" });

    expect(calls).toEqual([
      "listHostApps",
      "launchHostApp:router-1:true",
      "reconcileHostApps:router-1",
      "getHostAppRuntime:router-1",
      "refresh:cliproxy",
      "notify:k1",
    ]);
  });
});

describe("refreshProviderDiscoveryNow", () => {
  it("clears backoff for the targeted router provider and populates models immediately", async () => {
    const provider: ProviderRecord = {
      id: "cliproxy",
      type: "cliproxy",
      baseUrl: "http://127.0.0.1:8317/v1",
      enabled: true,
      discovery: true,
      position: 0,
    };
    let ready = false;
    const discover = {
      ollama: async () => [],
      openaiCompat: async ({ onFailure }: { onFailure?: (failure: { kind: "error"; detail: string }) => void }) => {
        if (!ready) {
          onFailure?.({ kind: "error", detail: "ECONNREFUSED" });
          return [];
        }
        return [
          {
            id: "claude-sonnet-4-5",
            name: "Claude Sonnet 4.5",
            reasoning: false,
            input: ["text" as const],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 200_000,
            maxTokens: 8192,
          },
        ];
      },
    };

    // First attempt while router is down triggers 30s backoff.
    await refreshProviderDiscovery({
      discover,
      providers: [provider],
      resolveApiKeys: () => ({}),
      now: 1_000,
    });
    expect(getDiscoveredModels("cliproxy")).toEqual([]);

    // Plain refresh inside the 30s window is skipped by backoff.
    ready = true;
    await refreshProviderDiscovery({
      discover,
      providers: [provider],
      resolveApiKeys: () => ({}),
      now: 5_000,
    });
    expect(getDiscoveredModels("cliproxy")).toEqual([]);

    // Targeted refresh clears backoff for cliproxy and succeeds immediately.
    await refreshProviderDiscoveryNow({
      providerIds: ["cliproxy"],
      discover,
      providers: [provider],
      resolveApiKeys: () => ({}),
      now: 5_500,
    });
    expect(getDiscoveredModels("cliproxy").map((m) => m.id)).toEqual(["claude-sonnet-4-5"]);
  });

  it("polls only targeted providers and never clears an auth-refusal backoff", async () => {
    const router: ProviderRecord = {
      id: "cliproxy",
      type: "cliproxy",
      baseUrl: "http://127.0.0.1:8317/v1",
      enabled: true,
      discovery: true,
      position: 0,
    };
    const remote: ProviderRecord = {
      id: "remote-vllm",
      type: "vllm",
      baseUrl: "https://remote.example.com/v1",
      enabled: true,
      discovery: true,
      position: 1,
    };
    const fetchedUrls: string[] = [];
    const discover = {
      ollama: async () => [],
      openaiCompat: async ({
        baseUrl,
        onFailure,
      }: {
        baseUrl: string;
        onFailure?: (failure: { kind: "auth" | "error"; detail: string; status?: number }) => void;
      }) => {
        fetchedUrls.push(baseUrl);
        if (baseUrl.includes("127.0.0.1")) {
          onFailure?.({ kind: "auth", detail: "HTTP 401", status: 401 });
        }
        return [];
      },
    };

    // First targeted pass hits only cliproxy (never remote-vllm) and records an auth refusal backoff.
    await refreshProviderDiscoveryNow({
      providerIds: ["cliproxy"],
      discover,
      providers: [router, remote],
      resolveApiKeys: () => ({}),
      now: 1_000,
    });
    expect(fetchedUrls).toEqual(["http://127.0.0.1:8317/v1"]);

    // Second targeted pass within the backoff window must not clear the auth refusal or re-fetch.
    await refreshProviderDiscoveryNow({
      providerIds: ["cliproxy"],
      discover,
      providers: [router, remote],
      resolveApiKeys: () => ({}),
      now: 5_000,
    });
    expect(fetchedUrls).toEqual(["http://127.0.0.1:8317/v1"]);
  });
});

describe("supervisor launchApp single-flight", () => {
  it("spawns at most once when two concurrent launchApp calls race before running().set", async () => {
    const supervisor = await import("../agents/tools/host-app/supervisor.js");
    supervisor.__resetSupervisorForTests();
    let releaseCwd!: () => void;
    const cwdGate = new Promise<void>((resolve) => {
      releaseCwd = resolve;
    });
    let spawnCount = 0;
    const deps = {
      spawn: () => {
        spawnCount += 1;
        return {
          pid: 7000 + spawnCount,
          stdout: null,
          stderr: null,
          on: () => {},
          kill: () => {},
        };
      },
      resolveCwd: async () => {
        await cwdGate;
        return "/tmp";
      },
      prepareLaunch: async (input: { argv: string[]; cwd: string; env: Record<string, string> }) => ({
        command: input.argv[0] ?? "node",
        args: input.argv.slice(1),
        cwd: input.cwd,
        env: input.env,
      }),
      persistAppState: async () => {},
      notifyOwner: async () => {},
      now: () => 1_000,
      random: () => 0.5,
    };
    const mount = {
      id: "customer-app",
      name: "customer-app",
      app: {
        argv: ["node", "server.js"],
        port: 9001,
        autostart: true,
        respawn: { maxRetries: 5, windowMs: 600_000 },
      },
    };

    try {
      const p1 = supervisor.launchApp(mount, deps);
      const p2 = supervisor.launchApp(mount, deps);
      releaseCwd();
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(spawnCount).toBe(1);
      expect(r1).toEqual({ pid: 7001 });
      expect(r2).toEqual({ pid: 7001 });
    } finally {
      supervisor.__resetSupervisorForTests();
    }
  });
});

describe("host-site resetFailedOnBoot and skipIds", () => {
  it("clears stale failed status on resetFailedOnBoot while respecting stopped and skipIds", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "host-apps-seam-"));
    try {
      const mountsFile = path.join(tmpDir, "site-mounts.json");
      const mounts = {
        "router-failed": {
          id: "router-failed",
          workspaceId: "ws1",
          dirPath: "",
          name: "cliproxyapi",
          createdAt: 1,
          kind: "app",
          permanent: true,
          app: {
            argv: [process.execPath, "-e", "setTimeout(() => {}, 60000)"],
            cwd: tmpDir,
            autostart: true,
            respawn: { maxRetries: 5, windowMs: 600_000 },
          },
          appState: {
            status: "failed",
            restartsInWindow: 5,
            windowStartedAtMs: 1,
            lastError: "gave up after 5 rapid crashes",
          },
        },
        "router-stopped": {
          id: "router-stopped",
          workspaceId: "ws1",
          dirPath: "",
          name: "stopped-router",
          createdAt: 1,
          kind: "app",
          permanent: true,
          app: {
            argv: [process.execPath, "-e", "setTimeout(() => {}, 60000)"],
            cwd: tmpDir,
            autostart: true,
            respawn: { maxRetries: 5, windowMs: 600_000 },
          },
          appState: {
            status: "stopped",
          },
        },
      };
      await fs.writeFile(mountsFile, JSON.stringify(mounts, null, 2), "utf8");

      const hostSite = await import("../agents/tools/host-site.js");
      const supervisor = await import("../agents/tools/host-app/supervisor.js");
      hostSite.__resetHostSiteStateForTests();
      supervisor.__resetSupervisorForTests();
      hostSite.initHostSite(tmpDir);

      try {
        const listed = await hostSite.listHostApps();
        expect(listed.map((m) => m.id).toSorted()).toEqual(["router-failed", "router-stopped"]);

        // Stopped app is never overridden.
        const stoppedRes = await hostSite.launchHostApp("router-stopped", { resetFailedOnBoot: true });
        expect(stoppedRes).toEqual({ error: "host app is intentionally stopped" });

        // Failed app clears stale cap and spawns cleanly on fresh boot.
        const failedRes = await hostSite.launchHostApp("router-failed", { resetFailedOnBoot: true });
        expect("pid" in failedRes && typeof failedRes.pid === "number").toBe(true);
        expect(hostSite.getHostAppRuntime("router-failed").running).toBe(true);

        // reconcileHostApps with skipIds skips the already-handled router.
        const rec = await hostSite.reconcileHostApps({ skipIds: ["router-failed"] });
        expect(rec).toEqual({ launched: 0, total: 0 });
      } finally {
        const rt = hostSite.getHostAppRuntime("router-failed");
        if (rt.pid) {
          try {
            process.kill(rt.pid, "SIGTERM");
          } catch {
            // already gone
          }
        }
        supervisor.__resetSupervisorForTests();
        hostSite.__resetHostSiteStateForTests();
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
