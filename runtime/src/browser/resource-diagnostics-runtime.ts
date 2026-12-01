import { resolvePlayerOneManagedBrowserRoots } from "../canon/paths.js";
import { getBrowserAgentActivity } from "./agent-activity.js";
import { isInsideManagedBrowserRoots } from "./chrome-mcp-orphans.js";
import { createBrowserControlContext, getBrowserControlState } from "./control-service.js";
import { readBrowserResourceDiagnostics, type BrowserResourceDiagnostics } from "./resource-diagnostics.js";
import { listBrowserProfileStatuses, type NativeBrowserRuntimeInfo, type ProfileStatus } from "./server-context.js";

type RuntimeProfileStatusReader = () => Promise<ProfileStatus[]>;
type NativeRuntimeReader = (nowMs: number) => NativeBrowserRuntimeInfo[];

// UI polls system.resources.status every 15 s per visible tab; a 60 s TTL keeps
// routine status polls off the profile-inspection path while explicit fresh
// reads still bypass the cache.
const PROFILE_STATUS_CACHE_TTL_MS = 60_000;

async function listStartedBrowserProfileStatuses(): Promise<ProfileStatus[]> {
  // Resource reads must not start the browser control service (or any browser),
  // nor pay 200 ms port timeouts probing stopped profiles on every poll.
  // The runtime starts this service as part of its normal lifecycle; when it is
  // absent, the process-backed diagnostics remain the complete known answer.
  if (!getBrowserControlState()) {
    return [];
  }
  return await listBrowserProfileStatuses(
    { getState: getBrowserControlState, refreshConfigFromDisk: true },
    { probeStopped: false },
  );
}

function listStartedNativeBrowserRuntimes(nowMs: number): NativeBrowserRuntimeInfo[] {
  if (!getBrowserControlState()) {
    return [];
  }
  return createBrowserControlContext().listNativeRuntimes(nowMs);
}

let readRuntimeProfileStatuses: RuntimeProfileStatusReader = listStartedBrowserProfileStatuses;
let readNativeRuntimes: NativeRuntimeReader = listStartedNativeBrowserRuntimes;
let profileStatusCache: { atMs: number; statuses: ProfileStatus[] } | null = null;
let profileStatusInFlight: Promise<ProfileStatus[]> | null = null;
let readerGeneration = 0;

async function readCachedRuntimeProfileStatuses(fresh = false): Promise<ProfileStatus[]> {
  const nowMs = Date.now();
  if (
    !fresh &&
    profileStatusCache &&
    nowMs >= profileStatusCache.atMs &&
    nowMs - profileStatusCache.atMs < PROFILE_STATUS_CACHE_TTL_MS
  ) {
    return profileStatusCache.statuses;
  }
  if (profileStatusInFlight) {
    return await profileStatusInFlight;
  }

  const generation = readerGeneration;
  const pending = readRuntimeProfileStatuses()
    .then((statuses) => {
      if (generation === readerGeneration) {
        profileStatusCache = { atMs: Date.now(), statuses };
      }
      return statuses;
    })
    .catch(() => [])
    .finally(() => {
      if (profileStatusInFlight === pending) {
        profileStatusInFlight = null;
      }
    });
  profileStatusInFlight = pending;
  return await pending;
}

function localProfileIdentity(status: ProfileStatus): string {
  return typeof status.cdpPort === "number" ? `cdp-port:${status.cdpPort}` : `profile:${status.name}`;
}

function preferredStatus(statuses: ProfileStatus[], existingProfileNames: ReadonlySet<string>): ProfileStatus {
  return (
    statuses.find((status) => status.isDefault) ??
    statuses.find((status) => existingProfileNames.has(status.name)) ??
    statuses.toSorted((left, right) => left.name.localeCompare(right.name))[0]
  );
}

function mergeAliasProfileRows(
  target: BrowserResourceDiagnostics["payload"]["profiles"][number],
  alias: BrowserResourceDiagnostics["payload"]["profiles"][number],
): void {
  target.processCount =
    target.processCount === null || alias.processCount === null
      ? (target.processCount ?? alias.processCount)
      : Math.max(target.processCount, alias.processCount);
  target.connectionCount += alias.connectionCount;
  target.activeCalls += alias.activeCalls;
  target.idleMs =
    target.idleMs === null
      ? alias.idleMs
      : alias.idleMs === null
        ? target.idleMs
        : Math.min(target.idleMs, alias.idleMs);
}

/**
 * Add side-effect-free runtime facts to the ownership-backed process reading.
 * Paths, ports and PIDs stay internal; only the canonical profile name and a
 * successfully observed tab count cross the resource diagnostics boundary.
 */
