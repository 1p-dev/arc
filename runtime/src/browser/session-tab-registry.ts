import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveRootSessionKey } from "../sessions/root-session-key.js";
import { browserCloseTab } from "./client.js";

const log = createSubsystemLogger("browser").child("tabs");

export type TrackedSessionBrowserTab = {
  sessionKey: string;
  targetId: string;
  baseUrl?: string;
  profile?: string;
  trackedAt: number;
  /**
   * How the session came by the tab. "opened" means it created it and is
   * responsible for closing it at the end of the session; "adopted" means it
   * only started using a tab that already existed, which is enough to own it
   * for routing but not a reason to close somebody else's page.
   */
  origin?: "opened" | "adopted";
};

const trackedTabsBySession = new Map<string, Map<string, TrackedSessionBrowserTab>>();

function normalizeSessionKey(raw: string): string {
  return raw.trim().toLowerCase();
}

function normalizeTargetId(raw: string): string {
  return raw.trim();
}

function normalizeProfile(raw?: string): string | undefined {
  if (!raw) {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed ? trimmed.toLowerCase() : undefined;
}

function normalizeBaseUrl(raw?: string): string | undefined {
  if (!raw) {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed ? trimmed : undefined;
}

function toTrackedTabId(params: { targetId: string; baseUrl?: string; profile?: string }): string {
  return `${params.targetId}\u0000${params.baseUrl ?? ""}\u0000${params.profile ?? ""}`;
}

function isIgnorableCloseError(err: unknown): boolean {
  const message = String(err).toLowerCase();
  return (
    message.includes("tab not found") ||
    message.includes("target closed") ||
    message.includes("target not found") ||
    message.includes("no such target")
  );
}

export function trackSessionBrowserTab(params: {
  sessionKey?: string;
  targetId?: string;
  baseUrl?: string;
  profile?: string;
  origin?: "opened" | "adopted";
}): void {
  const sessionKeyRaw = params.sessionKey?.trim();
  const targetIdRaw = params.targetId?.trim();
  if (!sessionKeyRaw || !targetIdRaw) {
    return;
  }
  const sessionKey = normalizeSessionKey(sessionKeyRaw);
  const targetId = normalizeTargetId(targetIdRaw);
  const baseUrl = normalizeBaseUrl(params.baseUrl);
  const profile = normalizeProfile(params.profile);
  const origin = params.origin ?? "opened";
  let trackedForSession = trackedTabsBySession.get(sessionKey);
  if (!trackedForSession) {
    trackedForSession = new Map();
    trackedTabsBySession.set(sessionKey, trackedForSession);
  }
  const tracked: TrackedSessionBrowserTab = {
    sessionKey,
    targetId,
    baseUrl,
    profile,
    trackedAt: Date.now(),
    origin,
  };
  if (origin === "adopted") {
    // Using a tab this session already opened must not downgrade it to one we
    // will leave behind, and re-using an adopted tab must not duplicate it.
    const alreadyHeld = [...trackedForSession.values()].some(
      (entry) => entry.targetId === targetId && (!entry.profile || !profile || entry.profile === profile),
    );
    if (alreadyHeld) {
      return;
    }
  }
  trackedForSession.set(toTrackedTabId(tracked), tracked);
}

export function untrackSessionBrowserTab(params: {
  sessionKey?: string;
  targetId?: string;
  baseUrl?: string;
  profile?: string;
}): void {
  const sessionKeyRaw = params.sessionKey?.trim();
  const targetIdRaw = params.targetId?.trim();
  if (!sessionKeyRaw || !targetIdRaw) {
    return;
  }
  const sessionKey = normalizeSessionKey(sessionKeyRaw);
  const trackedForSession = trackedTabsBySession.get(sessionKey);
  if (!trackedForSession) {
    return;
  }
  const trackedId = toTrackedTabId({
    targetId: normalizeTargetId(targetIdRaw),
    baseUrl: normalizeBaseUrl(params.baseUrl),
    profile: normalizeProfile(params.profile),
  });
  trackedForSession.delete(trackedId);
  if (trackedForSession.size === 0) {
    trackedTabsBySession.delete(sessionKey);
  }
}

/**
 * Hand a target over to another chat.
 *
 * A refusal is a dead end without this: the chat holding the tab may have
 * finished with it, or the operator may simply be pointing at the page they are
 * looking at, and neither is a reason to make the work impossible. The transfer
 * takes the previous owner's claim with it, along with the responsibility for
 * closing the tab -- a page that was opened by an agent still gets closed by
 * whichever chat ends up holding it, and a page nobody opened stays borrowed.
 *
 * Returns the chat it was taken from, when it was held by a different one. That
 * is the chat, not whichever session happened to hold the entry: a chat and its
 * sub-agents can both be holding the tab, and naming a helper that has since
 * finished tells whoever reads the log nothing about who lost the page.
 */
export function claimTrackedTargetForSession(params: {
  sessionKey?: string;
  targetId?: string;
  baseUrl?: string;
  profile?: string;
}): { previousOwner?: string } {
  const sessionKeyRaw = params.sessionKey?.trim();
  const targetIdRaw = params.targetId?.trim();
  if (!sessionKeyRaw || !targetIdRaw) {
    return {};
  }
  const sessionKey = normalizeSessionKey(sessionKeyRaw);
  const targetId = normalizeTargetId(targetIdRaw);
  const profile = normalizeProfile(params.profile);

  const claimingChat = resolveRootSessionKey(sessionKey) ?? sessionKey;
  const losingChats: string[] = [];
  let inheritedOrigin: "opened" | "adopted" | undefined;
  for (const [ownerKey, trackedForOwner] of trackedTabsBySession) {
    let heldIt = false;
    for (const [trackedId, tracked] of trackedForOwner) {
      if (tracked.targetId !== targetId || !profileMatches(tracked, params.profile)) {
        continue;
      }
      heldIt = true;
      if ((tracked.origin ?? "opened") === "opened") {
        inheritedOrigin = "opened";
      }
      trackedForOwner.delete(trackedId);
    }
    if (heldIt) {
      const ownerChat = normalizeSessionKey(resolveRootSessionKey(ownerKey) ?? ownerKey);
      if (ownerChat !== normalizeSessionKey(claimingChat) && !losingChats.includes(ownerChat)) {
        losingChats.push(ownerChat);
      }
    }
    if (trackedForOwner.size === 0) {
      trackedTabsBySession.delete(ownerKey);
    }
  }
  const previousOwner = losingChats[0];

  trackSessionBrowserTab({
    sessionKey,
    targetId,
    baseUrl: params.baseUrl,
    profile,
    // Nobody held it, so it is a page this chat did not open and must not close.
    origin: inheritedOrigin ?? "adopted",
  });

  return previousOwner ? { previousOwner } : {};
}

function profileMatches(tracked: TrackedSessionBrowserTab, profile?: string): boolean {
  // A tracked tab recorded without a profile predates knowing which one it was
  // on, so it matches anything rather than silently owning nothing.
  const wanted = normalizeProfile(profile);
  return !tracked.profile || !wanted || tracked.profile === wanted;
}

/**
 * Which session owns this browser target, if any.
 *
 * Untracked targets return undefined and stay usable by anyone: tabs a person
 * opened, tabs from before a runtime restart and tabs created outside the agent
 * tool have no owner, and refusing those would break more than it protects.
 */
export function findSessionKeyForTrackedTarget(params: { targetId?: string; profile?: string }): string | undefined {
  const targetId = normalizeTargetId(params.targetId ?? "");
  if (!targetId) {
    return undefined;
  }
  for (const [sessionKey, trackedForSession] of trackedTabsBySession) {
    for (const tracked of trackedForSession.values()) {
      if (tracked.targetId === targetId && profileMatches(tracked, params.profile)) {
        return sessionKey;
      }
    }
  }
  return undefined;
}

/**
 * Targets the calling chat holds on the profile, itself or through a session of the same chat (its helpers, or the
 * chat a helper works for), most recently tracked first. With `heldAt`, only those it already held at that time.
 */
export function listTrackedTargetIdsForChat(params: {
  sessionKey?: string;
  profile?: string;
  heldAt?: number;
}): string[] {
  const asking = params.sessionKey?.trim();
  if (!asking) {
    return [];
  }
  const chatOf = (sessionKey: string) => normalizeSessionKey(resolveRootSessionKey(sessionKey) ?? sessionKey);
  const askingChat = chatOf(normalizeSessionKey(asking));
  const heldAt = params.heldAt ?? Number.POSITIVE_INFINITY;
  const held = [...trackedTabsBySession]
    .filter(([sessionKey]) => chatOf(sessionKey) === askingChat)
    .flatMap(([, trackedForSession]) => [...trackedForSession.values()])
    .filter((tracked) => tracked.trackedAt <= heldAt && profileMatches(tracked, params.profile))
    .toSorted((a, b) => b.trackedAt - a.trackedAt);
  return [...new Set(held.map((tracked) => tracked.targetId))];
}

/**
 * The other chat that owns this target, when one does.
 *
 * Compared per chat rather than per session, so a chat and the sub-agents it
 * spawned share their tabs: a helper asked to carry on with the page its parent
 * opened is the same piece of work, not a stranger reaching across. Tabs stay
 * tracked under the session that actually holds them, so cleanup is unaffected.
 *
 * Session keys are normalized on the way in, so the comparison belongs here
 * rather than at the call site.
 */
export function findOtherSessionOwningTarget(params: {
  targetId?: string;
  sessionKey?: string;
  profile?: string;
}): string | undefined {
  const owner = findSessionKeyForTrackedTarget({
    targetId: params.targetId,
    profile: params.profile,
  });
  if (!owner) {
    return undefined;
  }
  const sessionKeyRaw = params.sessionKey?.trim();
  if (!sessionKeyRaw) {
    return owner;
  }
  const asking = normalizeSessionKey(sessionKeyRaw);
  if (owner === asking) {
    return undefined;
  }
  const ownerRoot = normalizeSessionKey(resolveRootSessionKey(owner) ?? owner);
  const askingRoot = normalizeSessionKey(resolveRootSessionKey(asking) ?? asking);
  return ownerRoot === askingRoot ? undefined : owner;
}

/** Targets this session owns on the profile, most recently tracked first. */
export function listTrackedTargetIdsForSession(params: { sessionKey?: string; profile?: string }): string[] {
  const sessionKeyRaw = params.sessionKey?.trim();
  if (!sessionKeyRaw) {
    return [];
  }
  const trackedForSession = trackedTabsBySession.get(normalizeSessionKey(sessionKeyRaw));
  if (!trackedForSession) {
    return [];
  }
  const matching = [...trackedForSession.values()]
    .filter((tracked) => profileMatches(tracked, params.profile))
    .toSorted((a, b) => b.trackedAt - a.trackedAt);
  const seen = new Set<string>();
  const targetIds: string[] = [];
  for (const tracked of matching) {
    if (seen.has(tracked.targetId)) {
      continue;
    }
    seen.add(tracked.targetId);
    targetIds.push(tracked.targetId);
  }
  return targetIds;
}

function takeTrackedTabsForSessionKeys(sessionKeys: Array<string | undefined>): TrackedSessionBrowserTab[] {
  const uniqueSessionKeys = new Set<string>();
  for (const key of sessionKeys) {
    if (!key?.trim()) {
      continue;
    }
    uniqueSessionKeys.add(normalizeSessionKey(key));
  }
  if (uniqueSessionKeys.size === 0) {
    return [];
  }
  const seenTrackedIds = new Set<string>();
  const tabs: TrackedSessionBrowserTab[] = [];
  for (const sessionKey of uniqueSessionKeys) {
    const trackedForSession = trackedTabsBySession.get(sessionKey);
    if (!trackedForSession || trackedForSession.size === 0) {
      continue;
    }
    trackedTabsBySession.delete(sessionKey);
    for (const tracked of trackedForSession.values()) {
      const trackedId = toTrackedTabId(tracked);
      if (seenTrackedIds.has(trackedId)) {
        continue;
      }
      seenTrackedIds.add(trackedId);
      tabs.push(tracked);
    }
  }
  return tabs;
}

export async function closeTrackedBrowserTabsForSessions(params: {
  sessionKeys: Array<string | undefined>;
  closeTab?: (tab: { targetId: string; baseUrl?: string; profile?: string }) => Promise<void>;
  onWarn?: (message: string) => void;
}): Promise<number> {
  // Draining forgets ownership for the whole session; only tabs this session
  // actually opened get closed with it.
  const tabs = takeTrackedTabsForSessionKeys(params.sessionKeys).filter((tab) => (tab.origin ?? "opened") === "opened");
  if (tabs.length === 0) {
    return 0;
  }
  const closeTab =
    params.closeTab ??
    (async (tab: { targetId: string; baseUrl?: string; profile?: string }) => {
      await browserCloseTab(tab.baseUrl, tab.targetId, {
        profile: tab.profile,
      });
    });
  let closed = 0;
  const closedTabs: string[] = [];
  for (const tab of tabs) {
    try {
      await closeTab({
        targetId: tab.targetId,
        baseUrl: tab.baseUrl,
        profile: tab.profile,
      });
      closed += 1;
      closedTabs.push(`${tab.profile ?? "default"}/${tab.targetId}`);
    } catch (err) {
      if (!isIgnorableCloseError(err)) {
        params.onWarn?.(`failed to close tracked browser tab ${tab.targetId}: ${String(err)}`);
      }
    }
  }
  if (closed > 0) {
    log.info(
      `evt=browser.tabs.closed reason=chat-ended session=${tabs[0]?.sessionKey ?? "unknown"} closed=${closed} of=${tabs.length} ` +
        `tabs=${closedTabs.join(",")}`,
    );
  }
  return closed;
}

export function __resetTrackedSessionBrowserTabsForTests(): void {
  trackedTabsBySession.clear();
}

export function __countTrackedSessionBrowserTabsForTests(sessionKey?: string): number {
  if (typeof sessionKey === "string" && sessionKey.trim()) {
    return trackedTabsBySession.get(normalizeSessionKey(sessionKey))?.size ?? 0;
  }
  let count = 0;
  for (const tracked of trackedTabsBySession.values()) {
    count += tracked.size;
  }
  return count;
}
