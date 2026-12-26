import { createSubsystemLogger } from "../logging/subsystem.js";
import { CDP_JSON_NEW_TIMEOUT_MS } from "./cdp-timeouts.js";
import { fetchJson, fetchOk, normalizeCdpHttpBaseForJsonEndpoints } from "./cdp.helpers.js";
import { appendCdpPath, createTargetViaCdp, normalizeCdpWsUrl } from "./cdp.js";
import { listChromeMcpTabs, openChromeMcpTab } from "./chrome-mcp.js";
import type { ResolvedBrowserProfile } from "./config.js";
import {
  assertBrowserNavigationAllowed,
  assertBrowserNavigationResultAllowed,
  InvalidBrowserNavigationUrlError,
  requiresInspectableBrowserNavigationRedirects,
  withBrowserNavigationPolicy,
} from "./navigation-guard.js";
import { getBrowserProfileCapabilities } from "./profile-capabilities.js";
import type { PwAiModule } from "./pw-ai-module.js";
import { getPwAiModule } from "./pw-ai-module.js";
import {
  MANAGED_BROWSER_PAGE_TAB_LIMIT,
  OPEN_TAB_DISCOVERY_POLL_MS,
  OPEN_TAB_DISCOVERY_WINDOW_MS,
} from "./server-context.constants.js";
import type { BrowserServerState, BrowserTab, ProfileRuntimeState } from "./server-context.types.js";
import { findSessionKeyForTrackedTarget } from "./session-tab-registry.js";

const log = createSubsystemLogger("browser").child("tabs");

export function isIdleBlankTabUrl(url: string | undefined): boolean {
  const trimmed = (url ?? "").trim().toLowerCase();
  return trimmed === "" || trimmed === "about:blank" || trimmed === "chrome://newtab" || trimmed === "chrome://newtab/";
}

/**
 * Choose which excess tabs to close when a managed profile exceeds its page
 * limit. Chromium's `/json/list` returns targets newest-first, so evicting from
 * the front closed another session's freshly opened tab. Reverse so oldest tabs
 * go first, prefer idle blank tabs, and never evict a tab held by a live session.
 */
export function selectManagedTabsToEvict(params: {
  pageTabs: BrowserTab[];
  keepTargetId: string;
  limit: number;
  isOwnedBySession: (targetId: string) => boolean;
}): BrowserTab[] {
  const excessCount = params.pageTabs.length - params.limit;
  if (excessCount <= 0) {
    return [];
  }
  const evictableOldestFirst = params.pageTabs
    .filter((tab) => tab.targetId !== params.keepTargetId && !params.isOwnedBySession(tab.targetId))
    .toReversed();
  const idleBlank: BrowserTab[] = [];
  const otherUnowned: BrowserTab[] = [];
  for (const tab of evictableOldestFirst) {
    if (isIdleBlankTabUrl(tab.url)) {
      idleBlank.push(tab);
    } else {
      otherUnowned.push(tab);
    }
  }
  return [...idleBlank, ...otherUnowned].slice(0, excessCount);
}

type TabOpsDeps = {
  profile: ResolvedBrowserProfile;
  state: () => BrowserServerState;
  getProfileState: () => ProfileRuntimeState;
};

export type BrowserTargetEntry = {
  targetId: string;
  type: string;
  url: string;
  parentId?: string;
};

type ProfileTabOps = {
  listTabs: () => Promise<BrowserTab[]>;
  /** Every target the browser lists, frames included; for explaining a refused id, never for selection. */
  listTargets: () => Promise<BrowserTargetEntry[]>;
  openTab: (url: string) => Promise<BrowserTab>;
};

/**
 * Normalize a CDP WebSocket URL to use the correct base URL.
 */
function normalizeWsUrl(raw: string | undefined, cdpBaseUrl: string): string | undefined {
  if (!raw) {
    return undefined;
  }
  try {
    return normalizeCdpWsUrl(raw, cdpBaseUrl);
  } catch {
    return raw;
  }
}

type CdpTarget = {
  id?: string;
  title?: string;
  url?: string;
  webSocketDebuggerUrl?: string;
  type?: string;
  parentId?: string;
};

