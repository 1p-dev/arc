import { createSubsystemLogger } from "../logging/subsystem.js";
import { getAgentBrowserSessionKey } from "./agent-activity.js";
import { fetchOk, normalizeCdpHttpBaseForJsonEndpoints } from "./cdp.helpers.js";
import { appendCdpPath } from "./cdp.js";
import { closeChromeMcpTab, focusChromeMcpTab } from "./chrome-mcp.js";
import type { ResolvedBrowserProfile } from "./config.js";
import {
  BrowserTabNotFoundError,
  BrowserTargetAmbiguousError,
  BrowserTargetOwnedByAnotherSessionError,
  describeOpenTabs,
  describeRecoveryClosedTab,
  describeTabNotFound,
} from "./errors.js";
import { getBrowserProfileCapabilities } from "./profile-capabilities.js";
import type { PwAiModule } from "./pw-ai-module.js";
import { getPwAiModule } from "./pw-ai-module.js";
import { findRecoveryClosedTarget } from "./recovery-closed-tabs.js";
import type { BrowserTargetEntry } from "./server-context.tab-ops.js";
import type { BrowserTab, ProfileRuntimeState } from "./server-context.types.js";
import {
  findOtherSessionOwningTarget,
  listTrackedTargetIdsForSession,
  trackSessionBrowserTab,
} from "./session-tab-registry.js";
import { resolveTargetIdFromTabs } from "./target-id.js";

const log = createSubsystemLogger("browser").child("selection");

type SelectionDeps = {
  profile: ResolvedBrowserProfile;
  getProfileState: () => ProfileRuntimeState;
  ensureBrowserAvailable: () => Promise<void>;
  listTabs: () => Promise<BrowserTab[]>;
  listTargets?: () => Promise<BrowserTargetEntry[]>;
  openTab: (url: string) => Promise<BrowserTab>;
};

type SelectionOps = {
  ensureTabAvailable: (targetId?: string) => Promise<BrowserTab>;
  focusTab: (targetId: string) => Promise<void>;
  closeTab: (targetId: string) => Promise<void>;
};

