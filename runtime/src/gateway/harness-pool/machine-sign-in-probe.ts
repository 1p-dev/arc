import { sidekickPlace } from "../../acp/harness-client/place/sidekick-place.js";
import { signInHomeEnv } from "../../acp/harness-client/place/sign-in-home-env.js";
import type { HarnessPlace } from "../../acp/harness-client/place/types.js";
import { listAgentHarnesses, type AgentHarnessRow } from "../../agents/agent-harness/store.js";
import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { seenEmailOf, storedSignInHomes } from "../../agents/auth-profiles/machine-sign-in-credential.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { machineSignInAccountOf, recordMachineSignIn } from "../../agents/harnesses/machine-sign-in-account.js";
import { authProfileDisplayName } from "../../canon/account-name.js";
import {
  harnessDefinitionOf,
  ownSignInProviderOf,
  type HarnessDefinition,
  type HarnessMachineSignInStoreId,
  type HarnessMachineSignInStoreKind,
  type HarnessMachineSignInStoreSpec,
} from "../../canon/harnesses/index.js";
import {
  GOOGLE_ANTIGRAVITY_PROVIDER,
  MACHINE_SIGN_IN_METADATA,
  machineSignInProfileId,
} from "../../canon/machine-sign-in.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { platformOf } from "../../machines/platform.js";
import { listMachines } from "../../machines/store.js";
import type { MachineRecord } from "../../machines/types.js";
import type { NodeListNode } from "../../shared/node-list-types.js";
import { harnessComputerDeps } from "../harness-computer-deps.js";
import type { NodeRegistry } from "../node-registry.js";
import { getMachineLimitHits } from "./machine-sessions.js";
import { signInHomeStore } from "./sign-in-home-store.js";
import { bindSignInIdentityRecheck } from "./sign-in-identity-recheck.js";

const log = createSubsystemLogger("gateway/harness-sign-ins");

/** Freshness window for cached `agy login --status` probes (never per turn). */
export const SIGN_IN_PROBE_TTL_MS = 5 * 60_000;
/** Minimum interval between explicit on-demand probes per `(harness, nodeId, storeId)`. */
export const SIGN_IN_REFRESH_FLOOR_MS = 60_000;
const SIGN_IN_PROBE_TIMEOUT_MS = 15_000;
const SIGN_IN_PROBE_MAX_BYTES = 16 * 1024;
const EMAIL_PATTERN = /\b([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/u;
const PLAN_LINE_PATTERN = /^\s*(?:plan|tier|subscription)\s*[:=-]\s*(.+?)\s*$/im;

export type MachineSignInProbeStatus = "ok" | "offline" | "not_installed" | "error" | "not_checked";

export type HarnessMachineSignInEntry = {
  id: string;
  storeId: HarnessMachineSignInStoreId;
  harness: string;
  machine: string;
  nodeId: string;
  /** The home of its own on the computer this store is; absent for the account's own stores. */
  home?: string;
  storeKind: HarnessMachineSignInStoreKind;
  isolated: boolean;
  reauthAllowed: boolean;
  label: string;
  /** Auth profile id for this sign-in (`<provider>:<nodeId>` or `<provider>:<nodeId>~<home>`) on Arc-managed stores. */
  profileId?: string;
  /** Operator-defined name (`metadata.displayName` on the machine sign-in account). */
  customName?: string;
  signedIn: boolean;
  email: string | null;
  plan?: string;
  checkedAt?: number;
  probeStatus: MachineSignInProbeStatus;
  probeError?: string;
  reauthInProgress?: boolean;
  agentIds: string[];
  limitHitsToday: number;
  lastLimitHitAt?: number;
};

export type HarnessSignInsListResult = {
  now: number;
  harness: string;
  signIns: HarnessMachineSignInEntry[];
};

export type ParsedLoginStatus = {
  signedIn: boolean;
  email: string | null;
  plan?: string;
  probeStatus: MachineSignInProbeStatus;
  probeError?: string;
};

type CachedSignInProbe = {
  signedIn: boolean;
  email: string | null;
  plan?: string;
  checkedAt: number;
  nextRefreshAt: number;
  probeStatus: MachineSignInProbeStatus;
  probeError?: string;
  connectionId?: string;
};

const probeCache = new Map<string, CachedSignInProbe>();
const inflightProbes = new Map<string, Promise<CachedSignInProbe>>();

function cacheKey(harness: string, nodeId: string, storeId: string): string {
  return `${harness.trim().toLowerCase()}:${nodeId.trim()}:${storeId.trim().toLowerCase()}`;
}

export function clearSignInProbeCache(harness?: string, nodeId?: string, storeId?: string): void {
  if (!harness && !nodeId && !storeId) {
    probeCache.clear();
    inflightProbes.clear();
    return;
  }
  if (harness && nodeId && storeId) {
    probeCache.delete(cacheKey(harness, nodeId, storeId));
    return;
  }
  const prefix = `${(harness ?? "").trim().toLowerCase()}:${(nodeId ?? "").trim()}`;
  for (const key of probeCache.keys()) {
    if (key.startsWith(prefix)) {
      probeCache.delete(key);
    }
  }
}

function sanitizeShortText(raw: unknown, maxChars: number): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const single = raw.replace(/[\r\n\t]+/gu, " ").trim();
  if (!single) {
    return undefined;
  }
  return single.length > maxChars ? single.slice(0, maxChars).trim() : single;
}

function sanitizeEmail(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length > 254) {
    return null;
  }
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(trimmed) ? trimmed : null;
}

