import { scopeOf, type HarnessChangeScope } from "../../agents/agent-harness/scope.js";
import { listAgentHarnesses, type AgentHarnessRow } from "../../agents/agent-harness/store.js";
import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { machineSignInAccountOf } from "../../agents/harnesses/machine-sign-in-account.js";
import {
  DEFAULT_ACCOUNT_POOL_ID,
  listAccountPools,
  listAgentPools,
  type AccountPool,
} from "../../agents/routing/pools-store.js";
import { sessionRowPoolInputStored } from "../../agents/routing/session-pool-rule.js";
import { harnessDefinitionOf, ownSignInProviderOf, type HarnessTransportMode } from "../../canon/harnesses/index.js";
import { GOOGLE_ANTIGRAVITY_PROVIDER, MACHINE_SIGN_IN_METADATA } from "../../canon/machine-sign-in.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionAcpMeta, SessionEntry } from "../../config/sessions/types.js";
import { platformOf } from "../../machines/platform.js";
import { listMachineViews, type MachineDeps, type MachineView } from "../../machines/service.js";
import { LOCAL_MACHINE_NAME, machineSeatResource } from "../../machines/types.js";
import { readSessionProjectId, UNREADABLE_PROJECT_ID } from "../../projects/pool-read.js";
import { listProjectIdsByAgentIds, listProjects } from "../../projects/store.js";
import type { Project } from "../../projects/types.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { resolveShownDeviceName } from "../../shared/device-name.js";
import type { NodeListNode } from "../../shared/node-list-types.js";
import { listAgentsForGateway } from "../session-utils.js";
import { loadSessionEntry } from "../session-utils.lookup.js";
import { readOrdinaryAgentHarnessSession } from "./caller.js";
import {
  resolveEffectiveHarnessPool,
  resolveHarnessScopeForSession,
  type EffectiveHarnessPoolDeps,
  type EffectiveHarnessPoolResult,
  type EffectiveHarnessPoolSource,
} from "./effective-pool.js";
import { signInHomeStore } from "./sign-in-home-store.js";

/** Maximum running sessions returned per coder so `harnesses.overview.get` stays strictly bounded. */
export const MAX_RUNNING_SESSIONS_PER_CODER = 25;

export type EffectivePoolSummary = {
  poolId: string | null;
  poolName: string | null;
  source: EffectiveHarnessPoolSource;
  unreadable: boolean;
  sourceProjectId?: string;
  sourceProjectName?: string;
};

export type EffectiveHarnessPoolRpcResult = {
  sessionKey: string;
  harness: string;
  projectId: string | null;
  source: EffectiveHarnessPoolSource;
  poolId: string | null;
  poolName: string | null;
  unreadable: boolean;
};

export type HarnessOverviewProject = {
  id: string;
  name: string;
  defaultPoolId: string | null;
  defaultPoolName: string | null;
  /** The project's saved list: with no default pool, its first one is the project's own pool. Absent: no list. */
  allowedPools?: string[];
};

export type HarnessOverviewMachine = {
  name: string;
  kind: "local" | "sidekick";
  online: boolean;
  displayName?: string;
  nodeId?: string;
};

export type HarnessOverviewRunningSession = {
  sessionKey: string;
  label?: string;
  projectId?: string;
  /** Which project the chat is in could not be read, so neither can the pool that pays for it. */
  projectUnreadable?: true;
  /** With `projectUnreadable`: the chat's own pool, where it pays whatever the project allows. */
  heldPoolId?: string;
  lastActivityAt: number;
};

export type HarnessOverviewMachineSignIn = {
  storeId: string;
  email: string | null;
  plan?: string;
  isolated: boolean;
};

export type HarnessOverviewCoder = {
  agentId: string;
  name: string;
  harnessId: string;
  harnessName: string;
  transportMode: HarnessTransportMode;
  machine: string | null;
  machineKind: "local" | "sidekick" | "ssh";
  machineOnline: boolean;
  mayChange: HarnessChangeScope;
  projects: HarnessOverviewProject[];
  agentPoolId: string | null;
  effectivePool?: EffectivePoolSummary;
  effectivePoolByProject?: Record<string, EffectivePoolSummary>;
  machineSignIn?: HarnessOverviewMachineSignIn | null;
  seat: {
    running: number;
    limit: number | null;
    queued?: number;
    resource?: string;
  };
  runningCount: number;
  runningSessions: HarnessOverviewRunningSession[];
};

