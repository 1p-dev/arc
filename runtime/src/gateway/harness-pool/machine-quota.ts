/**
 * Runs read-only harness usage commands (e.g. `agy usage --json`, agy 1.5.30+) strictly on each paired Sidekick
 * computer itself over Sidekick's process stream, caching results in memory (`machine-quota-store.ts`).
 *
 * Rules enforced here:
 * - Never runs on the gateway host and never reads one machine's sign-in from another machine.
 * - Never called per turn: refreshes on Sidekick connect, on a 5-minute unref'd background timer for eligible
 *   online computers, and on demand (bounded by a 60-second floor per computer, which an attempt that could run no
 *   read there does not start).
 * - Single-flight per `(harness, nodeId)`: concurrent callers share one in-flight read.
 * - Fail-open: older CLI versions (< 1.5.30), missing binaries, offline nodes, or command errors record
 *   `"not_reported"` and change nothing else.
 */

import type { HarnessComputerDeps } from "../../acp/harness-client/computer-session.js";
import { sidekickPlace } from "../../acp/harness-client/place/sidekick-place.js";
import { signInHomeEnv } from "../../acp/harness-client/place/sign-in-home-env.js";
import { listAgentHarnesses, type AgentHarnessRow } from "../../agents/agent-harness/store.js";
import { loadAuthProfileStore } from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { machineSignInAccountOf } from "../../agents/harnesses/machine-sign-in-account.js";
import { harnessSignIn } from "../../agents/harnesses/sign-in.js";
import {
  HARNESS_IDS,
  harnessDefinitionOf,
  ownSignInProviderOf,
  type HarnessDefinition,
} from "../../canon/harnesses/index.js";
import {
  isMachineSignInProvider,
  MACHINE_SIGN_IN_METADATA,
  type MachineSignInTarget,
  machineSignInTargetKey,
  machineSignInTargetOfProfile,
} from "../../canon/machine-sign-in.js";
import { readSidekickModeFromCaps } from "../../infra/sidekick-mode.js";
import { sidekickNodeServesProcessStreams } from "../../infra/sidekick-process-stream.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { platformOf } from "../../machines/platform.js";
import { listMachines } from "../../machines/store.js";
import type { MachineRecord } from "../../machines/types.js";
import type { ProviderHarnessQuotaGroup } from "../../plugins/types.js";
import { resolveShownDeviceName } from "../../shared/device-name.js";
import { harnessComputerDeps } from "../harness-computer-deps.js";
import type { NodeRegistry, NodeSession } from "../node-registry.js";
import {
  bindMachineQuotaSpentRead,
  type MachineQuotaSpent,
  type MachineQuotaSpentTarget,
} from "./machine-quota-spent.js";
import {
  MACHINE_QUOTA_ERROR_BACKOFF_MS,
  MACHINE_QUOTA_ON_DEMAND_FLOOR_MS,
  MACHINE_QUOTA_POLL_INTERVAL_MS,
  MACHINE_QUOTA_POLL_LEAD_MS,
  MACHINE_QUOTA_STALE_DISPLAY_MS,
  MACHINE_QUOTA_UNSUPPORTED_BACKOFF_MS,
  type MachineQuotaCacheEntry,
  type MachineQuotaNotReportedReason,
  getCachedMachineQuotaEntry,
  setCachedMachineQuotaEntry,
} from "./machine-quota-store.js";
import { registerMachineQuotaExhaustedListener } from "./machine-sessions.js";

const log = createSubsystemLogger("gateway/machine-quota");

const COMMAND_TIMEOUT_MS = 15_000;
const COMMAND_MAX_ANSWER_BYTES = 64 * 1024;