/**
 * Pure parser for `agy login --status` output (JSON or plain text).
 * Never extracts, logs, or returns tokens or credentials — only signed-in state,
 * email address, and optional plan label.
 */
export function parseAgyLoginStatus(result: {
  code: number | null;
  answer: string;
  stderr?: string;
}): ParsedLoginStatus {
  const combined = `${result.answer}\n${result.stderr ?? ""}`.trim();

  // Attempt structured JSON parse first if stdout looks like JSON.
  const trimmedAnswer = result.answer.trim();
  if (trimmedAnswer.startsWith("{") && trimmedAnswer.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmedAnswer) as Record<string, unknown>;
      const data =
        typeof parsed.data === "object" && parsed.data !== null ? (parsed.data as Record<string, unknown>) : parsed;
      const user =
        typeof data.user === "object" && data.user !== null ? (data.user as Record<string, unknown>) : undefined;
      const email =
        sanitizeEmail(data.email) ??
        sanitizeEmail(data.account) ??
        sanitizeEmail(user?.email) ??
        sanitizeEmail(parsed.email);
      const plan = sanitizeShortText(data.plan ?? data.planName ?? data.tier ?? parsed.plan, 80) ?? undefined;
      const explicitSignedIn =
        typeof data.signedIn === "boolean"
          ? data.signedIn
          : typeof data.authenticated === "boolean"
            ? data.authenticated
            : typeof data.loggedIn === "boolean"
              ? data.loggedIn
              : undefined;
      const signedIn = explicitSignedIn ?? result.code === 0;
      return {
        signedIn,
        email: signedIn ? email : null,
        ...(plan ? { plan } : {}),
        probeStatus: "ok",
      };
    } catch {
      // Fall through to plain-text parsing.
    }
  }

  const lower = combined.toLowerCase();
  const explicitlySignedOut =
    /\b(?:not\s+(?:signed|logged)\s+in|signed\s+out|logged\s+out|unauthenticated|no\s+active\s+(?:account|sign-in|login))\b/u.test(
      lower,
    );

  if (result.code === 0 && !explicitlySignedOut) {
    const emailMatch = EMAIL_PATTERN.exec(result.answer) ?? EMAIL_PATTERN.exec(combined);
    const email = emailMatch ? sanitizeEmail(emailMatch[1]) : null;
    const planMatch = PLAN_LINE_PATTERN.exec(result.answer);
    const plan = planMatch ? sanitizeShortText(planMatch[1], 80) : undefined;
    return {
      signedIn: true,
      email,
      ...(plan ? { plan } : {}),
      probeStatus: "ok",
    };
  }

  // `agy login --status` exits 1 when signed out (per `agy login --help`).
  if (result.code === 1 || explicitlySignedOut) {
    return {
      signedIn: false,
      email: null,
      probeStatus: "ok",
    };
  }

  return {
    signedIn: false,
    email: null,
    probeStatus: "error",
    probeError: result.code !== null ? `status probe exited with code ${result.code}` : "status probe failed",
  };
}

/** Resolve the canonical sign-in store specs for a harness on a computer platform. */
export function signInStoresForPlatform(
  definition: HarnessDefinition,
  platform: string | undefined,
): readonly HarnessMachineSignInStoreSpec[] {
  const probe = definition.signInProbe;
  if (!probe) {
    return [];
  }
  return platformOf(platform) === "windows" ? probe.stores.windows : probe.stores.posix;
}