export type HarnessOverviewResult = {
  now: number;
  coders: HarnessOverviewCoder[];
  projects: HarnessOverviewProject[];
  /**
   * The projects, or which coders they hold, could not be read: every coder's `projects` is empty without meaning it
   * has none, and its `effectivePool` is the one it has outside them.
   */
  projectsUnreadable?: true;
  availableMachines: HarnessOverviewMachine[];
};

export type HarnessOverviewSessionRow = {
  sessionKey: string;
  entry: SessionEntry;
  acp: SessionAcpMeta;
};

export type HarnessOverviewDeps = {
  cfg?: PlayerOneConfig;
  now?: () => number;
  listHarnesses?: () => AgentHarnessRow[];
  agentDisplayNames?: () => Map<string, string>;
  listProjects?: () => Project[];
  listProjectIdsByAgentIds?: (agentIds: readonly string[]) => Map<string, string[]>;
  listAccountPools?: () => AccountPool[];
  listAgentPools?: () => Record<string, string>;
  listMachineViews?: () => MachineView[];
  listNodes?: () => Promise<NodeListNode[]> | NodeListNode[];
  sessions?: () => Promise<HarnessOverviewSessionRow[]> | HarnessOverviewSessionRow[];
  hasLiveTurn?: (sessionKey: string) => boolean;
  readSessionProjectId?: (sessionKey: string) => string | undefined;
  store?: () => AuthProfileStore | undefined;
  effectivePoolDeps?: EffectiveHarnessPoolDeps;
};

function summarizeEffectivePool(
  resolved: EffectiveHarnessPoolResult,
  poolNamesById: ReadonlyMap<string, string>,
  sourceProject?: { id: string; name: string },
): EffectivePoolSummary {
  // A named pool behind a shut store reads as unreadable here, never as deleted.
  if (resolved.unreadable || (resolved.source !== "legacy" && resolved.storeUnavailable)) {
    return {
      poolId: resolved.poolId ?? null,
      poolName: null,
      source: resolved.source,
      unreadable: true,
    };
  }
  if (resolved.source === "legacy") {
    return {
      poolId: null,
      poolName: null,
      source: "legacy",
      unreadable: false,
    };
  }
  const poolName = resolved.pool.name?.trim() || poolNamesById.get(resolved.poolId) || resolved.poolId;
  return {
    poolId: resolved.poolId,
    poolName,
    source: resolved.source,
    unreadable: false,
    ...(resolved.source === "project" && sourceProject
      ? { sourceProjectId: sourceProject.id, sourceProjectName: sourceProject.name }
      : {}),
  };
}

/** The chat's own pool where no project can set it aside (`session-pool-rule.ts`, rule 1), by the mark its row stores. */
function heldPoolIdOf(entry: SessionEntry): string | undefined {
  const { sessionPoolId, sessionPoolAssignedBy, sessionPoolInheritedFromOperator } = sessionRowPoolInputStored(entry);
  return sessionPoolAssignedBy === "operator" || sessionPoolInheritedFromOperator ? sessionPoolId : undefined;
}

/** A chat's project as an answer names it: none when it could not be read, never the id that stands in for it. */
function shownProjectId(projectId: string | undefined): string | null {
  return projectId && projectId !== UNREADABLE_PROJECT_ID ? projectId : null;
}

/**
 * O(1) read of one chat session's effective harness Account Pool (`T-1214-effective-harness-pool-rpc`).
 * Preserves `resolveEffectiveHarnessPool`'s fail-closed `unreadable` semantics.
 */