export function mergeBrowserRuntimeProfileStatuses(
  diagnostics: BrowserResourceDiagnostics,
  statuses: readonly ProfileStatus[],
  nativeRuntimes: readonly NativeBrowserRuntimeInfo[] = [],
): BrowserResourceDiagnostics {
  const profiles = diagnostics.payload.profiles.map((profile) => ({ ...profile }));
  const existingProfileNames = new Set(profiles.map((profile) => profile.profile));
  let hasUnmeasuredRunningProfile = false;
  const runningLocalProfiles = statuses.filter(
    (status) => status.running && !status.isRemote && status.driver === "player-one" && status.transport === "cdp",
  );
  const statusesByIdentity = new Map<string, ProfileStatus[]>();
  for (const status of runningLocalProfiles) {
    const identity = localProfileIdentity(status);
    const matching = statusesByIdentity.get(identity) ?? [];
    matching.push(status);
    statusesByIdentity.set(identity, matching);
  }

  for (const matchingStatuses of statusesByIdentity.values()) {
    const status = preferredStatus(matchingStatuses, existingProfileNames);
    const aliasNames = new Set(matchingStatuses.map((candidate) => candidate.name));
    const existing =
      profiles.find((profile) => profile.profile === status.name) ??
      profiles.find((profile) => aliasNames.has(profile.profile));
    if (existing) {
      for (let index = profiles.length - 1; index >= 0; index -= 1) {
        const candidate = profiles[index];
        if (candidate !== existing && candidate && aliasNames.has(candidate.profile)) {
          mergeAliasProfileRows(existing, candidate);
          profiles.splice(index, 1);
        }
      }
      existing.profile = status.name;
      existing.transport = "cdp";
      existing.state = "running";
      existing.tabCount = status.tabCount;
      hasUnmeasuredRunningProfile ||= existing.processCount === null;
      continue;
    }
    hasUnmeasuredRunningProfile = true;
    profiles.push({
      profile: status.name,
      transport: "cdp",
      processCount: null,
      state: "running",
      connectionCount: 0,
      activeCalls: 0,
      idleMs: null,
      tabCount: status.tabCount,
    });
  }

  for (const profile of profiles) {
    if (profile.transport !== "cdp") {
      continue;
    }
    const activity = getBrowserAgentActivity(profile.profile);
    profile.connectionCount += activity.connectionCount;
    profile.activeCalls += activity.activeCalls;
  }
  // The managed player-one-driver browser's own idle reading (#621). The process
  // rows cannot know it, and an inactive owned browser here is as releasable as
  // an inactive chrome-mcp session: the release hint has to say so.
  const managedRoots = resolvePlayerOneManagedBrowserRoots();
  let hasInactiveOwnedSession = diagnostics.hasInactiveOwnedSession;
  for (const runtime of nativeRuntimes) {
    const row = profiles.find((profile) => profile.transport === "cdp" && profile.profile === runtime.profile);
    if (row) {
      row.idleMs = row.idleMs === null ? runtime.idleMs : Math.min(row.idleMs, runtime.idleMs);
    }
    if (
      runtime.activeCalls === 0 &&
      !runtime.visualBackend &&
      isInsideManagedBrowserRoots(managedRoots, runtime.userDataDir)
    ) {
      hasInactiveOwnedSession = true;
    }
  }
  profiles.sort((left, right) => left.profile.localeCompare(right.profile));
  return {
    ...diagnostics,
    hasInactiveOwnedSession,
    payload: {
      ...diagnostics.payload,
      processes: hasUnmeasuredRunningProfile
        ? {
            ...diagnostics.payload.processes,
            count: null,
            privateBytes: null,
          }
        : diagnostics.payload.processes,
      profiles,
    },
  };
}

export async function readBrowserResourceDiagnosticsWithRuntime(
  nowMs = Date.now(),
  options: { fresh?: boolean } = {},
): Promise<BrowserResourceDiagnostics> {
  const diagnostics = readBrowserResourceDiagnostics(nowMs, options);
  const statuses = await readCachedRuntimeProfileStatuses(options.fresh === true);
  let nativeRuntimes: NativeBrowserRuntimeInfo[] = [];
  try {
    nativeRuntimes = readNativeRuntimes(nowMs);
  } catch {
    // A runtime that cannot be read leaves the process-backed reading as the answer.
  }
  return mergeBrowserRuntimeProfileStatuses(diagnostics, statuses, nativeRuntimes);
}

// oxlint-disable-next-line no-underscore-dangle -- Explicit test-only dependency seam.
export const __testing = {
  setProfileStatusReaderForTest(reader: RuntimeProfileStatusReader | null) {
    readerGeneration += 1;
    readRuntimeProfileStatuses = reader ?? listStartedBrowserProfileStatuses;
    profileStatusCache = null;
    profileStatusInFlight = null;
  },
  setNativeRuntimeReaderForTest(reader: NativeRuntimeReader | null) {
    readNativeRuntimes = reader ?? listStartedNativeBrowserRuntimes;
  },
};