export type MachineSignInProbeDeps = {
  now?: () => number;
  listMachines?: () => MachineRecord[];
  listHarnesses?: () => AgentHarnessRow[];
  listNodes?: () => Promise<NodeListNode[]> | NodeListNode[];
  store?: () => AuthProfileStore | undefined;
  nodeRegistry?: Pick<NodeRegistry, "invoke" | "get">;
  placeFor?: (computer: {
    name: string;
    nodeId: string;
  }) => Pick<HarnessPlace, "findCli" | "run" | "facts"> & Partial<Pick<HarnessPlace, "home" | "paths">>;
  isReauthInProgress?: (harness: string, nodeId: string, storeId: string) => boolean;
  /** Where a home's probe that answered signed in records its account, if missing; tests give their own. */
  recordProbedHome?: typeof recordMachineSignIn;
};

async function runStoreProbe(params: {
  harness: string;
  definition: HarnessDefinition;
  machineName: string;
  nodeId: string;
  /** The home of its own this store is; its probe runs with that home's environment. */
  home?: string;
  store: HarnessMachineSignInStoreSpec;
  connectionId?: string;
  now: number;
  deps: MachineSignInProbeDeps;
}): Promise<CachedSignInProbe> {
  const { harness, definition, machineName, nodeId, home, store, connectionId, now, deps } = params;
  const key = cacheKey(harness, nodeId, store.storeId);
  const existing = inflightProbes.get(key);
  if (existing) {
    return await existing;
  }

  const work = (async (): Promise<CachedSignInProbe> => {
    const probeSpec = definition.signInProbe;
    if (!probeSpec) {
      return {
        signedIn: false,
        email: null,
        checkedAt: now,
        nextRefreshAt: now + SIGN_IN_PROBE_TTL_MS,
        probeStatus: "error",
        probeError: "harness defines no sign-in probe",
        connectionId,
      };
    }

    const place = deps.placeFor
      ? deps.placeFor({ name: machineName, nodeId })
      : deps.nodeRegistry
        ? sidekickPlace({ name: machineName, nodeId }, harnessComputerDeps(deps.nodeRegistry))
        : undefined;

    if (!place) {
      return {
        signedIn: false,
        email: null,
        checkedAt: now,
        nextRefreshAt: now + SIGN_IN_REFRESH_FLOOR_MS,
        probeStatus: "offline",
        connectionId,
      };
    }

    let cliPath: string | undefined;
    try {
      cliPath = await place.findCli(definition);
    } catch (err) {
      log.warn(
        `evt=sign-in-probe-find-cli-failed harness=${harness} machine=${machineName} store=${store.storeId} err=${String(err)}`,
      );
      const entry: CachedSignInProbe = {
        signedIn: false,
        email: null,
        checkedAt: now,
        nextRefreshAt: now + SIGN_IN_PROBE_TTL_MS,
        probeStatus: "error",
        probeError: "failed to locate CLI on computer",
        connectionId,
      };
      probeCache.set(key, entry);
      return entry;
    }

    if (!cliPath) {
      const entry: CachedSignInProbe = {
        signedIn: false,
        email: null,
        checkedAt: now,
        nextRefreshAt: now + SIGN_IN_PROBE_TTL_MS,
        probeStatus: "not_installed",
        connectionId,
      };
      probeCache.set(key, entry);
      return entry;
    }

    // The harness's flags for every start (`spawnEnv`, agy's auto-update off) first, then the store's own.
    let env: Readonly<Record<string, string>> = { ...definition.spawnEnv, ...store.env };
    if (home) {
      // Never in the account's own store by mistake: without that account's home, nothing runs.
      if (place.facts.os === "windows" || !place.home || !place.paths) {
        const entry: CachedSignInProbe = {
          signedIn: false,
          email: null,
          checkedAt: now,
          nextRefreshAt: now + SIGN_IN_PROBE_TTL_MS,
          probeStatus: "error",
          probeError: "sign-in homes are not supported on this computer",
          connectionId,
        };
        probeCache.set(key, entry);
        return entry;
      }
      try {
        env = { ...env, ...signInHomeEnv({ accountHome: await place.home(), home }, place.paths) };
      } catch (err) {
        log.warn(
          `evt=sign-in-probe-home-unread harness=${harness} machine=${machineName} store=${store.storeId} err=${String(err)}`,
        );
        const entry: CachedSignInProbe = {
          signedIn: false,
          email: null,
          checkedAt: now,
          nextRefreshAt: now + SIGN_IN_REFRESH_FLOOR_MS,
          probeStatus: "error",
          probeError: "the account's home on the computer could not be read",
          connectionId,
        };
        probeCache.set(key, entry);
        return entry;
      }
    }

    try {
      const res = await place.run(
        { argv: [cliPath, ...probeSpec.statusArgs] },
        {
          env,
          maxAnswerBytes: SIGN_IN_PROBE_MAX_BYTES,
          timeoutMs: SIGN_IN_PROBE_TIMEOUT_MS,
        },
      );
      const parsed = parseAgyLoginStatus(res);
      const entry: CachedSignInProbe = {
        ...parsed,
        checkedAt: now,
        nextRefreshAt: now + SIGN_IN_REFRESH_FLOOR_MS,
        connectionId,
      };
      probeCache.set(key, entry);
      // When it is recorded, not when the read began: a chat may have started meanwhile.
      const recordedAt = (deps.now ?? Date.now)();
      const provider = ownSignInProviderOf(harness);
      // A home seen signed in gets its account if it has none, so it is not refused as "agent use off" for want of
      // it. The account's own coder store (never the desktop app's) keeps the email it showed on an existing account
      // (`seenEmail`), which is how two sign-ins of one account are told to share its quota. Never throws.
      if (
        provider &&
        parsed.probeStatus === "ok" &&
        parsed.signedIn &&
        (home !== undefined || (store.reauthAllowed && parsed.email))
      ) {
        await (deps.recordProbedHome ?? recordMachineSignIn)({
          provider,
          nodeId,
          ...(home !== undefined ? { home } : {}),
          computerName: machineName,
          now: recordedAt,
          change: { kind: "probed", begunAt: now, ...(parsed.email ? { email: parsed.email } : {}) },
        });
      } else if (provider && parsed.probeStatus === "ok" && Object.keys(store.env).length > 0) {
        // A store sessions are switched to only while it holds a sign-in (`ownSignInStoreEnv`): the last answer decides
        // when a later check fails, a restart of the gateway included, so an answer that showed none is kept as well.
        await (deps.recordProbedHome ?? recordMachineSignIn)({
          provider,
          nodeId,
          now: recordedAt,
          change: { kind: "probed", begunAt: now, gone: true },
        });
      }
      return entry;
    } catch (err) {
      log.warn(
        `evt=sign-in-probe-failed harness=${harness} machine=${machineName} store=${store.storeId} err=${String(err)}`,
      );
      const entry: CachedSignInProbe = {
        signedIn: false,
        email: null,
        checkedAt: now,
        nextRefreshAt: now + SIGN_IN_REFRESH_FLOOR_MS,
        probeStatus: "error",
        probeError: "sign-in status probe timed out or failed",
        connectionId,
      };
      probeCache.set(key, entry);
      return entry;
    }
  })();

  inflightProbes.set(key, work);
  try {
    return await work;
  } finally {
    inflightProbes.delete(key);
  }
}