export function readEffectiveHarnessPoolForSession(
  params: {
    sessionKey: string;
    harness: string;
    cfg?: PlayerOneConfig;
    store?: AuthProfileStore;
  },
  deps: {
    resolveScope?: typeof resolveHarnessScopeForSession;
    entryOf?: (sessionKey: string) => SessionEntry | undefined;
    effectivePoolDeps?: EffectiveHarnessPoolDeps;
  } = {},
): EffectiveHarnessPoolRpcResult {
  const sessionKey = params.sessionKey.trim();
  const harness = params.harness.trim().toLowerCase();
  const scope = (deps.resolveScope ?? resolveHarnessScopeForSession)({ sessionKey });
  let store = params.store;
  if (!store) {
    try {
      store = ensureAuthProfileStore(resolvePlayerOneCodingAgentDir());
    } catch {
      store = undefined;
    }
  }
  const entry = safeRead<SessionEntry | undefined>(undefined, () =>
    deps.entryOf ? deps.entryOf(sessionKey) : loadSessionEntry(sessionKey).entry,
  );
  const { ordinaryAgentHarnessSession, agentRowUnreadable } = readOrdinaryAgentHarnessSession(sessionKey, entry);
  const resolved = resolveEffectiveHarnessPool(
    {
      harness,
      // The pool that pays for an ordinary agent's harness chat (`pool.ts`).
      ...(ordinaryAgentHarnessSession ? { poolHarness: "arc" } : {}),
      scope: agentRowUnreadable ? { ...scope, agentRowUnreadable } : scope,
      store,
      cfg: params.cfg,
    },
    deps.effectivePoolDeps ?? {},
  );
  // A named pool behind a shut store reads as unreadable here, never as deleted.
  if (resolved.unreadable || (resolved.source !== "legacy" && resolved.storeUnavailable)) {
    return {
      sessionKey,
      harness,
      projectId: shownProjectId(scope?.projectId),
      source: resolved.source,
      poolId: resolved.poolId ?? null,
      poolName: null,
      unreadable: true,
    };
  }
  if (resolved.source === "legacy") {
    return {
      sessionKey,
      harness,
      projectId: shownProjectId(scope?.projectId),
      source: "legacy",
      poolId: null,
      poolName: null,
      unreadable: false,
    };
  }
  return {
    sessionKey,
    harness,
    projectId: shownProjectId(scope?.projectId),
    source: resolved.source,
    poolId: resolved.poolId,
    poolName: resolved.pool.name?.trim() || resolved.poolId,
    unreadable: false,
  };
}

function defaultAgentDisplayNames(cfg?: PlayerOneConfig): Map<string, string> {
  const names = new Map<string, string>();
  if (!cfg) {
    return names;
  }
  try {
    for (const agent of listAgentsForGateway(cfg).agents) {
      const display = agent.name?.trim() || agent.id;
      names.set(agent.id.trim().toLowerCase(), display);
    }
  } catch {
    // Fall back to agentId when gateway agent list is unavailable.
  }
  return names;
}