export type MachineQuotaRunnerDeps = {
  computer: HarnessComputerDeps;
  getNode: (
    nodeId: string,
  ) => Pick<NodeSession, "nodeId" | "connId" | "displayName" | "label" | "platform" | "caps" | "commands"> | undefined;
  listConnectedNodes: () => Array<
    Pick<NodeSession, "nodeId" | "connId" | "displayName" | "label" | "platform" | "caps" | "commands">
  >;
  agents?: () => Array<Pick<AgentHarnessRow, "agentId" | "harness" | "machine" | "signInHome">>;
  machines?: () => MachineRecord[];
  store?: () => AuthProfileStore;
  definitionOf?: (harness: string) => HarnessDefinition | undefined;
  parseOutput?: (harness: string, stdout: string) => ProviderHarnessQuotaGroup[] | undefined;
  now?: () => number;
  timeoutMs?: number;
};

type GatewayMonitorState = {
  deps: MachineQuotaRunnerDeps;
  timer: ReturnType<typeof setInterval>;
  unsubscribeLimitListener: () => void;
  unbindSpentRead: () => void;
};

/** At or under this much left (%), a quota is used up: the CLI's own figure is rounded. */
const QUOTA_SPENT_PERCENT = 1;

let monitorState: GatewayMonitorState | undefined;
const inFlight = new Map<string, Promise<MachineQuotaCacheEntry>>();

/** Single-flight per sign-in: computer and home, the account's own home keeping its per-computer key. */
function flightKey(harness: string, target: MachineSignInTarget): string {
  return `${harness.trim().toLowerCase()}:${machineSignInTargetKey(target)}`;
}

function targetOf(nodeId: string, home: string | undefined): MachineSignInTarget {
  return { nodeId, ...(home ? { home } : {}) };
}

/** How a log line names a sign-in's home: nothing for the account's own. */
function homeLog(home: string | undefined): string {
  return home ? ` home=${home}` : "";
}

function isNodeEligibleForStream(node: Pick<NodeSession, "caps" | "commands"> | undefined): boolean {
  if (!node) {
    return false;
  }
  return sidekickNodeServesProcessStreams(node) && readSidekickModeFromCaps(node.caps) === "full-access";
}

function classifyCommandFailure(code: number | null, stdout: string, stderr?: string): MachineQuotaNotReportedReason {
  const combined = `${stderr ?? ""}\n${stdout}`.toLowerCase();
  if (
    /unknown (?:sub)?command|unrecognized (?:sub)?command|unexpected argument|invalid (?:sub)?command|no such command/iu.test(
      combined,
    )
  ) {
    return "unsupported_version";
  }
  if (code === 0) {
    return "unsupported_version";
  }
  return "command_failed";
}

function classifySpawnOrFindFailure(error: unknown): MachineQuotaNotReportedReason {
  const msg = error instanceof Error ? error.message : String(error);
  if (/not installed|enoent|no such file|not found|could not find/iu.test(msg)) {
    return "not_installed";
  }
  return "command_failed";
}

function recordFailureEntry(params: {
  harness: string;
  nodeId: string;
  home?: string;
  reason: MachineQuotaNotReportedReason;
  now: number;
  connectionId?: string;
}): MachineQuotaCacheEntry {
  const { harness, nodeId, reason, now, connectionId } = params;
  const target = targetOf(nodeId, params.home);
  const prev = getCachedMachineQuotaEntry(harness, target);
  const backoff =
    reason === "not_installed" || reason === "unsupported_version"
      ? MACHINE_QUOTA_UNSUPPORTED_BACKOFF_MS
      : MACHINE_QUOTA_ERROR_BACKOFF_MS;
  const keepLastGood =
    reason !== "not_installed" &&
    reason !== "unsupported_version" &&
    prev?.status === "ok" &&
    prev.readAt !== undefined &&
    prev.groups.length > 0 &&
    now - prev.readAt <= MACHINE_QUOTA_STALE_DISPLAY_MS;

  const entry: MachineQuotaCacheEntry = keepLastGood
    ? {
        ...prev,
        observedAt: now,
        nextRefreshAt: now + backoff,
        ...(connectionId ? { connectionId } : {}),
      }
    : {
        status: "not_reported",
        reason,
        observedAt: now,
        nextRefreshAt: now + backoff,
        ...(connectionId ? { connectionId } : {}),
        groups: [],
      };
  setCachedMachineQuotaEntry(harness, target, entry);
  return entry;
}