type TargetStore = {
  machineName: string;
  nodeId: string;
  /** The home of its own on the computer this store is; absent for the account's own stores. */
  home?: string;
  online: boolean;
  connectionId?: string;
  store: HarnessMachineSignInStoreSpec;
  agentIds: string[];
};

async function resolveTargetStores(
  params: { harness: string; machine?: string },
  deps: MachineSignInProbeDeps,
): Promise<{
  definition: HarnessDefinition | undefined;
  provider: string;
  store: AuthProfileStore | undefined;
  targets: TargetStore[];
}> {
  const harness = params.harness.trim().toLowerCase();
  const definition = harnessDefinitionOf(harness);
  const provider = ownSignInProviderOf(harness) ?? GOOGLE_ANTIGRAVITY_PROVIDER;
  const machineFilter = params.machine?.trim().toLowerCase() || undefined;

  let authStore: AuthProfileStore | undefined;
  try {
    authStore = deps.store ? deps.store() : ensureAuthProfileStore(resolvePlayerOneCodingAgentDir());
  } catch {
    authStore = undefined;
  }

  if (!definition?.signInProbe) {
    return { definition, provider, store: authStore, targets: [] };
  }

  let machines: MachineRecord[] = [];
  try {
    machines = (deps.listMachines ?? listMachines)();
  } catch {
    machines = [];
  }

  let harnesses: AgentHarnessRow[] = [];
  try {
    harnesses = (deps.listHarnesses ?? listAgentHarnesses)();
  } catch {
    harnesses = [];
  }

  // The agents in the account's own home, and those in each home of their own, by computer.
  const agentsByMachine = new Map<string, string[]>();
  const homesByMachine = new Map<string, Map<string, string[]>>();
  for (const row of harnesses) {
    if (row.harness !== harness || !row.machine) {
      continue;
    }
    const key = row.machine.trim().toLowerCase();
    if (row.signInHome) {
      const homes = homesByMachine.get(key) ?? new Map<string, string[]>();
      homes.set(row.signInHome, [...(homes.get(row.signInHome) ?? []), row.agentId]);
      homesByMachine.set(key, homes);
      continue;
    }
    const list = agentsByMachine.get(key) ?? [];
    list.push(row.agentId);
    agentsByMachine.set(key, list);
  }

  const storedHomes = storedSignInHomes(authStore, provider);
  const nodes = deps.listNodes ? await Promise.resolve(deps.listNodes()).catch((): NodeListNode[] => []) : [];
  const nodesById = new Map(nodes.map((node) => [node.nodeId, node]));

  const targets: TargetStore[] = [];
  for (const machine of machines) {
    if (machine.kind !== "sidekick") {
      continue;
    }
    const machineKey = machine.name.trim().toLowerCase();
    if (machineFilter && machineKey !== machineFilter) {
      continue;
    }
    const assignedAgents = agentsByMachine.get(machineKey) ?? [];
    const homes = new Map(homesByMachine.get(machineKey) ?? []);
    // A home the store keeps an account for is read with no agent on it: it is maintained on its own.
    // Sign-in homes are POSIX only: a Windows computer never gets one read from its account alone.
    const posix =
      platformOf(deps.nodeRegistry?.get?.(machine.nodeId)?.platform ?? nodesById.get(machine.nodeId)?.platform) !==
      "windows";
    for (const stored of posix ? storedHomes : []) {
      if (stored.nodeId === machine.nodeId && !homes.has(stored.home)) {
        homes.set(stored.home, []);
      }
    }
    const storedAccount = authStore
      ? machineSignInAccountOf(authStore, { nodeId: machine.nodeId }, provider)
      : undefined;
    const node = nodesById.get(machine.nodeId);
    const liveNode = deps.nodeRegistry?.get?.(machine.nodeId);
    const online = node?.connected === true || Boolean(liveNode);
    const platform = liveNode?.platform ?? node?.platform;
    const connectionId = liveNode?.connId;
    // The account's own stores: only on paired computers relevant to this harness (agents in that home, or an
    // existing sign-in record of it).
    if (machineFilter || assignedAgents.length > 0 || storedAccount) {
      const storeSpecs = signInStoresForPlatform(definition, platform);
      const primaryCoderStoreId = storeSpecs.find((spec) => spec.reauthAllowed)?.storeId;
      for (const storeSpec of storeSpecs) {
        targets.push({
          machineName: machine.name,
          nodeId: machine.nodeId,
          online,
          connectionId,
          store: storeSpec,
          agentIds: storeSpec.storeId === primaryCoderStoreId ? assignedAgents : [],
        });
      }
    }
    // Each home of its own there, an agent's or one the store keeps an account for, with only that home's agents.
    for (const [home, agentIds] of homes) {
      targets.push({
        machineName: machine.name,
        nodeId: machine.nodeId,
        home,
        online,
        connectionId,
        store: signInHomeStore(home),
        agentIds,
      });
    }
  }

  return { definition, provider, store: authStore, targets };
}

