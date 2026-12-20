/**
 * Characterisation of the runtime boot sequence's OWN logic -- the decisions
 * `runPlayerOneBootSequence` makes rather than the steps it delegates (each step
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
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

/** Which profiler wrapper timed each span. A step delayed past the profiler's
 *  wind-down records nothing under `bootTime`, so which wrapper the boot
 *  sequence reached for is a fact about whether that step is observable at
 *  all (F4, 0.3.187). */
const spanMocks = vi.hoisted(() => ({ wrappers: [] as { wrapper: string; span: string }[] }));

vi.mock("../infra/boot-profiler.js", () => ({
  setBootLogger: vi.fn(),
  setBootPeakHeapSnapshotCapture: vi.fn(),
  bootTimeSync: (label: string, fn: () => unknown) => {
    spanMocks.wrappers.push({ wrapper: "bootTimeSync", span: label });
    return fn();
  },
  bootTime: async (label: string, fn: () => unknown) => {
    spanMocks.wrappers.push({ wrapper: "bootTime", span: label });
    return fn();
  },
  bootTimeLate: async (label: string, fn: () => unknown) => {
    spanMocks.wrappers.push({ wrapper: "bootTimeLate", span: label });
    return fn();
  },
  bootRun: async (label: string, fn: () => unknown) => {
    spanMocks.wrappers.push({ wrapper: "bootRun", span: label });
    return fn();
  },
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
  getPlayerOneBuildInfo: () => ({ version: "7.7.7-test", commit: "cafe", builtAt: "2026-08-31T00:00:00Z" }),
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
vi.mock("../agents/agent-profiles/fill.js", () => ({
  fillGuessedAgentProfiles: stepMocks.step("agent-profiles-fill", {
    changed: 0,
    failed: [],
    registryUnreadable: false,
    debuggerSkillsRemoved: [],
    agents: 3,
    rowsDiffer: [],
  }),
}));
vi.mock("../teams/boot.js", () => ({
  reconcileTeamsAtBoot: stepMocks.step("teams-boot", {
    removedAgentIds: [],
    teamIds: [],
    registryUnreadable: false,
    projectLinksAdded: 0,
  }),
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
  genericProfileStrengths: (domain: string) => `Specialist in ${domain} tasks.`,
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
// The chain migration finishes on a later turn, as the real store write does,
// so a caller that did not wait for it would return before "done".
vi.mock("../agents/routing/superseded.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/routing/superseded.js")>()),
  migrateSupersededRoutingChains: vi.fn(async () => {
    stepMocks.order.push("superseded-chains");
    await new Promise((resolve) => setImmediate(resolve));
    stepMocks.order.push("superseded-chains:done");
    return 11;
  }),
}));
vi.mock("../knowledge/fold-manager.js", () => ({
  ensureFoldAttachedForAgentWorkspaces: stepMocks.step("fold-attach", { attached: 0, failed: 0 }),
}));
vi.mock("../knowledge/fold-first-model-reindex.js", () => ({
  reindexFailedFoldProjectsOnStartup: stepMocks.step("fold-startup-failed-reindex", {
    ran: true,
    checked: 0,
    withFailedFiles: 0,
    queued: 0,
    failed: 0,
  }),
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
  // Called from the fold heal block. Most cases here stop at `waitForFold`;
  // the one that lets it through drives this. The quiet sweep is the case that
  // matters: it answers a summary line like any other run.
  reconcileFoldSourceAvailability: vi.fn(async () => ({
    changed: [],
    removed: [],
    counts: { ok: 3, missing: 0, unreachable: 0 },
    skipped: 0,
    endpoints: { total: 1, answered: 1 },
    line: "[fold-sources] availability: 3 ok, 0 missing, 0 unreachable, 0 skipped; endpoints 1/1 answered; changed 0",
  })),
}));
vi.mock("../knowledge/fold-heal.js", () => ({
  waitForFold: stepMocks.step("wait-for-fold", false),
  runFoldBindingHealSweep: stepMocks.step("fold-heal-sweep", { ran: false }),
  runFoldNoChunksHeal: stepMocks.step("fold-heal-chunks", { ran: false }),
}));

import { fillGuessedAgentProfiles } from "../agents/agent-profiles/fill.js";
import { ensureCoreAgents } from "../agents/registry/provision.js";
import type { PlayerOneConfig } from "../config/types.player-one.js";
import {
  isOnboardingDone,
  profilesReadyGate,
  promptSuppressSections,
  updateGateCurrentVersion,
  updateGateMainWorkspace,
} from "../infra/boot-state.js";
import { EVENT_LOOP_CHECK_MS, isEventLoopMonitorRunning, stopEventLoopMonitor } from "../infra/event-loop-monitor.js";
import { waitForFold } from "../knowledge/fold-heal.js";
import { createTaggedLogger } from "../logging/tagged-log.js";
import { ensureGatewayWarmup } from "../platform/gateway-warmup.js";
import { reconcileTeamsAtBoot } from "../teams/boot.js";
import { seedUpdateDbIfMissing } from "../update-gate/db.js";
import { checkUpdateGate } from "../update-gate/gate.js";
import { resolvePlayerOneShippedUpdatesDir } from "../update-gate/shipped-updates-dir.js";
import { BOOT_JOB_EVENTS, type BootJobsStopResult, createBootJobs } from "./boot-jobs.js";
import { bringModelRoutingCurrent, runPlayerOneBootSequence } from "./player-one-boot.js";

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
let root: string;
let workspace: string;
const savedEnv = new Map<string, string | undefined>();
const ENV_KEYS = ["PLAYER_ONE_CONFIG_PATH", "PLAYER_ONE_STATE_DIR", "PLAYER_ONE_BOOT_HEAPSNAPSHOT"] as const;

function resetBootState() {
  delete (globalThis as Record<PropertyKey, unknown>)[Symbol.for("player-one.boot.state")];
  // The reload guards live on their own process-wide slots (#685); a test that
  // boots must start from an unbooted process, monitor included.
  delete (globalThis as Record<PropertyKey, unknown>)[Symbol.for("player-one.gateway.boot-once")];
  stopEventLoopMonitor();
  reconcilerMocks.disposers.length = 0;
}

function cfgWithWorkspace(): PlayerOneConfig {
  return {
    agents: { list: [{ id: "main", workspace, default: true }] },
  } as unknown as PlayerOneConfig;
}

/** The boot jobs' own lines, so a case can say a stopped job logged no failure. */
const bootJobLines: string[] = [];
const activeBootJobs: ReturnType<typeof createBootJobs>[] = [];
function quietBootJobs() {
  const push = (line: string) => bootJobLines.push(line);
  const jobs = createBootJobs({ log: createTaggedLogger({ info: push, warn: push, error: push }, "boot-jobs") });
  activeBootJobs.push(jobs);
  return jobs;
}

async function bootAndSettle(
  cfg: PlayerOneConfig,
  opts?: { bootJobs?: ReturnType<typeof createBootJobs> },
): Promise<void> {
  runPlayerOneBootSequence({ cfg, log, bootJobs: opts?.bootJobs ?? quietBootJobs() });
  // Walk the delayed passes up to the 10s fold-heal mark (500ms core memory,
  // 3s fold backfill, 10s fold heal) without advancing the fake clock into the
  // 30s/45s capture sweeps while waiting on real fs IO.
  for (let elapsed = 0; elapsed < 10_000; elapsed += 500) {
    await vi.advanceTimersByTimeAsync(500);
    await new Promise((resolve) => setImmediate(resolve));
  }
  // The hydration and provisioning chains do REAL fs reads (the config
  // fixture), whose completions arrive on the IO loop -- fake timers flush
  // timer callbacks and microtasks but not IO, so wait by wall clock on real
  // setImmediate turns until the expected step families have landed.
  const settled = () =>
    ["wait-for-fold", "core-memory", "context-sources", "profiles-load"].every((name) =>
      stepMocks.order.includes(name),
    );
  const giveUpAt = performance.now() + 10_000;
  while (!settled() && performance.now() < giveUpAt) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** What the boot logged about the agents' profile rows. */
function profileRowLines(): unknown[] {
  return log.info.mock.calls.flat().filter((m) => typeof m === "string" && m.includes("evt=agent-profile-row"));
}

/** The provisioning job's tail does real file reads; give one of its steps the IO turns to land. */
async function settleStep(name: string): Promise<void> {
  const giveUpAt = performance.now() + 10_000;
  while (!stepMocks.order.includes(name) && performance.now() < giveUpAt) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

beforeEach(() => {
  // setImmediate stays real so bootAndSettle can yield to the IO loop.
  vi.useFakeTimers({
    toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"],
  });
  stepMocks.order.length = 0;
  spanMocks.wrappers.length = 0;
  bootJobLines.length = 0;
  vi.clearAllMocks();
  resetBootState();
  root = mkdtempSync(join(tmpdir(), "player-one-boot-test-"));
  workspace = join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
  }
  const configPath = join(root, "1p.json");
  writeFileSync(configPath, JSON.stringify({ agents: { list: [] } }), "utf-8");
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  process.env.PLAYER_ONE_STATE_DIR = join(root, "state");
  mkdirSync(join(root, "state"), { recursive: true });
  delete process.env.PLAYER_ONE_BOOT_HEAPSNAPSHOT;
});

afterEach(async () => {
  vi.useRealTimers();
  // Stop every boot job started during the test before removing the temp root
  // or letting the next test run; fake-timer teardown does not cancel in-flight
  // real IO (such as fs.readFile in core-agents:provision) or promises waiting
  // on it.
  const jobsToStop = activeBootJobs.splice(0, activeBootJobs.length);
  await Promise.all(jobsToStop.map((jobs) => jobs.stop()));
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

describe("runPlayerOneBootSequence", () => {
  it("fires every step exactly once, in the boot order the plugin ran", async () => {
    writeFileSync(join(workspace, "BOOTSTRAP.md"), "# bootstrap", "utf-8");
    await bootAndSettle(cfgWithWorkspace());
    await settleStep("agent-profiles-fill");

    const once = (name: string) => stepMocks.order.filter((n) => n === name).length;
    for (const name of [
      "vault-broker",
      "vault-exec-use",
      "fold-credentials",
      "events-init",
      "component-versions",
      "dev-fake",
      "legacy-model-keys",
      "skills-sync",
      "sandbox-cli",
      "profiles-load",
      "core-agents",
      "agent-profiles-fill",
      "teams-boot",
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
      "update-gate-seed",
      "gateway-warmup",
    ]) {
      expect(once(name), `${name} must fire exactly once`).toBe(1);
    }
    // Two passes wait for Fold by design: the fold-heal sweep at 10 s and the
    // capture-exclude sweep at 30 s. bootAndSettle advances the fake clock until
    // the fs-backed steps land, which on a loaded runner can carry it past 30 s,
    // so the second call is the 30 s pass, not a repeat (v4.0.2 tag battery,
    // run 38821956769, runtime-gateway).
    expect(once("wait-for-fold")).toBeGreaterThanOrEqual(1);
    expect(once("wait-for-fold")).toBeLessThanOrEqual(2);
    // The fold container never answered, so the sweep stayed untouched.
    expect(once("fold-heal-sweep")).toBe(0);
    // The routing freshness check runs before this sequence, not in it.
    expect(once("model-routing")).toBe(0);
    expect(once("superseded-chains")).toBe(0);

    // The synchronous spine, in the plugin's boot order.
    const at = (name: string) => stepMocks.order.indexOf(name);
    expect(at("vault-broker")).toBeLessThan(at("events-init"));
    expect(at("events-init")).toBeLessThan(at("component-versions"));
    expect(at("component-versions")).toBeLessThan(at("skills-sync"));
    expect(at("skills-sync")).toBeLessThan(at("sandbox-cli"));
    expect(at("sandbox-cli")).toBeLessThan(at("passthrough-reaper"));
    expect(at("passthrough-reaper")).toBeLessThan(at("gateway-warmup"));
    // The agent-profile fill guesses from what provisioning's tool sweep
    // settled, so it runs after it, in the same job.
    expect(at("core-agents")).toBeLessThan(at("agent-profiles-fill"));
    // The teams sweep reads the registry provisioning settled, and links a
    // team in no project after the agents' links are in.
    expect(at("project-links")).toBeLessThan(at("teams-boot"));
  });

  it("a failed teams step is logged and stops nothing after it", async () => {
    writeFileSync(join(workspace, "BOOTSTRAP.md"), "# bootstrap", "utf-8");
    vi.mocked(reconcileTeamsAtBoot).mockImplementationOnce(() => {
      stepMocks.order.push("teams-boot");
      throw new Error("1p.db is locked");
    });
    await bootAndSettle(cfgWithWorkspace());
    await settleStep("init-updates");

    expect(log.warn).toHaveBeenCalledWith(
      expect.stringMatching(/^\[teams\] boot reconcile failed: .*1p\.db is locked$/),
    );
    expect(stepMocks.order.indexOf("teams-boot")).toBeLessThan(stepMocks.order.indexOf("init-updates"));
    expect(bootJobLines.filter((line) => line.includes(BOOT_JOB_EVENTS.failed))).toEqual([]);
  });

  it("a failed agent-profile fill is logged and stops nothing after it", async () => {
    writeFileSync(join(workspace, "BOOTSTRAP.md"), "# bootstrap", "utf-8");
    vi.mocked(fillGuessedAgentProfiles).mockImplementationOnce(() => {
      stepMocks.order.push("agent-profiles-fill");
      throw new Error("1p.db is locked");
    });
    await bootAndSettle(cfgWithWorkspace());
    await settleStep("init-updates");

    expect(log.warn).toHaveBeenCalledWith(
      expect.stringMatching(/^\[agent-profiles\] fill failed: .*1p\.db is locked$/),
    );
    // The step after it in the same job still ran, and no boot job failed.
    expect(stepMocks.order.indexOf("agent-profiles-fill")).toBeLessThan(stepMocks.order.indexOf("init-updates"));
    expect(bootJobLines.filter((line) => line.includes(BOOT_JOB_EVENTS.failed))).toEqual([]);
  });

  it("says how many agents' guessed profile rows decide another profile than their facts, zero included", async () => {
    writeFileSync(join(workspace, "BOOTSTRAP.md"), "# bootstrap", "utf-8");
    await bootAndSettle(cfgWithWorkspace());
    await settleStep("init-updates");

    expect(profileRowLines()).toEqual(["[agent-profiles] evt=agent-profile-rows agents=3 differ=0"]);
  });

  it("names each agent whose guessed profile row decides another profile than its facts", async () => {
    writeFileSync(join(workspace, "BOOTSTRAP.md"), "# bootstrap", "utf-8");
    vi.mocked(fillGuessedAgentProfiles).mockImplementationOnce(async () => {
      stepMocks.order.push("agent-profiles-fill");
      return {
        changed: 0,
        failed: [],
        registryUnreadable: false,
        debuggerSkillsRemoved: [],
        agents: 4,
        rowsDiffer: [
          { agentId: "scout", row: "worker", facts: "coordinator" },
          { agentId: "lead", row: "main", facts: "worker" },
        ],
      };
    });
    await bootAndSettle(cfgWithWorkspace());
    await settleStep("init-updates");

    expect(profileRowLines()).toEqual([
      "[agent-profiles] evt=agent-profile-rows agents=4 differ=2",
      "[agent-profiles] evt=agent-profile-row-differs agent=scout row=worker facts=coordinator",
      "[agent-profiles] evt=agent-profile-row-differs agent=lead row=main facts=worker",
    ]);
  });

  it("hands its background steps to the boot jobs: a close straight after boot stops the delayed ones before they run", async () => {
    writeFileSync(join(workspace, "BOOTSTRAP.md"), "# bootstrap", "utf-8");
    const bootJobs = quietBootJobs();
    runPlayerOneBootSequence({ cfg: cfgWithWorkspace(), log, bootJobs });
    // No deadline on the fake clock. The walk below moves it far faster than
    // the real dynamic imports and file reads a stopped job may still be
    // finishing, so a fake deadline names jobs that were only slow: on a
    // loaded battery runner the walk spent its sixty fake seconds in about 90
    // real milliseconds, with agent-profile-hydration and the lock-candidate
    // sweep still finishing their imports and reads. Every job settles once it
    // has seen the signal; the real-time bound is reached only by one that
    // ignores it.
    let result: BootJobsStopResult | undefined;
    void bootJobs.stop({ timeoutMs: Number.POSITIVE_INFINITY }).then((stopped) => {
      result = stopped;
    });
    const giveUpAt = performance.now() + 30_000;
    // Past every delay, the 45 s ones included, and on until the stop has
    // settled: a pass that ignored the stop would run here.
    for (let i = 0; (i < 200 || result === undefined) && performance.now() < giveUpAt; i += 1) {
      await vi.advanceTimersByTimeAsync(500);
      await new Promise((resolve) => setImmediate(resolve));
    }

    expect(result, "a boot job ignored the stop and never settled").toEqual({ timedOut: false, running: [] });
    // profiles-load: hydration checks the signal after its imports, not only
    // before each write, so the stop ends it there.
    for (const step of ["core-memory", "context-sources", "wait-for-fold", "legacy-model-keys", "profiles-load"]) {
      expect(stepMocks.order, `${step} ran after the stop`).not.toContain(step);
    }
    // Stopped, not failed: no job reports a failure, and no step logs one.
    expect(bootJobLines.filter((line) => line.includes(BOOT_JOB_EVENTS.failed))).toEqual([]);
    expect(log.warn.mock.calls.flat().filter((m) => typeof m === "string" && m.includes("failed"))).toEqual([]);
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
    runPlayerOneBootSequence({ cfg: cfgWithWorkspace(), log, bootJobs: quietBootJobs() });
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
    mkdirSync(join(workspace, ".1p"), { recursive: true });
    writeFileSync(
      join(workspace, ".1p", "workspace-state.json"),
      JSON.stringify({ setupCompletedAt: "2026-01-01T00:00:00Z" }),
      "utf-8",
    );
    await bootAndSettle(cfgWithWorkspace());

    expect(isOnboardingDone()).toBe(true);
    expect(vi.mocked(checkUpdateGate)).toHaveBeenCalledWith(
      expect.objectContaining({
        mainWorkspace: workspace,
        currentVersion: "7.7.7-test",
        shippedUpdatesDir: resolvePlayerOneShippedUpdatesDir(),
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
 * The delayed fold-heal block (F4 of the 0.3.187 shakedown).
 *
 * It waits 10s and then for the fold container, which is routinely 20-30s
 * behind the runtime -- comfortably past the boot profiler's wind-down, where
 * `bootTime` is a pass-through by design so the same helpers can sit on
 * runtime hot paths. A step timed there has no start line, no done line and no
 * span in the timing JSON: on tenant-1a2b3c4e the availability sweep marked six
 * rows in the database and left no trace of having run.
 */
// The 0.3.274 shakedown, a tenant upgraded from 0.3.255: for about ten
// seconds of boot the router failed open onto claude-opus-5, claude-sonnet-5
// and gpt-5.6-sol/terra (`route.quarantine_fail_open`), until the config's
// stale pins and the routing store's chains were moved to their successors.
describe("bringModelRoutingCurrent", () => {
  it("moves the config's pins and then the routing store's chains, and both are done when it returns", async () => {
    await bringModelRoutingCurrent({ log });

    expect(stepMocks.order).toEqual(["model-routing", "superseded-chains", "superseded-chains:done"]);
  });

  it("goes on to the chains when the pin check fails, and never throws", async () => {
    const { checkAndFixModelRouting } = await import("../catalog/model-routing-check.js");
    vi.mocked(checkAndFixModelRouting).mockRejectedValueOnce(new Error("config unreadable"));

    await expect(bringModelRoutingCurrent({ log })).resolves.toBeUndefined();

    expect(stepMocks.order).toEqual(["superseded-chains", "superseded-chains:done"]);
    expect(log.warn).toHaveBeenCalledWith("[model-routing] check failed: config unreadable");
  });

  it("is awaited before the boot sequence, the plugins, the listener and the router's first prime (source pin)", () => {
    // Ordering is the point, and a booted server cannot show it: by the time a
    // test can look, every step has run.
    const source = readFileSync(new URL("./server.impl.ts", import.meta.url), "utf-8");
    const routing = source.indexOf("await bringModelRoutingCurrent({ log });");
    const later = [
      "runPlayerOneBootSequence({ cfg: cfgAtStart, log, bootJobs });",
      "loadGatewayPlugins({",
      "await createGatewayRuntimeState({",
      "await startGatewaySidecars({",
    ];
    expect(routing, "the awaited routing step is missing").toBeGreaterThan(-1);
    for (const step of later) {
      const at = source.indexOf(step);
      expect(at, `${step} is missing`).toBeGreaterThan(-1);
      expect(routing, `the routing step must come before ${step}`).toBeLessThan(at);
    }
  });
});

describe("the delayed fold-heal block", () => {
  /** Let `waitForFold` through once, the way a boot where fold answers does. */
  function foldAnswers(): void {
    vi.mocked(waitForFold).mockImplementationOnce((async () => {
      stepMocks.order.push("wait-for-fold");
      return true;
    }) as never);
  }

  /** Wait on the real IO loop until the block has reached the availability sweep, bounded. */
  async function settleFoldHeal(): Promise<void> {
    // Once bootAndSettle has seen wait-for-fold, no timer remains before
    // fold-heal:source-availability — only real async IO (core-agents:provision
    // reading 1p.json) and microtasks. Wait by wall clock rather than a tiny
    // setImmediate count so a loaded runner's disk read cannot outlast the loop,
    // and do not advance fake timers while waiting.
    const giveUpAt = performance.now() + 10_000;
    while (
      !spanMocks.wrappers.some((s) => s.span === "fold-heal:source-availability") &&
      performance.now() < giveUpAt
    ) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  it("attaches agent workspaces to Fold only once Fold answers", async () => {
    writeFileSync(join(workspace, "BOOTSTRAP.md"), "# bootstrap", "utf-8");
    foldAnswers();
    await bootAndSettle(cfgWithWorkspace());
    await settleFoldHeal();

    // Compose starts Fold after the gateway is healthy, so an attach during
    // boot proper always failed on a fresh install; it now follows the wait.
    const at = (name: string) => stepMocks.order.indexOf(name);
    expect(at("fold-attach")).toBeGreaterThan(at("wait-for-fold"));
    expect(at("fold-attach")).toBeLessThan(at("fold-heal-sweep"));
    expect(stepMocks.order.filter((s) => s === "fold-attach")).toHaveLength(1);
  });

  it("waits for the agent workspaces to be registered before it attaches them", async () => {
    // On a restart Fold answers at once, while core-agents:provision may still
    // be running; the attach must not read the workspace rows before it ends.
    let finishProvision: () => void = () => undefined;
    vi.mocked(ensureCoreAgents).mockImplementationOnce(((_log: unknown, opts?: { signal?: AbortSignal }) => {
      stepMocks.order.push("core-agents");
      return new Promise<void>((resolve, reject) => {
        const onAbort = () => reject(opts?.signal?.reason);
        finishProvision = () => {
          opts?.signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        if (opts?.signal?.aborted) {
          onAbort();
          return;
        }
        opts?.signal?.addEventListener("abort", onAbort, { once: true });
      });
    }) as never);
    writeFileSync(join(workspace, "BOOTSTRAP.md"), "# bootstrap", "utf-8");
    foldAnswers();
    await bootAndSettle(cfgWithWorkspace());
    // Flush event-loop turns after waitForFold so an unblocked attach would
    // have run before provisioning finishes.
    for (let i = 0; i < 20; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }

    expect(stepMocks.order).toContain("wait-for-fold");
    expect(stepMocks.order).not.toContain("fold-attach");

    finishProvision();
    await settleFoldHeal();
    expect(stepMocks.order).toContain("fold-attach");
  });

  it("times its steps with the wrapper that still records after wind-down", async () => {
    writeFileSync(join(workspace, "BOOTSTRAP.md"), "# bootstrap", "utf-8");
    foldAnswers();
    await bootAndSettle(cfgWithWorkspace());
    await settleFoldHeal();

    const wrapperFor = (span: string) => spanMocks.wrappers.filter((s) => s.span === span).map((s) => s.wrapper);
    expect(wrapperFor("fold-heal:binding-sweep")).toEqual(["bootTimeLate"]);
    expect(wrapperFor("fold-heal:source-availability")).toEqual(["bootTimeLate"]);
    expect(wrapperFor("fold-heal:failed-files-reindex")).toEqual(["bootTimeLate"]);
    const spans = spanMocks.wrappers.map((s) => s.span);
    expect(spans.indexOf("fold-heal:source-availability")).toBeLessThan(
      spans.indexOf("fold-heal:failed-files-reindex"),
    );
    expect(stepMocks.order).toContain("fold-startup-failed-reindex");
    // The control: a step that runs during boot proper stays on bootTime, or
    // every hot-path caller of these helpers would start recording too.
    expect(wrapperFor("skills-sync")).toEqual(["bootTime"]);
  });

  // Operator ruling, 2026-09-04: the index report is REMOVED from boot. It was
  // a report with no reader -- since #681 stripped its reindex re-queue it fed
  // one log line and nothing else -- and on tenant-1a2b3c4e 0.3.188 that line cost
  // 54.4s of wall in the first minute after a roll. The index state is read on
  // demand instead: the Memories page's Rescan (`memory_systems.scan`, the
  // `memory_system_rescan` tool) and the Fold health surfaces
  // (`memory_systems.fold_status`, `fold.status`, `memory_system_get`).
  //
  // Asserted from the outside, at the two places the step was visible: the
  // span it recorded, and the line boot logged for it. The block around it
  // must still run -- hence the two controls above and below.
  it("no longer runs an index report: no span, no [fold-index] line", async () => {
    writeFileSync(join(workspace, "BOOTSTRAP.md"), "# bootstrap", "utf-8");
    foldAnswers();
    await bootAndSettle(cfgWithWorkspace());
    await settleFoldHeal();
    await new Promise((resolve) => setImmediate(resolve));

    expect(spanMocks.wrappers.map((s) => s.span)).not.toContain("fold-heal:index-report");
    expect(stepMocks.order).not.toContain("fold-index-report");
    const said = log.info.mock.calls.flat().filter((m) => typeof m === "string" && m.startsWith("[fold-index]"));
    expect(said).toEqual([]);
  });

  it("logs the availability sweep's summary on a run where nothing changed", async () => {
    writeFileSync(join(workspace, "BOOTSTRAP.md"), "# bootstrap", "utf-8");
    foldAnswers();
    await bootAndSettle(cfgWithWorkspace());
    await settleFoldHeal();
    await new Promise((resolve) => setImmediate(resolve));

    expect(log.info.mock.calls.flat()).toContain(
      "[fold-sources] availability: 3 ok, 0 missing, 0 unreachable, 0 skipped; endpoints 1/1 answered; changed 0",
    );
  });

  /** Advance real IO turns until the retry job has scheduled its first sleep (bounded). */
  async function settleAvailabilityRetryScheduled(): Promise<void> {
    for (
      let i = 0;
      i < 40 && !log.info.mock.calls.flat().some((m) => typeof m === "string" && m.includes("retrying in 30s (1/4)"));
      i += 1
    ) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  it("retries the availability sweep with short backoff when an endpoint does not answer at boot (T-1210)", async () => {
    writeFileSync(join(workspace, "BOOTSTRAP.md"), "# bootstrap", "utf-8");
    foldAnswers();
    // Warm the dynamic module transform before fake timers advance.
    await import("../context-sources/availability.js");
    const { reconcileFoldSourceAvailability } = await import("../context-sources/service.js");
    const reconcile = vi.mocked(reconcileFoldSourceAvailability);
    reconcile.mockClear();
    reconcile
      .mockResolvedValueOnce({
        changed: [],
        removed: [],
        counts: { ok: 0, missing: 0, unreachable: 0 },
        skipped: 3,
        endpoints: { total: 1, answered: 0 },
        line: "[fold-sources] availability: 0 ok, 0 missing, 0 unreachable, 3 skipped; endpoints 0/1 answered; changed 0",
      })
      .mockResolvedValueOnce({
        changed: [],
        removed: [],
        counts: { ok: 3, missing: 0, unreachable: 0 },
        skipped: 0,
        endpoints: { total: 1, answered: 1 },
        line: "[fold-sources] availability: 3 ok, 0 missing, 0 unreachable, 0 skipped; endpoints 1/1 answered; changed 0",
      });

    const bootJobs = quietBootJobs();
    try {
      await bootAndSettle(cfgWithWorkspace(), { bootJobs });
      await settleFoldHeal();
      await settleAvailabilityRetryScheduled();
      expect(reconcile).toHaveBeenCalledTimes(1);

      // 30 s retry succeeds and stops further retries.
      await vi.advanceTimersByTimeAsync(30_000);
      await new Promise((resolve) => setImmediate(resolve));
      expect(reconcile).toHaveBeenCalledTimes(2);
      expect(log.info.mock.calls.flat()).toContain(
        "[fold-sources] availability: 3 ok, 0 missing, 0 unreachable, 0 skipped; endpoints 1/1 answered; changed 0",
      );

      // Advancing past the remaining backoff window triggers no further retries.
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      await new Promise((resolve) => setImmediate(resolve));
      expect(reconcile).toHaveBeenCalledTimes(2);
    } finally {
      await bootJobs.stop();
    }
  });

  it("stops the availability retry job cleanly when the gateway closes (T-1210)", async () => {
    writeFileSync(join(workspace, "BOOTSTRAP.md"), "# bootstrap", "utf-8");
    foldAnswers();
    await import("../context-sources/availability.js");
    const { reconcileFoldSourceAvailability } = await import("../context-sources/service.js");
    const reconcile = vi.mocked(reconcileFoldSourceAvailability);
    reconcile.mockClear();
    reconcile.mockResolvedValueOnce({
      changed: [],
      removed: [],
      counts: { ok: 0, missing: 0, unreachable: 0 },
      skipped: 3,
      endpoints: { total: 1, answered: 0 },
      line: "[fold-sources] availability: 0 ok, 0 missing, 0 unreachable, 3 skipped; endpoints 0/1 answered; changed 0",
    });

    const bootJobs = quietBootJobs();
    await bootAndSettle(cfgWithWorkspace(), { bootJobs });
    await settleFoldHeal();
    await settleAvailabilityRetryScheduled();
    expect(reconcile).toHaveBeenCalledTimes(1);

    const stopResult = await bootJobs.stop();
    expect(stopResult.timedOut).toBe(false);

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await new Promise((resolve) => setImmediate(resolve));
    expect(reconcile).toHaveBeenCalledTimes(1);
  });
});

/**
 * The reload pin (#685).
 *
 * `runPlayerOneBootSequence` is not once per process. SIGUSR1 is an in-process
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
