import { AsyncLocalStorage } from "node:async_hooks";

export type BrowserAgentActivity = {
  /** Persistent runtime automation transports currently attached to the profile. */
  connectionCount: number;
  /** Browser operations currently executing for an agent. */
  activeCalls: number;
};

const activityByProfile = new Map<string, BrowserAgentActivity>();
const profileByCdpUrl = new Map<string, string>();
const agentBrowserCallContext = new AsyncLocalStorage<{
  agentSessionKey: string;
  browserCall?: { profile: string; cdpUrl: string };
}>();

function normalizeProfile(profile: string): string {
  return profile.trim().toLowerCase();
}

function normalizeCdpUrl(cdpUrl: string): string {
  return cdpUrl.trim().replace(/\/$/, "");
}

function readOrCreateActivity(profile: string): BrowserAgentActivity {
  const normalizedProfile = normalizeProfile(profile);
  const current = activityByProfile.get(normalizedProfile);
  if (current) {
    return current;
  }
  const created = { connectionCount: 0, activeCalls: 0 };
  activityByProfile.set(normalizedProfile, created);
  return created;
}

function cleanupProfile(profile: string): void {
  const current = activityByProfile.get(profile);
  if (current && current.connectionCount === 0 && current.activeCalls === 0) {
    activityByProfile.delete(profile);
  }
}

/**
 * Associate a live runtime-owned CDP connection with its managed profile.
 * A noVNC observer never calls this, so viewer presence is not agent activity.
 */
export function markBrowserAgentConnectionAttached(profile: string, cdpUrl: string): void {
  const normalizedProfile = normalizeProfile(profile);
  const normalizedUrl = normalizeCdpUrl(cdpUrl);
  if (!normalizedProfile || !normalizedUrl) {
    return;
  }
  const browserCall = agentBrowserCallContext.getStore()?.browserCall;
  if (browserCall?.profile !== normalizedProfile || browserCall.cdpUrl !== normalizedUrl) {
    return;
  }
  const previousProfile = profileByCdpUrl.get(normalizedUrl);
  if (previousProfile === normalizedProfile) {
    return;
  }
  if (previousProfile) {
    const previous = readOrCreateActivity(previousProfile);
    previous.connectionCount = Math.max(0, previous.connectionCount - 1);
    cleanupProfile(previousProfile);
  }
  profileByCdpUrl.set(normalizedUrl, normalizedProfile);
  const current = readOrCreateActivity(normalizedProfile);
  current.connectionCount += 1;
}

export function markBrowserAgentConnectionDetached(cdpUrl: string): void {
  const normalizedUrl = normalizeCdpUrl(cdpUrl);
  const profile = profileByCdpUrl.get(normalizedUrl);
  if (!profile) {
    return;
  }
  profileByCdpUrl.delete(normalizedUrl);
  const current = readOrCreateActivity(profile);
  current.connectionCount = Math.max(0, current.connectionCount - 1);
  cleanupProfile(profile);
}

export async function withBrowserAgentCall<T>(profile: string, cdpUrl: string, run: () => Promise<T>): Promise<T> {
  const context = agentBrowserCallContext.getStore();
  if (!context) {
    return await run();
  }
  const normalizedProfile = normalizeProfile(profile);
  const normalizedUrl = normalizeCdpUrl(cdpUrl);
  if (!normalizedProfile || !normalizedUrl) {
    return await run();
  }
  const activity = readOrCreateActivity(normalizedProfile);
  activity.activeCalls += 1;
  return await agentBrowserCallContext.run(
    { ...context, browserCall: { profile: normalizedProfile, cdpUrl: normalizedUrl } },
    async () => {
      try {
        return await run();
      } finally {
        activity.activeCalls = Math.max(0, activity.activeCalls - 1);
        cleanupProfile(normalizedProfile);
      }
    },
  );
}

/** Resolve the managed profile only inside the exact agent route currently using this CDP URL. */
export function getActiveBrowserAgentProfile(cdpUrl: string): string | undefined {
  const browserCall = agentBrowserCallContext.getStore()?.browserCall;
  if (browserCall?.cdpUrl === normalizeCdpUrl(cdpUrl)) {
    return browserCall.profile;
  }
  return undefined;
}

/** The managed profile whose automation connection is attached to this browser, whoever's call is running now. */
export function getAttachedBrowserAgentProfile(cdpUrl: string): string | undefined {
  return profileByCdpUrl.get(normalizeCdpUrl(cdpUrl));
}

export async function withAgentBrowserExecution<T>(
  agentSessionKey: string | undefined,
  run: () => Promise<T>,
): Promise<T> {
  const normalizedSessionKey = agentSessionKey?.trim();
  if (!normalizedSessionKey) {
    return await run();
  }
  return await agentBrowserCallContext.run({ agentSessionKey: normalizedSessionKey }, run);
}

export function isAgentBrowserExecution(): boolean {
  return agentBrowserCallContext.getStore() !== undefined;
}

/**
 * Session key of the agent chat whose browser call is running, when one is.
 *
 * Tab ownership is decided from this: a browser profile is shared by every chat
 * on the instance, so "which chat is asking" is the only thing that separates
 * one chat's tabs from another's. Absent (internal callers, the UI, a human
 * login handover) means unattributed, and the caller keeps the pre-ownership
 * behaviour rather than being refused.
 */
export function getAgentBrowserSessionKey(): string | undefined {
  return agentBrowserCallContext.getStore()?.agentSessionKey;
}

export function getBrowserAgentActivity(profile: string): BrowserAgentActivity {
  const current = activityByProfile.get(normalizeProfile(profile));
  return current ? { ...current } : { connectionCount: 0, activeCalls: 0 };
}

// oxlint-disable-next-line no-underscore-dangle -- Explicit test-only state reset.
export const __testing = {
  reset() {
    activityByProfile.clear();
    profileByCdpUrl.clear();
  },
};