export function createProfileTabOps({ profile, state, getProfileState }: TabOpsDeps): ProfileTabOps {
  const cdpHttpBase = normalizeCdpHttpBaseForJsonEndpoints(profile.cdpUrl);
  const capabilities = getBrowserProfileCapabilities(profile);

  const listTabs = async (): Promise<BrowserTab[]> => {
    if (capabilities.usesChromeMcp) {
      return await listChromeMcpTabs(profile.name, profile.userDataDir);
    }

    if (capabilities.usesPersistentPlaywright) {
      const mod = await getPwAiModule({ mode: "strict" });
      const listPagesViaPlaywright = (mod as Partial<PwAiModule> | null)?.listPagesViaPlaywright;
      if (typeof listPagesViaPlaywright === "function") {
        const pages = await listPagesViaPlaywright({ cdpUrl: profile.cdpUrl });
        return pages.map((p) => ({
          targetId: p.targetId,
          title: p.title,
          url: p.url,
          type: p.type,
        }));
      }
    }

    const raw = await fetchJson<
      Array<{
        id?: string;
        title?: string;
        url?: string;
        webSocketDebuggerUrl?: string;
        type?: string;
      }>
    >(appendCdpPath(cdpHttpBase, "/json/list"));
    return (
      raw
        .map((t) => ({
          targetId: t.id ?? "",
          title: t.title ?? "",
          url: t.url ?? "",
          wsUrl: normalizeWsUrl(t.webSocketDebuggerUrl, profile.cdpUrl),
          type: t.type,
        }))
        // /json/list also carries isolated iframes, workers and service workers, each
        // with a socket of its own. None of them is a tab: a frame's snapshot is part
        // of its page's, and a screenshot of one is refused by Chrome. Listing them as
        // tabs let an agent address one and be told "tab not found" (#625).
        .filter((t) => Boolean(t.targetId) && (t.type ?? "page") === "page")
    );
  };

  const listTargets = async (): Promise<BrowserTargetEntry[]> => {
    if (!capabilities.supportsJsonTabEndpoints) {
      return [];
    }
    const raw = await fetchJson<CdpTarget[]>(appendCdpPath(cdpHttpBase, "/json/list"));
    return raw
      .filter((t) => Boolean(t.id))
      .map((t) => ({
        targetId: t.id ?? "",
        type: t.type ?? "page",
        url: t.url ?? "",
        ...(t.parentId ? { parentId: t.parentId } : {}),
      }));
  };

  const enforceManagedTabLimit = async (keepTargetId: string): Promise<void> => {
    const profileState = getProfileState();
    if (!capabilities.supportsManagedTabLimit || state().resolved.attachOnly || !profileState.running) {
      return;
    }

    const pageTabs = await listTabs()
      .then((tabs) => tabs.filter((tab) => (tab.type ?? "page") === "page"))
      .catch(() => [] as BrowserTab[]);
    if (pageTabs.length <= MANAGED_BROWSER_PAGE_TAB_LIMIT) {
      return;
    }

    const toEvict = selectManagedTabsToEvict({
      pageTabs,
      keepTargetId,
      limit: MANAGED_BROWSER_PAGE_TAB_LIMIT,
      isOwnedBySession: (targetId) => Boolean(findSessionKeyForTrackedTarget({ targetId, profile: profile.name })),
    });
    for (const tab of toEvict) {
      void fetchOk(appendCdpPath(cdpHttpBase, `/json/close/${tab.targetId}`)).then(
        () => {
          log.info(
            `evt=browser.tab.closed profile="${profile.name}" reason=tab-limit targetId=${tab.targetId} ` +
              `openTabs=${pageTabs.length} limit=${MANAGED_BROWSER_PAGE_TAB_LIMIT}`,
          );
        },
        () => {
          // best-effort cleanup only
        },
      );
    }
  };

  const triggerManagedTabLimit = (keepTargetId: string): void => {
    void enforceManagedTabLimit(keepTargetId).catch(() => {
      // best-effort cleanup only
    });
  };

  const openTab = async (url: string): Promise<BrowserTab> => {
    const ssrfPolicyOpts = withBrowserNavigationPolicy(state().resolved.ssrfPolicy);

    if (capabilities.usesChromeMcp) {
      await assertBrowserNavigationAllowed({ url, ...ssrfPolicyOpts });
      const page = await openChromeMcpTab(profile.name, url, profile.userDataDir);
      const profileState = getProfileState();
      profileState.lastTargetId = page.targetId;
      await assertBrowserNavigationResultAllowed({ url: page.url, ...ssrfPolicyOpts });
      return page;
    }

    if (capabilities.usesPersistentPlaywright) {
      const mod = await getPwAiModule({ mode: "strict" });
      const createPageViaPlaywright = (mod as Partial<PwAiModule> | null)?.createPageViaPlaywright;
      if (typeof createPageViaPlaywright === "function") {
        const page = await createPageViaPlaywright({
          cdpUrl: profile.cdpUrl,
          url,
          ...ssrfPolicyOpts,
        });
        const profileState = getProfileState();
        profileState.lastTargetId = page.targetId;
        triggerManagedTabLimit(page.targetId);
        return {
          targetId: page.targetId,
          title: page.title,
          url: page.url,
          type: page.type,
        };
      }
    }

    if (requiresInspectableBrowserNavigationRedirects(state().resolved.ssrfPolicy)) {
      throw new InvalidBrowserNavigationUrlError(
        "Navigation blocked: strict browser SSRF policy requires Playwright-backed redirect-hop inspection",
      );
    }

    const createdViaCdp = await createTargetViaCdp({
      cdpUrl: profile.cdpUrl,
      url,
      ...ssrfPolicyOpts,
    })
      .then((r) => r.targetId)
      .catch(() => null);

    if (createdViaCdp) {
      const profileState = getProfileState();
      profileState.lastTargetId = createdViaCdp;
      const deadline = Date.now() + OPEN_TAB_DISCOVERY_WINDOW_MS;
      while (Date.now() < deadline) {
        const tabs = await listTabs().catch(() => [] as BrowserTab[]);
        const found = tabs.find((t) => t.targetId === createdViaCdp);
        if (found) {
          await assertBrowserNavigationResultAllowed({ url: found.url, ...ssrfPolicyOpts });
          triggerManagedTabLimit(found.targetId);
          return found;
        }
        await new Promise((r) => setTimeout(r, OPEN_TAB_DISCOVERY_POLL_MS));
      }
      triggerManagedTabLimit(createdViaCdp);
      return { targetId: createdViaCdp, title: "", url, type: "page" };
    }

    const encoded = encodeURIComponent(url);
    const endpointUrl = new URL(appendCdpPath(cdpHttpBase, "/json/new"));
    await assertBrowserNavigationAllowed({ url, ...ssrfPolicyOpts });
    const endpoint = endpointUrl.search
      ? (() => {
          endpointUrl.searchParams.set("url", url);
          return endpointUrl.toString();
        })()
      : `${endpointUrl.toString()}?${encoded}`;
    const created = await fetchJson<CdpTarget>(endpoint, CDP_JSON_NEW_TIMEOUT_MS, {
      method: "PUT",
    }).catch(async (err) => {
      if (String(err).includes("HTTP 405")) {
        return await fetchJson<CdpTarget>(endpoint, CDP_JSON_NEW_TIMEOUT_MS);
      }
      throw err;
    });

    if (!created.id) {
      throw new Error("Failed to open tab (missing id)");
    }
    const profileState = getProfileState();
    profileState.lastTargetId = created.id;
    const resolvedUrl = created.url ?? url;
    await assertBrowserNavigationResultAllowed({ url: resolvedUrl, ...ssrfPolicyOpts });
    triggerManagedTabLimit(created.id);
    return {
      targetId: created.id,
      title: created.title ?? "",
      url: resolvedUrl,
      wsUrl: normalizeWsUrl(created.webSocketDebuggerUrl, profile.cdpUrl),
      type: created.type,
    };
  };

  return {
    listTabs,
    listTargets,
    openTab,
  };
}