function safeRead<T>(fallback: T, read: () => T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

/**
 * Single bounded read for the Admin > Harnesses Coders tab (`harnesses.overview.get`).
 * Joins harness agents, `project_links`, effective account pools (and per-project effective pools),
 * live sessions (capped per coder), and machine seats in one call with zero N+1 queries.
 */
export async function readHarnessOverview(
  params: { agentId?: string } = {},
  deps: HarnessOverviewDeps = {},
): Promise<HarnessOverviewResult> {
  const now = (deps.now ?? Date.now)();
  const filterAgentId = params.agentId?.trim().toLowerCase() || undefined;
  const machineDeps: MachineDeps = { now: () => now, sessionLabel: () => undefined };

  const allHarnesses = safeRead<AgentHarnessRow[]>([], () => (deps.listHarnesses ?? listAgentHarnesses)());
  const selectedHarnesses = filterAgentId
    ? allHarnesses.filter((row) => row.agentId.trim().toLowerCase() === filterAgentId)
    : allHarnesses;

  const displayNames = deps.agentDisplayNames ? deps.agentDisplayNames() : defaultAgentDisplayNames(deps.cfg);

  const accountPools = safeRead<AccountPool[]>([], () => (deps.listAccountPools ?? listAccountPools)());
  const poolNamesById = new Map<string, string>([[DEFAULT_ACCOUNT_POOL_ID, "Default Pool"]]);
  for (const pool of accountPools) {
    poolNamesById.set(pool.id, pool.name?.trim() || pool.id);
  }

  const agentPools = safeRead<Record<string, string>>({}, () => (deps.listAgentPools ?? listAgentPools)());

  let projectsUnreadable = false;
  const readProjects = <T>(fallback: T, read: () => T): T => {
    try {
      return read();
    } catch {
      projectsUnreadable = true;
      return fallback;
    }
  };
  const rawProjects = readProjects<Project[]>([], () => (deps.listProjects ?? listProjects)());
  const projects: HarnessOverviewProject[] = rawProjects.map((project) => ({
    id: project.id,
    name: project.name,
    defaultPoolId: project.defaultPoolId ?? null,
    defaultPoolName: project.defaultPoolId ? (poolNamesById.get(project.defaultPoolId) ?? project.defaultPoolId) : null,
    ...(project.allowedPools ? { allowedPools: project.allowedPools } : {}),
  }));
  const projectById = new Map(projects.map((project) => [project.id, project]));

  const projectIdsByAgent = readProjects<Map<string, string[]>>(new Map(), () =>
    (deps.listProjectIdsByAgentIds ?? listProjectIdsByAgentIds)(selectedHarnesses.map((row) => row.agentId)),
  );

  const [nodes, sessionRows] = await Promise.all([
    deps.listNodes ? Promise.resolve(deps.listNodes()).catch((): NodeListNode[] => []) : Promise.resolve([]),
    deps.sessions ? Promise.resolve(deps.sessions()).catch((): HarnessOverviewSessionRow[] => []) : Promise.resolve([]),
  ]);
  const nodesById = new Map(nodes.map((node) => [node.nodeId, node]));

  const machineViews = safeRead<MachineView[]>([], () =>
    deps.listMachineViews ? deps.listMachineViews() : listMachineViews({}, machineDeps),
  );
  const machineViewByName = new Map(machineViews.map((view) => [view.machine.name.trim().toLowerCase(), view]));

  // Map every harness agent to its machine so machine seat/running totals include all coders on each box.
  const machineByAllAgents = new Map<string, string>();
  for (const row of allHarnesses) {
    machineByAllAgents.set(row.agentId.trim().toLowerCase(), row.machine?.trim().toLowerCase() || LOCAL_MACHINE_NAME);
  }

  const hasLiveTurn = deps.hasLiveTurn ?? (() => false);
  const readProjectId = deps.readSessionProjectId ?? readSessionProjectId;

  const liveSessionsByAgent = new Map<string, HarnessOverviewRunningSession[]>();
  const liveSessionKeysByMachine = new Map<string, Set<string>>();

  for (const { sessionKey, entry, acp } of sessionRows) {
    if (!hasLiveTurn(sessionKey)) {
      continue;
    }
    const agentId = parseAgentSessionKey(sessionKey)?.agentId?.trim().toLowerCase();
    if (!agentId) {
      continue;
    }
    const machineName = machineByAllAgents.get(agentId) ?? LOCAL_MACHINE_NAME;
    const machineKeys = liveSessionKeysByMachine.get(machineName) ?? new Set<string>();
    machineKeys.add(sessionKey.trim().toLowerCase());
    liveSessionKeysByMachine.set(machineName, machineKeys);

    const projectId = safeRead<string | undefined>(UNREADABLE_PROJECT_ID, () => readProjectId(sessionKey));
    const heldPoolId = projectId === UNREADABLE_PROJECT_ID ? heldPoolIdOf(entry) : undefined;
    const list = liveSessionsByAgent.get(agentId) ?? [];
    list.push({
      sessionKey,
      ...(entry.label?.trim() ? { label: entry.label.trim() } : {}),
      ...(projectId === UNREADABLE_PROJECT_ID ? { projectUnreadable: true as const } : projectId ? { projectId } : {}),
      ...(heldPoolId ? { heldPoolId } : {}),
      lastActivityAt: acp.lastActivityAt,
    });
    liveSessionsByAgent.set(agentId, list);
  }

  const store = safeRead<AuthProfileStore | undefined>(undefined, () =>
    deps.store ? deps.store() : ensureAuthProfileStore(resolvePlayerOneCodingAgentDir()),
  );

  const coders: HarnessOverviewCoder[] = selectedHarnesses.map((row) => {
    const agentKey = row.agentId.trim().toLowerCase();
    const definition = harnessDefinitionOf(row.harness);
    const transportMode: HarnessTransportMode = definition?.transportMode ?? "endpoint-routed";
    const machineName = row.machine?.trim().toLowerCase() || LOCAL_MACHINE_NAME;
    const machineView = machineViewByName.get(machineName);
    const machineRecord = machineView?.machine;

    let machineKind: "local" | "sidekick" | "ssh" = "local";
    let machineOnline = true;
    let nodeId: string | undefined;
    let node: NodeListNode | undefined;
    if (machineRecord?.kind === "sidekick") {
      machineKind = "sidekick";
      nodeId = machineRecord.nodeId;
      node = nodesById.get(nodeId);
      machineOnline = node?.connected === true;
    } else if (machineRecord?.kind === "ssh") {
      machineKind = "ssh";
      machineOnline = false;
    } else if (machineName !== LOCAL_MACHINE_NAME) {
      machineKind = "sidekick";
      machineOnline = false;
    }

    const linkedIds = projectIdsByAgent.get(row.agentId) ?? [];
    const coderProjects: HarnessOverviewProject[] = linkedIds.flatMap((id) => {
      const found = projectById.get(id);
      return found ? [found] : [];
    });

    const agentPoolId = agentPools[row.agentId] ?? agentPools[agentKey] ?? null;

    let effectivePool: EffectivePoolSummary | undefined;
    let effectivePoolByProject: Record<string, EffectivePoolSummary> | undefined;
    let machineSignIn: HarnessOverviewMachineSignIn | null | undefined;

    if (transportMode === "endpoint-routed") {
      const byProject: Record<string, EffectivePoolSummary> = {};
      for (const proj of coderProjects) {
        const resolved = resolveEffectiveHarnessPool(
          { harness: row.harness, scope: { projectId: proj.id, agentId: row.agentId }, store, cfg: deps.cfg },
          deps.effectivePoolDeps ?? {},
        );
        byProject[proj.id] = summarizeEffectivePool(resolved, poolNamesById, { id: proj.id, name: proj.name });
      }
      effectivePoolByProject = byProject;

      if (coderProjects.length === 1) {
        effectivePool = byProject[coderProjects[0].id];
      } else {
        const resolved = resolveEffectiveHarnessPool(
          { harness: row.harness, scope: { agentId: row.agentId }, store, cfg: deps.cfg },
          deps.effectivePoolDeps ?? {},
        );
        effectivePool = summarizeEffectivePool(resolved, poolNamesById);
      }
    } else {
      const provider = ownSignInProviderOf(row.harness) ?? GOOGLE_ANTIGRAVITY_PROVIDER;
      if (nodeId) {
        const isWindows = platformOf(node?.platform) === "windows";
        // A coder in a sign-in home of its own (POSIX only) is on that home's store and account.
        const home = !isWindows && row.signInHome ? row.signInHome : undefined;
        const storeId = isWindows ? "file" : home ? signInHomeStore(home).storeId : "default";
        const account = store
          ? machineSignInAccountOf(store, { nodeId, ...(home ? { home } : {}) }, provider)
          : undefined;
        const plan = account?.metadata?.[MACHINE_SIGN_IN_METADATA.plan]?.trim() || undefined;
        machineSignIn = {
          storeId,
          email: account?.email?.trim() || null,
          ...(plan ? { plan } : {}),
          isolated: true,
        };
      } else {
        machineSignIn = null;
      }
    }

    // Deduplicated union of held seats on machine:<name> + live ACP sessions on that machine.
    const seatSeen = new Set<string>();
    for (const seat of machineView?.seats ?? []) {
      seatSeen.add(seat.session.trim().toLowerCase());
    }
    for (const key of liveSessionKeysByMachine.get(machineName) ?? []) {
      seatSeen.add(key);
    }

    const coderLiveSessions = (liveSessionsByAgent.get(agentKey) ?? []).toSorted(
      (a, b) => b.lastActivityAt - a.lastActivityAt,
    );

    return {
      agentId: row.agentId,
      name: displayNames.get(agentKey) ?? row.agentId,
      harnessId: row.harness,
      harnessName: definition?.displayName ?? row.harness,
      transportMode,
      machine: row.machine,
      machineKind,
      machineOnline,
      mayChange: scopeOf(row),
      projects: coderProjects,
      agentPoolId,
      ...(effectivePool ? { effectivePool } : {}),
      ...(effectivePoolByProject ? { effectivePoolByProject } : {}),
      ...(machineSignIn !== undefined ? { machineSignIn } : {}),
      seat: {
        running: seatSeen.size,
        limit: null,
        queued: machineView?.queued ?? 0,
        resource: machineSeatResource(machineName),
      },
      runningCount: coderLiveSessions.length,
      runningSessions: coderLiveSessions.slice(0, MAX_RUNNING_SESSIONS_PER_CODER),
    };
  });

  const availableMachines: HarnessOverviewMachine[] = machineViews.flatMap((view): HarnessOverviewMachine[] => {
    if (view.machine.kind === "local") {
      return [{ name: view.machine.name, kind: "local", online: true, displayName: view.machine.name }];
    }
    if (view.machine.kind === "sidekick") {
      const node = nodesById.get(view.machine.nodeId);
      const displayName = node ? resolveShownDeviceName(node)?.trim() || view.machine.name : view.machine.name;
      return [
        {
          name: view.machine.name,
          kind: "sidekick",
          online: node?.connected === true,
          displayName,
          nodeId: view.machine.nodeId,
        },
      ];
    }
    return [];
  });

  return { now, coders, projects, ...(projectsUnreadable ? { projectsUnreadable } : {}), availableMachines };
}
