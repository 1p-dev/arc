/**
 * Characterisation of the runtime boot sequence's OWN logic -- the decisions
 * `runEasyBootSequence` makes rather than the steps it delegates (each step
 * module carries its own suite). Pinned here:
 *
 *  - every step is wired and fires exactly once per call, in the boot order
 *    the plugin's `boot/init.ts` ran (the move was verbatim; this is the
 *    order proof that outlives the diff);
 *  - the onboarding two-signal decision against a real filesystem
 *    (workspace-state.json `setupCompletedAt`, else a MISSING BOOTSTRAP.md
 *    means a legacy completed install);
 *  - the update gate's seed-vs-check branch riding on that decision, with the
 *    runtime's shipped-notes dir;
 *  - what boot publishes into `src/infra/boot-state.ts`: the update-gate
 *    target, the prompt suppress-sections set, and a profiles gate that is
 *    ARMED synchronously and resolves once hydration lands;
 *  - the warm-up host asserting runtime ownership (`isGateway: true`).
 *
 * The delayed passes (core memory at 500ms, the fold backfill at 3s, the
 * fold heal at 10s) run under fake timers; `waitForFold` answers false so the
 * 45s no-chunks heal stays untouched, exactly as a fold-less boot behaves.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EASY_CONFIG_PATH_ENV, EASY_STATE_DIR_ENV } from "../canon/env-names.js";

const reconcilerMocks = vi.hoisted(() => ({ disposers: [] as Array<ReturnType<typeof vi.fn>> }));

const stepMocks = vi.hoisted(() => {
  const order: string[] = [];
  const step = (name: string, result?: unknown) =>
    vi.fn((..._args: unknown[]) => {
      order.push(name);
      return result;
    });
  return { order, step };
});

vi.mock("../infra/boot-profiler.js", () => ({
  setBootLogger: vi.fn(),
  bootTimeSync: (_label: string, fn: () => unknown) => fn(),
  bootTime: async (_label: string, fn: () => unknown) => fn(),
  bootRun: async (_label: string, fn: () => unknown) => fn(),
}));
vi.mock("../vault/broker-control.js", () => ({
  startVaultBrokerControl: stepMocks.step("vault-broker"),
}));
vi.mock("../vault/exec-use.js", () => ({
  registerVaultExecUseBridge: stepMocks.step("vault-exec-use"),
}));
vi.mock("../knowledge/fold-endpoint-credentials.js", () => ({
  initialiseFoldEndpointCredentials: stepMocks.step("fold-credentials", { imported: 0, rotated: 0 }),
}));
vi.mock("../events/init.js", () => ({
  initializePluginEvents: stepMocks.step("events-init"),
}));
vi.mock("../platform/component-versions.js", () => ({
  startComponentVersionRefresh: stepMocks.step("component-versions"),
}));
vi.mock("../agents/skills/sync.js", () => ({
  ensureOrchestrationSkills: stepMocks.step("skills-sync"),
}));
vi.mock("../agents/sandbox/cli-install.js", () => ({
  ensureSandboxCliCurrent: stepMocks.step("sandbox-cli"),
}));
vi.mock("../agents/prompt-config/config.js", () => ({
  enforceCustomModeOnDisk: stepMocks.step("prompt-mode", []),
}));
vi.mock("../agents/registry/provision.js", () => ({
  ensureCoreAgents: stepMocks.step("core-agents"),
}));
vi.mock("../workspaces/manager.js", () => ({
  ensureAgentWorkspaces: stepMocks.step("agent-workspaces", { registered: 0, cleanedUp: 0 }),
  ensureDefaultWorkspace: stepMocks.step("default-workspace"),
  ensureMemorySystemsWorkspace: stepMocks.step("memory-systems-workspace"),
  workspaceAutoPinMain: stepMocks.step("workspace-auto-pin"),
}));
vi.mock("../agents/auth-profiles/boot-prepare.js", () => ({
  prepareAuthProfilesForBoot: stepMocks.step("auth-profiles"),
}));
vi.mock("../agents/auth-profiles/auth-health.js", () => ({
  startAuthHealthCheck: stepMocks.step("auth-health"),
}));
vi.mock("../chat-catalog/session-index.js", () => ({
  sessionIndexReconcileProjectMirror: stepMocks.step("session-mirror", { updated: 0, scanned: 0 }),
}));
vi.mock("../sessions/passthrough-reaper.js", () => ({
  startPassthroughReaper: stepMocks.step("passthrough-reaper"),
}));
vi.mock("../update-gate/gate.js", () => ({
  checkUpdateGate: stepMocks.step("update-gate-check"),
}));
vi.mock("../update-gate/db.js", () => ({
  seedUpdateDbIfMissing: stepMocks.step("update-gate-seed", true),
}));
vi.mock("../update-gate/agent-updates.js", () => ({
  initUpdates: stepMocks.step("init-updates"),
}));
vi.mock("../platform/gateway-warmup.js", () => ({
  ensureGatewayWarmup: stepMocks.step("gateway-warmup"),
}));
vi.mock("../platform/build-info.js", () => ({
  getEasyBuildInfo: () => ({ version: "7.7.7-test", commit: "cafe", builtAt: "2026-08-31T00:00:00Z" }),
}));
vi.mock("../projects/setup.js", () => ({
  ensureProjectDefaults: stepMocks.step("project-defaults", { failures: [] }),
  // Returns a disposer, as the real registrar does, so the reload pin below can
  // see whether boot dropped the previous pass's subscription (#685).
  registerProjectDefaultWorkspaceReconciler: vi.fn((..._args: unknown[]) => {
    stepMocks.order.push("project-reconciler");
    const dispose = vi.fn();
    reconcilerMocks.disposers.push(dispose);
    return dispose;
  }),
}));
vi.mock("../projects/entity-links.js", () => ({
  reconcileAgentProjectLinks: stepMocks.step("project-links", 0),
}));
vi.mock("../connections/material-projector.js", () => ({
  projectConnectionBrokerMaterial: vi.fn(),
}));
vi.mock("../agents/registry/profiles.js", () => ({
  loadPreloadSkillsFromConfig: vi.fn(),
  profilesForRegisteredAgents: (profiles: unknown[]) => profiles,
}));
vi.mock("../agents/registry/builtin-profiles.js", () => ({ BUILTIN_PROFILES: [] }));
vi.mock("../agents/agent-registry.js", () => ({
  listPersistedAgentProfiles: stepMocks.step("profiles-load", []),
  writeAgentProfile: vi.fn(),
}));
vi.mock("../config/mutate.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../config/mutate.js")>();
  return {
    ...real,
    composeAgentsIntoConfig: (c: unknown) => c,
    mutateConfigFile: vi.fn(async () => real.SKIP_WRITE),
  };
});
// The dynamic-import steps.
vi.mock("../dev-fake/index.js", () => ({
  reconcileDevFakeProvider: stepMocks.step("dev-fake"),
}));
vi.mock("../catalog/cleanup-legacy-model-keys.js", () => ({
  cleanupLegacyModelKeys: stepMocks.step("legacy-model-keys", { changed: false, reason: "no legacy model keys" }),
}));
vi.mock("../catalog/model-routing-check.js", () => ({
  checkAndFixModelRouting: stepMocks.step("model-routing", { scanned: false, edits: [] }),
}));
vi.mock("../knowledge/fold-manager.js", () => ({
  ensureFoldAttachedForAgentWorkspaces: stepMocks.step("fold-attach", { attached: 0, failed: 0 }),
}));
vi.mock("../agents/memory/core-provision.js", () => ({
  provisionCoreAgentMemory: stepMocks.step("core-memory"),
}));
vi.mock("../knowledge/memory-systems.js", () => ({
  backfillMemoryRecallContracts: stepMocks.step("recall-backfill", { updated: [], errors: [] }),
  backfillPrimaryAgentMemoryMetadata: stepMocks.step("primary-backfill", []),
  backfillFoldBinding: stepMocks.step("fold-binding-backfill", []),
}));
vi.mock("../context-sources/service.js", () => ({
  ensureContextSourceStoreReady: stepMocks.step("context-sources"),
  repairOrphanedLegacyContextSourceImports: stepMocks.step("context-orphans", {
    repairedSourceCount: 0,
    removedProjectSourceCount: 0,
  }),
  // Called from the fold heal block, which this suite stops at `waitForFold`.
  // Declared anyway: a double that omits what the code imports fails as
  // "not a function" the day the earlier step starts returning true.
  reconcileFoldSourceAvailability: vi.fn(async () => ({
    changed: [],
    removed: [],
    counts: { ok: 0, missing: 0, unreachable: 0 },
    line: null,
  })),
}));
vi.mock("../knowledge/fold-heal.js", () => ({
  waitForFold: stepMocks.step("wait-for-fold", false),
  runFoldBindingHealSweep: stepMocks.step("fold-heal-sweep", { ran: false }),
  runFoldIndexReport: stepMocks.step("fold-index-report", { checked: 0, reported: [], rootMissing: [], errors: [] }),
  runFoldNoChunksHeal: stepMocks.step("fold-heal-chunks", { ran: false }),
}));

import type { EasyConfig } from "../config/types.easy.js";
import {
  isOnboardingDone,
  profilesReadyGate,
  promptSuppressSections,
  updateGateCurrentVersion,
  updateGateMainWorkspace,
} from "../infra/boot-state.js";
import { EVENT_LOOP_CHECK_MS, isEventLoopMonitorRunning, stopEventLoopMonitor } from "../infra/event-loop-monitor.js";
import { ensureGatewayWarmup } from "../platform/gateway-warmup.js";
import { seedUpdateDbIfMissing } from "../update-gate/db.js";
import { checkUpdateGate } from "../update-gate/gate.js";
import { resolveEasyShippedUpdatesDir } from "../update-gate/shipped-updates-dir.js";
import { runEasyBootSequence } from "./easy-boot.js";

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
let root: string;
let workspace: string;
const savedEnv = new Map<string, string | undefined>();
const ENV_KEYS = [
  EASY_CONFIG_PATH_ENV.easy,
  EASY_CONFIG_PATH_ENV.legacy,
  EASY_STATE_DIR_ENV.easy,
  EASY_STATE_DIR_ENV.legacy,
  "EASY_BOOT_HEAPSNAPSHOT",
] as const;

function resetBootState() {
  delete (globalThis as Record<PropertyKey, unknown>)[Symbol.for("easy.boot.state")];
  // The reload guards live on their own process-wide slots (#685); a test that
  // boots must start from an unbooted process, monitor included.
  delete (globalThis as Record<PropertyKey, unknown>)[Symbol.for("easy.gateway.boot-once")];
  stopEventLoopMonitor();
  reconcilerMocks.disposers.length = 0;
}

function cfgWithWorkspace(): EasyConfig {
  return {
    agents: { list: [{ id: "main", workspace, default: true }] },
  } as unknown as EasyConfig;
}

async function bootAndSettle(cfg: EasyConfig): Promise<void> {
  runEasyBootSequence({ cfg, log });
  // Settle the fire-and-forget chains, then walk the delayed passes
  // (500ms core memory, 3s fold backfill, 10s fold heal). The hydration and
  // provisioning chains do REAL fs reads (the config fixture), whose
  // completions arrive on the IO loop -- fake timers flush timer callbacks
  // and microtasks but not IO, so interleave real setImmediate turns
  // (deliberately left un-faked below) to let those land.
  // Condition-driven, bounded: under a loaded worker pool the real-fs reads
  // can take arbitrarily many IO turns, so advance until the last delayed
  // step families have fired (or a generous bound trips the assertions).
  const settled = () =>
    ["wait-for-fold", "core-memory", "context-sources", "profiles-load"].every((name) =>
      stepMocks.order.includes(name),
    );
  for (let i = 0; i < 400 && !settled(); i += 1) {
    await vi.advanceTimersByTimeAsync(500);
    for (let turn = 0; turn < 4; turn += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
}

beforeEach(() => {
  // setImmediate stays real so bootAndSettle can yield to the IO loop.
  vi.useFakeTimers({
    toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"],
  });
  stepMocks.order.length = 0;
  vi.clearAllMocks();
  resetBootState();
  root = mkdtempSync(join(tmpdir(), "easy-boot-test-"));
  workspace = join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
  }
  const configPath = join(root, "openclaw.json");
  writeFileSync(configPath, JSON.stringify({ agents: { list: [] } }), "utf-8");
  process.env.EASY_CONFIG_PATH = configPath;
  process.env.EASY_STATE_DIR = join(root, "state");
  mkdirSync(join(root, "state"), { recursive: true });
  delete process.env.EASY_BOOT_HEAPSNAPSHOT;
});

afterEach(() => {
  vi.useRealTimers();
  for (const [key, value] of savedEnv) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  resetBootState();
  rmSync(root, { recursive: true, force: true });
});

describe("runEasyBootSequence", () => {
  it("fires every step exactly once, in the boot order the plugin ran", async () => {
    writeFileSync(join(workspace, "BOOTSTRAP.md"), "# bootstrap", "utf-8");
    await bootAndSettle(cfgWithWorkspace());

    const once = (name: string) => stepMocks.order.filter((n) => n === name).length;
    for (const name of [
      "vault-broker",
      "vault-exec-use",
      "fold-credentials",
      "events-init",
      "component-versions",
      "dev-fake",
      "legacy-model-keys",
      "model-routing",
      "skills-sync",
      "sandbox-cli",
      "prompt-mode",
      "profiles-load",
      "core-agents",
      "default-workspace",
      "project-defaults",
      "project-reconciler",
      "session-mirror",
      "memory-systems-workspace",
      "auth-profiles",
      "passthrough-reaper",
      "core-memory",
      "recall-backfill",
      "context-sources",
      "wait-for-fold",
      "update-gate-seed",
      "gateway-warmup",
    ]) {
      expect(once(name), `${name} must fire exactly once`).toBe(1);
    }
    // The fold container never answered, so the sweep stayed untouched.
    expect(once("fold-heal-sweep")).toBe(0);

    // The synchronous spine, in the plugin's boot order.
    const at = (name: string) => stepMocks.order.indexOf(name);
    expect(at("vault-broker")).toBeLessThan(at("events-init"));
    expect(at("events-init")).toBeLessThan(at("component-versions"));
    expect(at("component-versions")).toBeLessThan(at("skills-sync"));
    expect(at("skills-sync")).toBeLessThan(at("sandbox-cli"));
    expect(at("sandbox-cli")).toBeLessThan(at("passthrough-reaper"));
    expect(at("passthrough-reaper")).toBeLessThan(at("gateway-warmup"));
  });

  it("asserts gateway ownership to the warm-up and publishes the suppress set", async () => {
    writeFileSync(join(workspace, "BOOTSTRAP.md"), "# bootstrap", "utf-8");
    await bootAndSettle(cfgWithWorkspace());

    expect(vi.mocked(ensureGatewayWarmup)).toHaveBeenCalledWith(
      expect.objectContaining({ runtime: { process: { isGateway: true } }, logger: log }),
    );
    expect(promptSuppressSections()).toEqual(new Set(["replyTags", "messaging", "heartbeats"]));
  });

  it("arms the profiles gate synchronously and resolves it after hydration", async () => {
    writeFileSync(join(workspace, "BOOTSTRAP.md"), "# bootstrap", "utf-8");
    runEasyBootSequence({ cfg: cfgWithWorkspace(), log });
    const gate = profilesReadyGate();
    expect(gate).toBeInstanceOf(Promise);
    let resolved = false;
    void gate!.then(() => {
      resolved = true;
    });
    for (let i = 0; i < 400 && !resolved; i += 1) {
      await vi.advanceTimersByTimeAsync(500);
      await new Promise((resolve) => setImmediate(resolve));
    }
    await expect(gate).resolves.toBeUndefined();
  });

  it("seeds the update db before onboarding completes (BOOTSTRAP.md present, no marker)", async () => {
    writeFileSync(join(workspace, "BOOTSTRAP.md"), "# bootstrap", "utf-8");
    await bootAndSettle(cfgWithWorkspace());

    expect(isOnboardingDone()).toBe(false);
    expect(vi.mocked(seedUpdateDbIfMissing)).toHaveBeenCalledWith(
      expect.objectContaining({ mainWorkspace: workspace, currentVersion: "7.7.7-test" }),
    );
    expect(vi.mocked(checkUpdateGate)).not.toHaveBeenCalled();
    expect(updateGateMainWorkspace()).toBe(workspace);
    expect(updateGateCurrentVersion()).toBe("7.7.7-test");
  });

  it("runs the full update check once workspace-state records completion", async () => {
    writeFileSync(join(workspace, "BOOTSTRAP.md"), "# bootstrap", "utf-8");
    mkdirSync(join(workspace, ".openclaw"), { recursive: true });
    writeFileSync(
      join(workspace, ".openclaw", "workspace-state.json"),
      JSON.stringify({ setupCompletedAt: "2026-01-01T00:00:00Z" }),
      "utf-8",
    );
    await bootAndSettle(cfgWithWorkspace());

    expect(isOnboardingDone()).toBe(true);
    expect(vi.mocked(checkUpdateGate)).toHaveBeenCalledWith(
      expect.objectContaining({
        mainWorkspace: workspace,
        currentVersion: "7.7.7-test",
        shippedUpdatesDir: resolveEasyShippedUpdatesDir(),
      }),
    );
    expect(vi.mocked(seedUpdateDbIfMissing)).not.toHaveBeenCalled();
  });

  it("treats a workspace with no BOOTSTRAP.md as a completed legacy install", async () => {
    await bootAndSettle(cfgWithWorkspace());
    expect(isOnboardingDone()).toBe(true);
    expect(vi.mocked(checkUpdateGate)).toHaveBeenCalledTimes(1);
  });
});

/**
 * The reload pin (#685).
 *
 * `runEasyBootSequence` is not once per process. SIGUSR1 is an in-process
 * reload (`cli/gateway-cli/run-loop.ts`), the config-change route emits it
 * (`server-reload-handlers.ts` -> `emitGatewayRestart`), and the loop's next
 * iteration calls `startGatewayServer` -- and this function with it. Anything
 * boot starts or subscribes without a guard is therefore duplicated per
 * reload: the event-loop monitor was, and the journal carried its blocked
 * warnings in pairs after one reload.
 *
 * The two boot-once registrations are asserted from the outside: the number of
 * intervals created at the monitor's period, and the number of live
 * project-workspace reconciler subscriptions.
 */