function buildEntry(params: {
  harness: string;
  provider: string;
  target: TargetStore;
  cached: CachedSignInProbe | undefined;
  authStore: AuthProfileStore | undefined;
  now: number;
  reauthInProgress: boolean;
}): HarnessMachineSignInEntry {
  const { harness, provider, target, cached, authStore, now, reauthInProgress } = params;
  const { machineName, nodeId, home, online, store, agentIds } = target;
  const storedAccount =
    store.reauthAllowed && authStore
      ? machineSignInAccountOf(authStore, { nodeId, ...(home ? { home } : {}) }, provider)
      : undefined;
  const profileId = store.reauthAllowed ? machineSignInProfileId(nodeId, provider, home) : undefined;
  const customName = authProfileDisplayName(storedAccount);
  const storedPlan = storedAccount?.metadata?.[MACHINE_SIGN_IN_METADATA.plan]?.trim() || undefined;
  const limitHits = getMachineLimitHits(provider, nodeId, store.storeId, now, home);

  if (!online && !cached) {
    return {
      id: `${machineName}:${store.storeId}`,
      storeId: store.storeId,
      harness,
      machine: machineName,
      nodeId,
      ...(home ? { home } : {}),
      storeKind: store.storeKind,
      isolated: store.isolated,
      reauthAllowed: store.reauthAllowed,
      label: store.label,
      ...(profileId ? { profileId } : {}),
      ...(customName ? { customName } : {}),
      signedIn: storedAccount?.status === "signed-in",
      email: storedAccount?.email?.trim() || null,
      ...(storedPlan ? { plan: storedPlan } : {}),
      probeStatus: "offline",
      ...(reauthInProgress ? { reauthInProgress: true } : {}),
      agentIds,
      limitHitsToday: limitHits.limitHitsToday,
      ...(limitHits.lastLimitHitAt !== undefined ? { lastLimitHitAt: limitHits.lastLimitHitAt } : {}),
    };
  }

  const probeStatus: MachineSignInProbeStatus = cached
    ? !online && cached.probeStatus === "ok"
      ? "offline"
      : cached.probeStatus
    : "not_checked";
  const signedIn = cached ? cached.signedIn : storedAccount?.status === "signed-in";
  const email = cached ? cached.email : storedAccount?.email?.trim() || null;
  const plan = cached?.plan ?? storedPlan;

  return {
    id: `${machineName}:${store.storeId}`,
    storeId: store.storeId,
    harness,
    machine: machineName,
    nodeId,
    ...(home ? { home } : {}),
    storeKind: store.storeKind,
    isolated: store.isolated,
    reauthAllowed: store.reauthAllowed,
    label: store.label,
    ...(profileId ? { profileId } : {}),
    ...(customName ? { customName } : {}),
    signedIn,
    email,
    ...(plan ? { plan } : {}),
    ...(cached?.checkedAt !== undefined ? { checkedAt: cached.checkedAt } : {}),
    probeStatus,
    ...(cached?.probeError ? { probeError: cached.probeError } : {}),
    ...(reauthInProgress ? { reauthInProgress: true } : {}),
    agentIds,
    limitHitsToday: limitHits.limitHitsToday,
    ...(limitHits.lastLimitHitAt !== undefined ? { lastLimitHitAt: limitHits.lastLimitHitAt } : {}),
  };
}