/**
 * Lists the sign-ins on paired Sidekick computers to read for `harness`: each computer and home that an agent on
 * `harness` uses, OR a computer or home the store keeps a machine sign-in account for. A home is read with no agent on
 * it, so its quota is kept while it waits for one; never on a Windows computer.
 */
export function listEligibleQuotaTargets(
  harness: string,
  deps: Pick<MachineQuotaRunnerDeps, "agents" | "machines" | "store" | "definitionOf" | "getNode"> = {
    getNode: () => undefined,
  },
): Array<{ nodeId: string; home?: string; computerName: string }> {
  const targetHarness = harness.trim().toLowerCase();
  const definition = (deps.definitionOf ?? harnessDefinitionOf)(targetHarness);
  if (!definition?.usage) {
    return [];
  }
  const byTarget = new Map<string, { nodeId: string; home?: string; computerName: string }>();
  const allMachines = (deps.machines ?? listMachines)();
  const machineByName = new Map(allMachines.map((m) => [m.name, m]));

  for (const row of (deps.agents ?? listAgentHarnesses)()) {
    if (row.harness.trim().toLowerCase() !== targetHarness || !row.machine) {
      continue;
    }
    const machine = machineByName.get(row.machine);
    if (machine?.kind === "sidekick" && machine.nodeId) {
      const target = targetOf(machine.nodeId, row.signInHome || undefined);
      byTarget.set(machineSignInTargetKey(target), { ...target, computerName: machine.name });
    }
  }

  const provider = definition.login.kind === "own-sign-in-on-machine" ? definition.login.provider : undefined;
  if (provider && isMachineSignInProvider(provider)) {
    try {
      const store = (deps.store ?? (() => loadAuthProfileStore()))();
      for (const profileId of Object.keys(store.profiles)) {
        const target = machineSignInTargetOfProfile(profileId);
        // A home's account is read with no agent on it (it is maintained on its own), but only on a computer that
        // is not Windows, where sign-in homes do not exist.
        if (!target || byTarget.has(machineSignInTargetKey(target))) {
          continue;
        }
        if (target.home && platformOf(deps.getNode(target.nodeId)?.platform) === "windows") {
          continue;
        }
        const account = machineSignInAccountOf(store, target, provider);
        if (!account) {
          continue;
        }
        const live = deps.getNode(target.nodeId);
        const computerName =
          (live ? resolveShownDeviceName(live)?.trim() : undefined) ||
          account.metadata?.[MACHINE_SIGN_IN_METADATA.computerName]?.trim() ||
          target.nodeId;
        byTarget.set(machineSignInTargetKey(target), { ...target, computerName });
      }
    } catch {
      // Unreadable auth store must never break quota target discovery.
    }
  }

  return [...byTarget.values()];
}