describe("a second boot pass in the same process (the SIGUSR1 reload, #685)", () => {
  /** Boot, then boot again, the way the reload does. Neither pass may throw. */
  async function bootTwice(): Promise<void> {
    writeFileSync(join(workspace, "BOOTSTRAP.md"), "# bootstrap", "utf-8");
    await bootAndSettle(cfgWithWorkspace());
    // The settle predicate reads the recorded order, so the second pass needs a
    // clean sheet to be waited on rather than skipped.
    stepMocks.order.length = 0;
    await expect(bootAndSettle(cfgWithWorkspace())).resolves.toBeUndefined();
  }

  it("leaves one event-loop monitor", async () => {
    const intervals = vi.spyOn(globalThis, "setInterval");
    await bootTwice();

    const monitorStarts = intervals.mock.calls.filter(([, delay]) => delay === EVENT_LOOP_CHECK_MS).length;
    expect(monitorStarts, "one event-loop monitor for the process, not one per reload").toBe(1);
    expect(isEventLoopMonitorRunning()).toBe(true);

    intervals.mockRestore();
  });

  it("leaves one live project-workspace reconciler", async () => {
    await bootTwice();

    // Two registrations, and the first one disposed before the second was made,
    // so exactly one listener is live.
    expect(reconcilerMocks.disposers).toHaveLength(2);
    expect(reconcilerMocks.disposers[0], "the first pass's subscription is dropped").toHaveBeenCalledTimes(1);
    expect(reconcilerMocks.disposers[1], "the current pass's subscription stays live").not.toHaveBeenCalled();
  });

  it("still runs the steps that are meant to run again", async () => {
    writeFileSync(join(workspace, "BOOTSTRAP.md"), "# bootstrap", "utf-8");
    await bootAndSettle(cfgWithWorkspace());
    stepMocks.order.length = 0;
    await bootAndSettle(cfgWithWorkspace());

    // The reload is a fresh boot for everything idempotent: the config
    // reconcilers, the workspace ensures and the warm-up all run again, exactly
    // as they do on a cold start. Only the process-wide registrations are held.
    expect(stepMocks.order).toContain("core-agents");
    expect(stepMocks.order).toContain("default-workspace");
    expect(stepMocks.order).toContain("gateway-warmup");
    expect(vi.mocked(ensureGatewayWarmup)).toHaveBeenCalledTimes(2);
  });
});