/**
 * Fast cached read for `harnesses.signIns.list` (never awaits Sidekick).
 * Kicks off a non-blocking background probe when an online store is cold or stale.
 */
export async function listHarnessMachineSignIns(
  params: { harness?: string; machine?: string } = {},
  deps: MachineSignInProbeDeps = {},
): Promise<HarnessSignInsListResult> {
  const now = (deps.now ?? Date.now)();
  const harness = params.harness?.trim().toLowerCase() || "antigravity";
  const {
    definition,
    provider,
    store: authStore,
    targets,
  } = await resolveTargetStores({ harness, machine: params.machine }, deps);

  const signIns: HarnessMachineSignInEntry[] = [];
  for (const target of targets) {
    const key = cacheKey(harness, target.nodeId, target.store.storeId);
    let cached = probeCache.get(key);
    if (cached && target.connectionId && cached.connectionId && cached.connectionId !== target.connectionId) {
      probeCache.delete(key);
      cached = undefined;
    }
    const stale = !cached || now - cached.checkedAt >= SIGN_IN_PROBE_TTL_MS;
    if (target.online && stale && definition) {
      void runStoreProbe({
        harness,
        definition,
        machineName: target.machineName,
        nodeId: target.nodeId,
        ...(target.home ? { home: target.home } : {}),
        store: target.store,
        connectionId: target.connectionId,
        now,
        deps,
      }).catch(() => undefined);
    }
    signIns.push(
      buildEntry({
        harness,
        provider,
        target,
        cached,
        authStore,
        now,
        reauthInProgress: deps.isReauthInProgress?.(harness, target.nodeId, target.store.storeId) ?? false,
      }),
    );
  }

  return { now, harness, signIns };
}