export async function refreshMachineQuota(params: {
  harness: string;
  nodeId: string;
  /** The sign-in's own home on the computer: its read runs with that home's environment. */
  home?: string;
  storeId?: string;
  computerName?: string;
  force?: boolean;
  /** Ignore prior connection's unsupported/error backoff when Sidekick just reconnected. */
  onConnect?: boolean;
  deps?: MachineQuotaRunnerDeps;
}): Promise<{ refreshed: boolean; throttled: boolean; entry: MachineQuotaCacheEntry }> {
  const deps = params.deps ?? monitorState?.deps;
  const now = (deps?.now ?? Date.now)();
  const harness = params.harness.trim().toLowerCase();
  const nodeId = params.nodeId.trim();
  const home = params.home || undefined;
  const target = targetOf(nodeId, home);

  // Safety boundary (D-1215): never read the operator's shared desktop sign-in store.
  if (params.storeId?.trim().toLowerCase() === "desktop") {
    return {
      refreshed: false,
      throttled: false,
      entry: {
        status: "not_reported",
        reason: "command_failed",
        observedAt: now,
        nextRefreshAt: now + MACHINE_QUOTA_ERROR_BACKOFF_MS,
        groups: [],
      },
    };
  }

  if (!deps) {
    const entry = recordFailureEntry({ harness, nodeId, home, reason: "offline", now });
    return { refreshed: false, throttled: false, entry };
  }

  const definition = (deps.definitionOf ?? harnessDefinitionOf)(harness);
  const node = deps.getNode(nodeId);

  if (!definition?.usage) {
    const entry = recordFailureEntry({ harness, nodeId, home, reason: "unsupported_version", now });
    return { refreshed: false, throttled: false, entry };
  }

  const connectionId = node?.connId;
  const computerName =
    params.computerName?.trim() || (node ? resolveShownDeviceName(node)?.trim() : undefined) || nodeId;

  if (!node || !isNodeEligibleForStream(node)) {
    // A connected computer Arc may not run the command on (no full access, no process streams) is not offline.
    const reason = node ? "not_read_yet" : "offline";
    const entry = recordFailureEntry({ harness, nodeId, home, reason, now });
    return { refreshed: false, throttled: false, entry };
  }

  const cached = getCachedMachineQuotaEntry(harness, target);
  const connectionChanged = Boolean(connectionId && cached?.connectionId && cached.connectionId !== connectionId);

  // An entry that only says no read could run (the computer was away, or Arc could not run commands on it) holds
  // nothing back: the sweep at gateway start records one before the computers have reconnected.
  const readHasRun = cached?.reason !== "offline" && cached?.reason !== "not_read_yet";
  if (cached && readHasRun) {
    // Always enforce the 60-second floor per `(harness, nodeId, home)` — including on forced refresh and reconnect
    // storms — so no caller or flapping Sidekick link can spam `agy usage --json`.
    const floorUntil = cached.observedAt + MACHINE_QUOTA_ON_DEMAND_FLOOR_MS;
    if (params.force || params.onConnect) {
      if (now < floorUntil) {
        return { refreshed: false, throttled: true, entry: cached };
      }
    } else if (!connectionChanged && now < cached.nextRefreshAt) {
      return { refreshed: false, throttled: false, entry: cached };
    }
  }

  const key = flightKey(harness, target);
  const existingFlight = inFlight.get(key);
  if (existingFlight) {
    const entry = await existingFlight;
    return { refreshed: true, throttled: false, entry };
  }

  const run = (async (): Promise<MachineQuotaCacheEntry> => {
    const startedNow = (deps.now ?? Date.now)();
    const place = sidekickPlace({ name: computerName, nodeId }, deps.computer);
    let cliPath: string | undefined;
    try {
      cliPath = await place.findCli(definition);
    } catch (error) {
      const reason = classifySpawnOrFindFailure(error);
      log.debug(`evt=machine-quota-find-failed harness=${harness} node=${nodeId}${homeLog(home)} reason=${reason}`);
      return recordFailureEntry({ harness, nodeId, home, reason, now: startedNow, connectionId });
    }
    if (!cliPath) {
      log.debug(`evt=machine-quota-not-installed harness=${harness} node=${nodeId}${homeLog(home)}`);
      return recordFailureEntry({ harness, nodeId, home, reason: "not_installed", now: startedNow, connectionId });
    }

    // On Windows always pass the dedicated file-store env (never touch the shared desktop app store, D-1215). A home of
    // its own is POSIX only: on Windows it is never read, so no read can land in the account's own store.
    if (home && place.facts.os === "windows") {
      log.debug(`evt=machine-quota-home-on-windows harness=${harness} node=${nodeId}${homeLog(home)}`);
      return recordFailureEntry({ harness, nodeId, home, reason: "command_failed", now: startedNow, connectionId });
    }
    // The harness's flags for every start (`spawnEnv`, agy's auto-update off) first, then this read's own.
    let env: Readonly<Record<string, string>>;
    try {
      env = {
        ...definition.spawnEnv,
        ...(home
          ? signInHomeEnv({ accountHome: await place.home(), home }, place.paths)
          : place.facts.os === "windows"
            ? definition.usage!.windowsEnv
            : undefined),
      };
    } catch {
      // Without the account's home the read would run in the wrong one: it is not run.
      return recordFailureEntry({ harness, nodeId, home, reason: "command_failed", now: startedNow, connectionId });
    }
    try {
      const result = await place.run(
        { argv: [cliPath, ...definition.usage!.args] },
        {
          maxAnswerBytes: COMMAND_MAX_ANSWER_BYTES,
          timeoutMs: deps.timeoutMs ?? COMMAND_TIMEOUT_MS,
          ...(Object.keys(env).length > 0 ? { env } : {}),
        },
      );
      const finishedNow = (deps.now ?? Date.now)();
      if (result.code !== 0) {
        const reason = classifyCommandFailure(result.code, result.answer, result.stderr);
        log.debug(
          `evt=machine-quota-cmd-failed harness=${harness} node=${nodeId}${homeLog(home)} exit=${result.code ?? "null"} reason=${reason}`,
        );
        return recordFailureEntry({ harness, nodeId, home, reason, now: finishedNow, connectionId });
      }
      const parseOutput = deps.parseOutput ?? ((h, stdout) => harnessSignIn(h)?.parseUsageOutput?.(stdout));
      const groups = parseOutput(harness, result.answer);
      if (!groups || groups.length === 0) {
        log.debug(`evt=machine-quota-parse-empty harness=${harness} node=${nodeId}${homeLog(home)}`);
        return recordFailureEntry({
          harness,
          nodeId,
          home,
          reason: "unsupported_version",
          now: finishedNow,
          connectionId,
        });
      }
      const entry: MachineQuotaCacheEntry = {
        status: "ok",
        observedAt: finishedNow,
        readAt: finishedNow,
        nextRefreshAt: startedNow + MACHINE_QUOTA_POLL_INTERVAL_MS - MACHINE_QUOTA_POLL_LEAD_MS,
        ...(connectionId ? { connectionId } : {}),
        groups,
      };
      setCachedMachineQuotaEntry(harness, target, entry);
      log.info(`evt=machine-quota-read harness=${harness} node=${nodeId}${homeLog(home)} groups=${groups.length}`);
      return entry;
    } catch (error) {
      const finishedNow = (deps.now ?? Date.now)();
      const reason = classifySpawnOrFindFailure(error);
      log.debug(`evt=machine-quota-run-error harness=${harness} node=${nodeId}${homeLog(home)} reason=${reason}`);
      return recordFailureEntry({ harness, nodeId, home, reason, now: finishedNow, connectionId });
    }
  })();

  inFlight.set(key, run);
  try {
    const entry = await run;
    return { refreshed: true, throttled: false, entry };
  } finally {
    if (inFlight.get(key) === run) {
      inFlight.delete(key);
    }
  }
}

