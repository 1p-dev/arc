/**
 * THE FLIP's parity pin: the gateway-run registration surface, checked name
 * by name and IN ORDER against the order the plugin's register() produced.
 *
 * `registration-order.json` is the pin. It began as the retired
 * register-twice harness's capture from the real plugin entry (122 methods,
 * 17 hooks, one route, three services, 31 tool factories, in registration
 * order); that harness ran with the plugin-sdk seams MOCKED, so registrars
 * behind mocked seams were invisible to it. The flip runs every module REAL,
 * and the frozen pin is the old one with each formerly invisible registrar's
 * names spliced in AT ITS CALL POSITION -- verified by an ordered walk when
 * the pin was frozen (2026-08-31):
 *   - platform.versions               (player-one-component-versions was mocked)
 *   - flowdown.startRun..resolveFlow, provider.test,
 *     flowdown.invalidateFlowIndex    (registerFlowdownUiRpcs; player-one-flowdown-tools mocked)
 *   - backup.*                        (registerBackupGatewayMethods; player-one-backup mocked)
 *   - after_tool_call + llm_input + llm_output
 *                                     (installLlmCaptureHooks; seam mocked)
 *   - session_start..after_compaction (installSessionIndexHooks; seam mocked)
 * The 122 old methods and 17 old hook events are consumed IN ORDER by the
 * walk -- nothing moved, nothing vanished.
 *
 * The async boot work behind bootTime/bootRun is skipped exactly as the old
 * harness skipped it (never-settling promises): it is I/O, not registration.
 * Synchronous spans run -- they ARE the registrations.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../../infra/boot-profiler.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  setBootLogger: () => {},
  bootTimeSync: (_label: string, fn: () => unknown) => fn(),
  bootTime: () => new Promise(() => {}),
  bootRun: () => new Promise(() => {}),
}));

import {
  clearCoreHttpRoutesForTest,
  clearCoreServicesForTest,
  clearCoreToolFactoriesForTest,
  coreHttpRoutes,
  coreServices,
  coreToolFactories,
  coreTypedHooks,
  resetCoreRegistrationsForTests,
} from "../../plugins/core-registrations.js";
import { CORE_TOOLS_PROVENANCE_ID } from "../../plugins/tool-shadowing.js";
import { createBootJobs } from "../boot-jobs.js";

const here = dirname(fileURLToPath(import.meta.url));
const pinned = JSON.parse(readFileSync(join(here, "registration-order.json"), "utf-8")) as {
  methods: string[];
  hooks: string[];
  routes: string[];
  services: string[];
  commands: string[];
  toolFactories: number;
  toolNames: string[];
};

let root: string;
const savedEnv = new Map<string, string | undefined>();
const ENV_KEYS = ["HOME", "USERPROFILE", "PLAYER_ONE_CONFIG_PATH", "PLAYER_ONE_STATE_DIR"] as const;
let result: { methodNames: string[] };
let toolsBefore: number;
let routesBefore: number;
let servicesBefore: number;
let _hooksBefore: number;

beforeAll(async () => {
  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
  }
  root = mkdtempSync(join(tmpdir(), "player-one-registrations-"));
  mkdirSync(join(root, "state"), { recursive: true });
  const configPath = join(root, "state", "1p.json");
  writeFileSync(configPath, JSON.stringify({ agents: { list: [] } }), "utf-8");
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  process.env.PLAYER_ONE_STATE_DIR = join(root, "state");

  resetCoreRegistrationsForTests();
  toolsBefore = coreToolFactories().length;
  routesBefore = coreHttpRoutes().length;
  servicesBefore = coreServices().length;
  _hooksBefore = coreTypedHooks().length;

  const { installPlayerOneRegistrations } = await import("./install.js");
  result = installPlayerOneRegistrations({
    cfg: { agents: { list: [] } } as never,
    bootJobs: createBootJobs(),
  });
}, 180_000);

afterAll(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  clearCoreToolFactoriesForTest();
  clearCoreHttpRoutesForTest();
  clearCoreServicesForTest();
  resetCoreRegistrationsForTests();
  // The registries above are cleared, so the install once-guard must not
  // outlive them: a later install in this graph needs a real pass.
  void import("./install.js").then((m) => m.resetPlayerOneRegistrationsInstallForTests());
  rmSync(root, { recursive: true, force: true });
});

describe("the flipped registration surface", () => {
  it("registers exactly the pinned methods, in the pinned order", () => {
    expect(result.methodNames).toEqual(pinned.methods);
  });

  it("registers exactly the pinned tool-factory count", () => {
    expect(coreToolFactories().length - toolsBefore).toBe(pinned.toolFactories);
  });

  // 720423ab96 (23 Nov 2026) deleted `oc_acp_test` and took its name out of `toolNames`, but left the count at 31, so
  // the full-boot lane went red (A-1125-33). The count is one per name: a pin edited in one place fails here, at once.
  it("pins one tool factory per pinned tool name", () => {
    expect(pinned.toolFactories).toBe(pinned.toolNames.length);
  });

  it("yields exactly the pinned tool names, in order, labelled as the core registrar (D3)", () => {
    // Verify-75 D3: the group label truthfully reads plugin:player-one-core now (194
    // tools) -- the registrar IS core, and the label is KEPT by ruling. This is
    // the name-level pin the count alone lacked: a factory swap, rename or
    // re-labelling now fails here instead of drifting silently to clients.
    const stubCtx = { agentId: "__pin_probe__", sessionKey: "", workspaceDir: "" };
    const names = coreToolFactories()
      .slice(toolsBefore)
      .map((factory) => {
        try {
          const def = factory(stubCtx) as { name?: string } | null;
          return def?.name ?? "<null>";
        } catch {
          return "<needs-ctx>";
        }
      });
    expect(names).toEqual(pinned.toolNames);
    // The label the clients group by: resolvePluginTools serves every core
    // factory under the core registrar's id, never a plugin's.
    const toolsSource = readFileSync(join(here, "..", "..", "plugins", "tools.ts"), "utf-8");
    expect(toolsSource).toContain("pluginId: CORE_TOOLS_PROVENANCE_ID");
    expect(CORE_TOOLS_PROVENANCE_ID).toBe("player-one-core");
  });

  it("registers the webhook ingress route and nothing else", () => {
    const routes = coreHttpRoutes().slice(routesBefore);
    expect(
      routes.map(
        (route) => (route as { params?: { path?: string } }).params?.path ?? (route as { path?: string }).path,
      ),
    ).toEqual(pinned.routes);
  });

  it("registers the three services, the orchestration service first", () => {
    const ids = coreServices()
      .slice(servicesBefore)
      .map((service) => service.id);
    expect(ids).toHaveLength(3);
    expect(ids[0]).toBe("team-orchestration");
  });

  it("replays the typed hooks PREPENDED: the pinned events lead, the core trio follows", () => {
    const events = coreTypedHooks().map((registration) => registration.hookName as string);
    // The flip's replayer is registered with registerCoreHookInstallersBefore,
    // so its hooks lead the core list in body order -- exactly where the
    // plugin's typed hooks sat (the runner appended core hooks after every
    // plugin's). The prompt trio (assistant-image pair + before_prompt_build)
    // registered from register-core-hooks.ts during this test's import graph,
    // and must FOLLOW.
    expect(events.slice(0, pinned.hooks.length)).toEqual(pinned.hooks);
    const tail = events.slice(pinned.hooks.length);
    expect(tail).toContain("before_prompt_build");
  });

  it("registers no commands, as pinned", () => {
    expect(pinned.commands).toEqual([]);
  });

  /**
   * The register-twice guard, restored (deploy 63's rule: a repeat is a
   * no-op, never a throw; refusal is for cross-owner collisions). The flip
   * commit replaced the old harness guard with this parity suite and lost
   * the twice-case; the in-process restart path (runGatewayLoop's fallback
   * arm, reachable from config.patch / the runtime tool / /restart) calls
   * startGatewayServer -> installPlayerOneRegistrations AGAIN in the same module
   * graph, and the second pass threw "core runtime method already
   * registered: platform.versions" -- a deploy-63-class exit one config
   * change away ({971} full-site run, 137 reds, 2026-08-31).
   */
  it("installs twice in one module graph: zero throws, one registration per name, the order pin exact", async () => {
    const toolsAfterFirst = coreToolFactories().length;
    const servicesAfterFirst = coreServices().length;
    const hooksAfterFirst = coreTypedHooks().length;
    const routesAfterFirst = coreHttpRoutes().length;

    const { installPlayerOneRegistrations } = await import("./install.js");
    const second = installPlayerOneRegistrations({
      cfg: { agents: { list: [] } } as never,
      bootJobs: createBootJobs(),
    });

    // The repeat pass answers the first pass's result, and records nothing.
    expect(second.methodNames).toEqual(result.methodNames);
    expect(second.methodNames).toEqual(pinned.methods);
    expect(coreToolFactories().length).toBe(toolsAfterFirst);
    expect(coreServices().length).toBe(servicesAfterFirst);
    expect(coreTypedHooks().length).toBe(hooksAfterFirst);
    expect(coreHttpRoutes().length).toBe(routesAfterFirst);
  });

  /**
   * And once per PROCESS. The registries this pass writes are on process-wide
   * slots (`plugins/core-registrations.ts`), so the once-guard is on one too: a
   * second module graph reaching this function used to find its own guard
   * clear and record every tool factory and service again.
   */
  it("installs once per process: a second module graph's pass records nothing either", async () => {
    const toolsAfterFirst = coreToolFactories().length;
    const servicesAfterFirst = coreServices().length;
    const hooksAfterFirst = coreTypedHooks().length;
    const routesAfterFirst = coreHttpRoutes().length;

    const firstGraph = await import("./install.js");
    vi.resetModules();
    const secondGraph = await import("./install.js");
    // THE CONTROL: really a second evaluation of the module and its guard.
    expect(secondGraph.installPlayerOneRegistrations).not.toBe(firstGraph.installPlayerOneRegistrations);

    const info = vi.fn();
    const second = secondGraph.installPlayerOneRegistrations({
      cfg: { agents: { list: [] } } as never,
      log: { info, warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
      bootJobs: createBootJobs(),
    });
    expect(info).toHaveBeenCalledWith(expect.stringContaining("already installed in this process"));
    expect(second.methodNames).toEqual(pinned.methods);
    expect(coreToolFactories().length).toBe(toolsAfterFirst);
    expect(coreServices().length).toBe(servicesAfterFirst);
    expect(coreTypedHooks().length).toBe(hooksAfterFirst);
    expect(coreHttpRoutes().length).toBe(routesAfterFirst);
  }, 180_000);
});