/**
 * Bounded on-demand probe for `harnesses.signIns.refresh`, respecting the 60 s per-store floor.
 */
export async function refreshHarnessMachineSignIns(
  params: { harness?: string; machine?: string; bypassFloor?: boolean } = {},
  deps: MachineSignInProbeDeps = {},
): Promise<HarnessSignInsListResult> {
  const now = (deps.now ?? Date.now)();
  const harness = params.harness?.trim().toLowerCase() || "antigravity";
  const {
    definition,
    provider,
    store: authStore,
    targets,
  } = await resolveTargetStores({ harness, machine: params.machine }, deps);

  const signIns = await Promise.all(
    targets.map(async (target) => {
      const key = cacheKey(harness, target.nodeId, target.store.storeId);
      let cached = probeCache.get(key);
      if (cached && target.connectionId && cached.connectionId && cached.connectionId !== target.connectionId) {
        probeCache.delete(key);
        cached = undefined;
      }
      const insideFloor = Boolean(cached && !params.bypassFloor && now < cached.nextRefreshAt);
      if (target.online && definition && !insideFloor) {
        cached = await runStoreProbe({
          harness,
          definition,
          machineName: target.machineName,
          nodeId: target.nodeId,
          ...(target.home ? { home: target.home } : {}),
          store: target.store,
          connectionId: target.connectionId,
          now,
          deps,
        });
      }
      return buildEntry({
        harness,
        provider,
        target,
        cached,
        authStore,
        now,
        reauthInProgress: deps.isReauthInProgress?.(harness, target.nodeId, target.store.storeId) ?? false,
      });
    }),
  );

  return { now, harness, signIns };
}

/** The live node registry `harness_setup`'s probe of a home runs through, bound at gateway start; none in tests. */
let boundNodeRegistry: Pick<NodeRegistry, "invoke" | "get"> | undefined;

/** Binds the gateway's live node registry for `probeSignInHome`, and answers its unbinding. */
export function bindSignInProbeNodeRegistry(registry: Pick<NodeRegistry, "invoke" | "get">): () => void {
  boundNodeRegistry = registry;
  // A start's identity recheck after a restore reads through this registry, bound in its own slot so the start path
  // never imports this module.
  const recheck = async (target: Parameters<typeof recheckSignInIdentity>[0]) => await recheckSignInIdentity(target);
  const unbindRecheck = bindSignInIdentityRecheck(recheck);
  return () => {
    unbindRecheck();
    if (boundNodeRegistry === registry) {
      boundNodeRegistry = undefined;
    }
  };
}

/**
 * The environment a session on a paired computer starts with so it runs on the coders' own sign-in store there, the one
 * the Machines tab reads and signs in (Windows keeps it apart from the desktop app's, by an environment switch). Given
 * only when that store is seen to hold a sign-in, its email shown; otherwise undefined, and the session starts on
 * whatever sign-in the CLI finds by itself. When the store can't be asked just now, its last answer decides
 * (`seenEmail`, unless `signInGone` marks that it showed none since), so one failed check never moves a coder to
 * another account. Asked through the tab's own cache, never of another store. Never throws.
 */