export async function refreshHarnessMachineQuotas(params: {
  harness: string;
  nodeId?: string;
  storeId?: string;
  force?: boolean;
  onConnect?: boolean;
  deps?: MachineQuotaRunnerDeps;
}): Promise<{ refreshedNodeIds: string[]; throttledNodeIds: string[] }> {
  const deps = params.deps ?? monitorState?.deps;
  if (!deps) {
    return { refreshedNodeIds: [], throttledNodeIds: [] };
  }
  const harness = params.harness.trim().toLowerCase();
  const eligible = listEligibleQuotaTargets(harness, deps);
  const requestedNodeId = params.nodeId?.trim();
  const targets = requestedNodeId ? eligible.filter((t) => t.nodeId === requestedNodeId) : eligible;

  const refreshedNodeIds: string[] = [];
  const throttledNodeIds: string[] = [];

  await Promise.all(
    targets.map(async (target) => {
      const outcome = await refreshMachineQuota({
        harness,
        nodeId: target.nodeId,
        ...(target.home ? { home: target.home } : {}),
        ...(params.storeId ? { storeId: params.storeId } : {}),
        computerName: target.computerName,
        force: params.force,
        onConnect: params.onConnect,
        deps,
      });
      if (outcome.refreshed) {
        refreshedNodeIds.push(target.nodeId);
      } else if (outcome.throttled) {
        throttledNodeIds.push(target.nodeId);
      }
    }),
  );

  return { refreshedNodeIds, throttledNodeIds };
}