export function createProfileSelectionOps({
  profile,
  getProfileState,
  ensureBrowserAvailable,
  listTabs,
  listTargets,
  openTab,
}: SelectionDeps): SelectionOps {
  const cdpHttpBase = normalizeCdpHttpBaseForJsonEndpoints(profile.cdpUrl);
  const capabilities = getBrowserProfileCapabilities(profile);

  // When an id is not a tab, it may still be a target the browser lists (an
  // isolated iframe, a worker). Say so, and which tab it belongs to.
  const findFrameTarget = async (raw: string) => {
    if (!listTargets) {
      return null;
    }
    const targets = await listTargets().catch(() => [] as BrowserTargetEntry[]);
    const resolved = resolveTargetIdFromTabs(raw, targets);
    const target = resolved.ok ? targets.find((entry) => entry.targetId === resolved.targetId) : undefined;
    if (!target || target.type === "page") {
      return null;
    }
    const parent = target.parentId ? targets.find((entry) => entry.targetId === target.parentId) : undefined;
    return {
      targetId: target.targetId,
      type: target.type,
      url: target.url,
      parentId: target.parentId,
      parentUrl: parent?.url,
    };
  };

  const claimForSession = (targetId: string, sessionKey: string, origin: "opened" | "adopted"): void => {
    trackSessionBrowserTab({ sessionKey, targetId, profile: profile.name, origin });
  };

  const rememberSelection = (profileState: ProfileRuntimeState, targetId: string, sessionKey?: string): void => {
    profileState.lastTargetId = targetId;
    if (!sessionKey) {
      return;
    }
    if (!profileState.lastTargetIdBySession) {
      profileState.lastTargetIdBySession = new Map();
    }
    profileState.lastTargetIdBySession.set(sessionKey, targetId);
  };

  const ensureTabAvailable = async (targetId?: string): Promise<BrowserTab> => {
    const startedAtMs = Date.now();
    await ensureBrowserAvailable();
    const profileState = getProfileState();
    // A browser replaced during this very call took every tab with it; a
    // targetId that no longer resolves is then explained, not just refused.
    const replacedBrowser =
      profileState.lastReplacedRunning && profileState.lastReplacedRunning.atMs >= startedAtMs
        ? profileState.lastReplacedRunning
        : null;
    // Every chat on the instance shares this profile's browser, so the calling
    // chat is what separates its tabs from everyone else's. Unattributed callers
    // (the UI, a human login handover, internal work) keep the old behaviour.
    const sessionKey = getAgentBrowserSessionKey();
    const tabs1 = await listTabs();
    if (tabs1.length === 0) {
      await openTab("about:blank");
    }

    const tabs = await listTabs();
    const candidates = capabilities.supportsPerTabWs ? tabs.filter((t) => Boolean(t.wsUrl)) : tabs;

    const resolveById = (raw: string) => {
      const resolved = resolveTargetIdFromTabs(raw, candidates);
      if (!resolved.ok) {
        if (resolved.reason === "ambiguous") {
          return "AMBIGUOUS" as const;
        }
        return null;
      }
      return candidates.find((t) => t.targetId === resolved.targetId) ?? null;
    };

    const otherOwnerOf = (candidate: BrowserTab): string | undefined =>
      sessionKey
        ? findOtherSessionOwningTarget({
            targetId: candidate.targetId,
            sessionKey,
            profile: profile.name,
          })
        : undefined;
    const ownedByAnotherSession = (candidate: BrowserTab): boolean => Boolean(otherOwnerOf(candidate));

    const pickDefault = () => {
      // Unattributed callers keep the profile-wide sticky tab.
      if (!sessionKey) {
        const last = profileState.lastTargetId?.trim() || "";
        const lastResolved = last ? resolveById(last) : null;
        if (lastResolved && lastResolved !== "AMBIGUOUS") {
          return lastResolved;
        }
        // Prefer a real page tab first (avoid service workers/background targets).
        const page = candidates.find((t) => (t.type ?? "page") === "page");
        return page ?? candidates.at(0) ?? null;
      }

      const sticky = profileState.lastTargetIdBySession?.get(sessionKey)?.trim() || "";
      const stickyResolved = sticky ? resolveById(sticky) : null;
      if (stickyResolved && stickyResolved !== "AMBIGUOUS" && !ownedByAnotherSession(stickyResolved)) {
        return stickyResolved;
      }
      // This chat's tab was closed under it by a recovery it was not told of.
      // Say so once rather than carry on in some other tab.
      const closed = sticky && !stickyResolved ? findRecoveryClosedTarget(profile.cdpUrl, sticky) : null;
      if (closed && closed.toldSessionKey !== sessionKey) {
        profileState.lastTargetIdBySession?.delete(sessionKey);
        throw new BrowserTabNotFoundError(describeRecoveryClosedTab(closed));
      }

      for (const owned of listTrackedTargetIdsForSession({ sessionKey, profile: profile.name })) {
        const resolved = resolveById(owned);
        if (resolved && resolved !== "AMBIGUOUS") {
          return resolved;
        }
      }

      // Nothing of this chat's own is left, so take a tab nobody has claimed
      // rather than whichever tab another chat touched last.
      const unowned = candidates.filter((candidate) => !ownedByAnotherSession(candidate));
      return unowned.find((t) => (t.type ?? "page") === "page") ?? unowned.at(0) ?? null;
    };

    if (targetId) {
      const requested = resolveById(targetId);
      if (requested === "AMBIGUOUS") {
        throw new BrowserTargetAmbiguousError();
      }
      if (!requested) {
        const closed = findRecoveryClosedTarget(profile.cdpUrl, targetId);
        if (closed) {
          throw new BrowserTabNotFoundError(describeRecoveryClosedTab(closed));
        }
        throw new BrowserTabNotFoundError(
          describeTabNotFound({
            targetId,
            tabs: candidates,
            replacedBrowser,
            frameOf: await findFrameTarget(targetId),
          }),
        );
      }
      const otherOwner = otherOwnerOf(requested);
      if (otherOwner) {
        // Diagnosing this class of report needs the pairing, not just a refusal.
        log.warn(
          `refused target ${requested.targetId} on profile ${profile.name} for ${sessionKey}: owned by ${otherOwner}`,
        );
        throw new BrowserTargetOwnedByAnotherSessionError();
      }
      if (sessionKey) {
        claimForSession(requested.targetId, sessionKey, "adopted");
      }
      rememberSelection(profileState, requested.targetId, sessionKey);
      return requested;
    }

    const chosen = pickDefault();
    if (chosen) {
      if (sessionKey) {
        claimForSession(chosen.targetId, sessionKey, "adopted");
      }
      rememberSelection(profileState, chosen.targetId, sessionKey);
      return chosen;
    }

    // Every existing tab belongs to another chat: this one gets its own.
    if (!sessionKey) {
      throw new BrowserTabNotFoundError(
        `tab not found: there is no tab in this profile to use. Open a page first (action open). ${describeOpenTabs(candidates)}`,
      );
    }
    const opened = await openTab("about:blank");
    claimForSession(opened.targetId, sessionKey, "opened");
    rememberSelection(profileState, opened.targetId, sessionKey);
    return opened;
  };

  const resolveTargetIdOrThrow = async (targetId: string): Promise<string> => {
    const tabs = await listTabs();
    const resolved = resolveTargetIdFromTabs(targetId, tabs);
    if (!resolved.ok) {
      if (resolved.reason === "ambiguous") {
        throw new BrowserTargetAmbiguousError();
      }
      throw new BrowserTabNotFoundError(
        describeTabNotFound({ targetId, tabs, frameOf: await findFrameTarget(targetId) }),
      );
    }
    return resolved.targetId;
  };

  const focusTab = async (targetId: string): Promise<void> => {
    const resolvedTargetId = await resolveTargetIdOrThrow(targetId);

    if (capabilities.usesChromeMcp) {
      await focusChromeMcpTab(profile.name, resolvedTargetId, profile.userDataDir);
      const profileState = getProfileState();
      profileState.lastTargetId = resolvedTargetId;
      return;
    }

    if (capabilities.usesPersistentPlaywright) {
      const mod = await getPwAiModule({ mode: "strict" });
      const focusPageByTargetIdViaPlaywright = (mod as Partial<PwAiModule> | null)?.focusPageByTargetIdViaPlaywright;
      if (typeof focusPageByTargetIdViaPlaywright === "function") {
        await focusPageByTargetIdViaPlaywright({
          cdpUrl: profile.cdpUrl,
          targetId: resolvedTargetId,
        });
        const profileState = getProfileState();
        profileState.lastTargetId = resolvedTargetId;
        return;
      }
    }

    await fetchOk(appendCdpPath(cdpHttpBase, `/json/activate/${resolvedTargetId}`));
    const profileState = getProfileState();
    profileState.lastTargetId = resolvedTargetId;
  };

  const closeTab = async (targetId: string): Promise<void> => {
    const resolvedTargetId = await resolveTargetIdOrThrow(targetId);

    if (capabilities.usesChromeMcp) {
      await closeChromeMcpTab(profile.name, resolvedTargetId, profile.userDataDir);
      return;
    }

    // For remote profiles, use Playwright's persistent connection to close tabs
    if (capabilities.usesPersistentPlaywright) {
      const mod = await getPwAiModule({ mode: "strict" });
      const closePageByTargetIdViaPlaywright = (mod as Partial<PwAiModule> | null)?.closePageByTargetIdViaPlaywright;
      if (typeof closePageByTargetIdViaPlaywright === "function") {
        await closePageByTargetIdViaPlaywright({
          cdpUrl: profile.cdpUrl,
          targetId: resolvedTargetId,
        });
        return;
      }
    }

    await fetchOk(appendCdpPath(cdpHttpBase, `/json/close/${resolvedTargetId}`));
  };

  return {
    ensureTabAvailable,
    focusTab,
    closeTab,
  };
}