export async function ownSignInStoreEnv(
  params: { definition: HarnessDefinition; machineName: string; nodeId: string; platform: string },
  deps: MachineSignInProbeDeps = {},
): Promise<Readonly<Record<string, string>> | undefined> {
  try {
    const { definition, machineName, nodeId, platform } = params;
    const store = signInStoresForPlatform(definition, platform).find((spec) => spec.reauthAllowed);
    const registry = deps.nodeRegistry ?? boundNodeRegistry;
    if (!store || Object.keys(store.env).length === 0 || (!deps.placeFor && !registry?.get(nodeId))) {
      return undefined;
    }
    const now = (deps.now ?? Date.now)();
    const connectionId = registry?.get(nodeId)?.connId;
    const cached = probeCache.get(cacheKey(definition.id, nodeId, store.storeId));
    // An answer holds as long as the tab's does; a probe that failed is asked again as soon as its floor allows.
    const freshUntil =
      cached?.probeStatus === "ok" ? cached.checkedAt + SIGN_IN_PROBE_TTL_MS : (cached?.nextRefreshAt ?? 0);
    const probe =
      cached && cached.connectionId === connectionId && now < freshUntil
        ? cached
        : await runStoreProbe({
            harness: definition.id,
            definition,
            machineName,
            nodeId,
            store,
            connectionId,
            now,
            deps: { ...deps, ...(registry ? { nodeRegistry: registry } : {}) },
          });
    if (probe.probeStatus === "ok") {
      return probe.signedIn && probe.email ? store.env : undefined;
    }
    const provider = ownSignInProviderOf(definition.id);
    const accounts = deps.store ? deps.store() : ensureAuthProfileStore(resolvePlayerOneCodingAgentDir());
    const account = provider && accounts ? machineSignInAccountOf(accounts, { nodeId }, provider) : undefined;
    const held = seenEmailOf(account) && account?.metadata?.[MACHINE_SIGN_IN_METADATA.signInGone] !== "1";
    return held ? store.env : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What `probeSignInHome` saw: signed in there, with the email the status showed, and when that read began (epoch ms):
 * an answer from the cache is up to a minute old.
 */
export type SignInHomeProbe = { signedIn: boolean; email: string | null; readAt: number };

/**
 * `harness_setup`'s `login --status` probe of one sign-in home on a paired computer, with that home's environment (the
 * same store the Machines tab reads, `home:<name>`), through its cache and 60 s floor. Undefined when it could not be
 * answered: no registry bound, the computer not connected, no CLI, or the probe failed. Never throws.
 */
export async function probeSignInHome(
  params: { harness: string; machineName: string; nodeId: string; home: string },
  deps: MachineSignInProbeDeps = {},
): Promise<SignInHomeProbe | undefined> {
  try {
    const harness = params.harness.trim().toLowerCase();
    const definition = harnessDefinitionOf(harness);
    const registry = deps.nodeRegistry ?? boundNodeRegistry;
    if (!definition?.signInProbe || (!deps.placeFor && !registry?.get(params.nodeId))) {
      return undefined;
    }
    const now = (deps.now ?? Date.now)();
    const store = signInHomeStore(params.home);
    const cached = probeCache.get(cacheKey(harness, params.nodeId, store.storeId));
    const probe =
      cached && cached.probeStatus === "ok" && now < cached.nextRefreshAt
        ? cached
        : await runStoreProbe({
            harness,
            definition,
            machineName: params.machineName,
            nodeId: params.nodeId,
            home: params.home,
            store,
            now,
            deps: { ...deps, ...(registry ? { nodeRegistry: registry } : {}) },
          });
    return probe.probeStatus === "ok"
      ? { signedIn: probe.signedIn, email: probe.email, readAt: probe.checkedAt }
      : undefined;
  } catch {
    return undefined;
  }
}

/** What a start's identity recheck found: the probe answered and its email was recorded, or it could not be read. */
export type SignInIdentityRecheck = "checked" | "unreachable";

/**
 * A start's own identity recheck of one sign-in (after a restore, `identityRecheckDue`): one fresh `login --status`
 * probe of that store on its computer, never from the cache, bounded by the probe's own timeout and single-flight. A
 * probe that saw who is signed in records it (`probed`), which clears the recheck or marks a drift; anything else
 * (offline, no CLI, signed out, timed out, failed) is `unreachable`. Never throws.
 */
export async function recheckSignInIdentity(
  params: { harness: string; machineName: string; nodeId: string; home?: string },
  deps: MachineSignInProbeDeps = {},
): Promise<SignInIdentityRecheck> {
  try {
    const harness = params.harness.trim().toLowerCase();
    const definition = harnessDefinitionOf(harness);
    const registry = deps.nodeRegistry ?? boundNodeRegistry;
    if (!definition?.signInProbe || (!deps.placeFor && !registry?.get(params.nodeId))) {
      return "unreachable";
    }
    const platform = registry?.get(params.nodeId)?.platform;
    const store =
      params.home !== undefined
        ? signInHomeStore(params.home)
        : signInStoresForPlatform(definition, platform).find((spec) => spec.reauthAllowed);
    if (!store) {
      return "unreachable";
    }
    const probe = await runStoreProbe({
      harness,
      definition,
      machineName: params.machineName,
      nodeId: params.nodeId,
      ...(params.home !== undefined ? { home: params.home } : {}),
      store,
      now: (deps.now ?? Date.now)(),
      deps: { ...deps, ...(registry ? { nodeRegistry: registry } : {}) },
    });
    return probe.probeStatus === "ok" && probe.signedIn && probe.email ? "checked" : "unreachable";
  } catch {
    return "unreachable";
  }
}