/**
 * Refreshes cached quotas for every harness whose canon definition declares a read-only `usage` command.
 * Bounded by `timeoutMs` so callers like `usage.status({ force: true })` never block on a slow remote node.
 */
export async function refreshAllOwnSignInMachineQuotas(
  params: {
    force?: boolean;
    timeoutMs?: number;
    deps?: MachineQuotaRunnerDeps;
  } = {},
): Promise<void> {
  const deps = params.deps ?? monitorState?.deps;
  if (!deps) {
    return;
  }
  const definitionOf = deps.definitionOf ?? harnessDefinitionOf;
  const harnesses = HARNESS_IDS.filter((id) => Boolean(definitionOf(id)?.usage));
  if (harnesses.length === 0) {
    return;
  }
  const work = Promise.all(
    harnesses.map((harness) =>
      refreshHarnessMachineQuotas({ harness, force: params.force, deps }).catch(() => undefined),
    ),
  ).then(() => undefined);

  if (typeof params.timeoutMs === "number" && params.timeoutMs > 0) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        work,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, params.timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
    return;
  }
  await work;
}

/**
 * Called when a Sidekick node registers a live connection. Refreshes quota immediately (async, fire-and-forget)
 * for any harness with a `usage` command that targets this computer.
 */
export function notifyMachineQuotaNodeConnected(nodeId: string): void {
  const deps = monitorState?.deps;
  if (!deps) {
    return;
  }
  const node = deps.getNode(nodeId);
  if (!isNodeEligibleForStream(node)) {
    return;
  }
  const definitionOf = deps.definitionOf ?? harnessDefinitionOf;
  for (const harness of HARNESS_IDS) {
    if (!definitionOf(harness)?.usage) {
      continue;
    }
    // Every sign-in on that computer: its account's own home and each home of its own there.
    for (const match of listEligibleQuotaTargets(harness, deps).filter((t) => t.nodeId === nodeId)) {
      void refreshMachineQuota({
        harness,
        nodeId,
        ...(match.home ? { home: match.home } : {}),
        computerName: match.computerName,
        onConnect: true,
        deps,
      }).catch(() => undefined);
    }
  }
}

/**
 * Called at most once per outage window when a machine-held sign-in hits a limit error (D-1215).
 * Triggers one non-blocking quota refresh on that computer, still bounded by the 60s on-demand floor
 * and single-flight dedup (never per turn).
 */
export function notifyMachineQuotaLimitError(params: {
  provider: string;
  nodeId: string;
  /** The sign-in's own home on the computer; none for the account's own home. */
  home?: string;
  deps?: MachineQuotaRunnerDeps;
}): void {
  const deps = params.deps ?? monitorState?.deps;
  if (!deps) {
    return;
  }
  const targetProvider = params.provider.trim().toLowerCase();
  const nodeId = params.nodeId.trim();
  if (!targetProvider || !nodeId) {
    return;
  }
  const definitionOf = deps.definitionOf ?? harnessDefinitionOf;
  for (const harness of HARNESS_IDS) {
    const provider = ownSignInProviderOf(harness)?.trim().toLowerCase();
    if (provider !== targetProvider || !definitionOf(harness)?.usage) {
      continue;
    }
    void refreshMachineQuota({
      harness,
      nodeId,
      ...(params.home ? { home: params.home } : {}),
      force: true,
      deps,
    }).catch(() => undefined);
  }
}

/**
 * Whether the sign-in's quota is used up now, for a limit only a turn's text told of. Reads it on that computer, within
 * the 60 s floor: when throttled, a cached read that already shows spent still answers `spent`, while one with quota
 * left answers `unread` so mid-turn exhaustion keeps the short rest instead of dropping it; a failed read or an older
 * figure kept for display is `unread`. The group is the one the harness's own models use.
 */
export async function machineQuotaSpent(
  target: MachineQuotaSpentTarget,
  deps?: MachineQuotaRunnerDeps,
): Promise<MachineQuotaSpent> {
  const provider = target.provider.trim().toLowerCase();
  const harness = HARNESS_IDS.find((id) => ownSignInProviderOf(id)?.trim().toLowerCase() === provider);
  if (!harness) {
    return { state: "unread" };
  }
  const { throttled, entry } = await refreshMachineQuota({
    harness,
    nodeId: target.nodeId,
    ...(target.home ? { home: target.home } : {}),
    force: true,
    ...(deps ? { deps } : {}),
  });
  const now = ((deps ?? monitorState?.deps)?.now ?? Date.now)();
  if (entry.status !== "ok" || entry.readAt === undefined || now - entry.readAt > MACHINE_QUOTA_ON_DEMAND_FLOOR_MS) {
    return { state: "unread" };
  }
  const selectGroup = harnessSignIn(harness)?.quotaGroupForModel;
  const group = selectGroup ? selectGroup(undefined, entry.groups) : entry.groups[0];
  if (!group) {
    return { state: "unread" };
  }
  const spent = group.buckets.filter(
    (bucket) =>
      bucket.remainingPercent <= QUOTA_SPENT_PERCENT && (bucket.resetAt === undefined || bucket.resetAt > now),
  );
  if (spent.length === 0) {
    return throttled ? { state: "unread" } : { state: "left" };
  }
  const resetAt = Math.max(...spent.map((bucket) => bucket.resetAt ?? 0));
  return { state: "spent", ...(resetAt > 0 ? { resetAt } : {}) };
}

export function createMachineQuotaRunnerDeps(
  nodeRegistry: Pick<NodeRegistry, "invoke" | "get" | "listConnected"> & Partial<Pick<NodeRegistry, "waitForNode">>,
): MachineQuotaRunnerDeps {
  return {
    computer: harnessComputerDeps(nodeRegistry),
    getNode: (nodeId) => nodeRegistry.get(nodeId),
    listConnectedNodes: () => nodeRegistry.listConnected(),
  };
}

/**
 * Starts the gateway's background machine-quota poller (every 5 min, unref'd) and binds the live `NodeRegistry`
 * so on-demand RPC refreshes and Sidekick-connect refreshes run over Sidekick process streams.
 */
export function startMachineQuotaMonitor(params: {
  nodeRegistry: Pick<NodeRegistry, "invoke" | "get" | "listConnected"> & Partial<Pick<NodeRegistry, "waitForNode">>;
  pollIntervalMs?: number;
}): () => void {
  stopMachineQuotaMonitor();
  const deps = createMachineQuotaRunnerDeps(params.nodeRegistry);
  const pollMs = params.pollIntervalMs ?? MACHINE_QUOTA_POLL_INTERVAL_MS;
  const timer = setInterval(() => {
    void refreshAllOwnSignInMachineQuotas({ force: false, deps }).catch(() => undefined);
  }, pollMs);
  timer.unref?.();
  const unsubscribeLimitListener = registerMachineQuotaExhaustedListener(({ provider, nodeId, home }) => {
    notifyMachineQuotaLimitError({ provider, nodeId, ...(home ? { home } : {}), deps });
  });
  const unbindSpentRead = bindMachineQuotaSpentRead(async (target) => await machineQuotaSpent(target));
  monitorState = { deps, timer, unsubscribeLimitListener, unbindSpentRead };
  // Kick off one non-blocking sweep for already-connected nodes at startup.
  void refreshAllOwnSignInMachineQuotas({ force: false, deps }).catch(() => undefined);
  return () => stopMachineQuotaMonitor();
}

export function stopMachineQuotaMonitor(): void {
  if (monitorState) {
    clearInterval(monitorState.timer);
    monitorState.unsubscribeLimitListener();
    monitorState.unbindSpentRead();
    monitorState = undefined;
  }
}

export function resetMachineQuotaRunnerForTests(): void {
  stopMachineQuotaMonitor();
  inFlight.clear();
}
