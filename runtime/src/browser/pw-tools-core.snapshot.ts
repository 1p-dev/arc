import type { SsrFPolicy } from "../infra/net/ssrf.js";
import { maskAriaNodesFallback, maskAriaNodesViaCdp } from "./cdp.aria-mask.js";
import { type AriaSnapshotNode, formatAriaSnapshot, type RawAXNode } from "./cdp.js";
import {
  assertBrowserNavigationAllowed,
  assertBrowserNavigationRedirectChainAllowed,
  assertBrowserNavigationResultAllowed,
  withBrowserNavigationPolicy,
} from "./navigation-guard.js";
import {
  buildRoleSnapshotFromAiSnapshot,
  emptyFilterExplanation,
  buildRoleSnapshotFromAriaSnapshot,
  getRoleSnapshotStats,
  type RoleSnapshotOptions,
  type RoleRefMap,
} from "./pw-role-snapshot.js";
import {
  ensurePageState,
  forceDisconnectPlaywrightForTarget,
  getPageForTargetId,
  storeRoleRefsForTarget,
  withRendererDiagnosis,
} from "./pw-session.js";
import { withPageScopedCdpClient } from "./pw-session.page-cdp.js";
import { ensureStickySecretFieldTracker, getIsolatedWorldCdpTarget, isIsolatedPage } from "./secret-fields.isolated.js";
import { DEFAULT_BROWSER_OPERATION_TIMEOUT_MS } from "./timeouts.js";

export async function snapshotAriaViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  limit?: number;
}): Promise<{ nodes: AriaSnapshotNode[]; note?: string }> {
  const limit = Math.max(1, Math.min(2000, Math.floor(opts.limit ?? 500)));
  const page = await getPageForTargetId({
    cdpUrl: opts.cdpUrl,
    targetId: opts.targetId,
  });
  ensurePageState(page);
  await ensureStickySecretFieldTracker(page);
  const isolatedTarget = await getIsolatedWorldCdpTarget(page);
  const state = { unchecked: false };
  const onUnchecked = () => {
    state.unchecked = true;
  };
  const formatted = isolatedTarget
    ? await (async () => {
        await isolatedTarget.send("Accessibility.enable").catch(() => {});
        const res = (await isolatedTarget.send("Accessibility.getFullAXTree")) as {
          nodes?: RawAXNode[];
        };
        const nodes = Array.isArray(res?.nodes) ? res.nodes : [];
        return await maskAriaNodesViaCdp(isolatedTarget.send, formatAriaSnapshot(nodes, limit), {
          executionContextIds: isolatedTarget.executionContextIds,
          onUnchecked,
        });
      })()
    : await withPageScopedCdpClient({
        cdpUrl: opts.cdpUrl,
        page,
        targetId: opts.targetId,
        timeoutMs: isIsolatedPage(page) ? 3000 : DEFAULT_BROWSER_OPERATION_TIMEOUT_MS,
        fn: async (send) => {
          await send("Accessibility.enable").catch(() => {});
          const res = (await send("Accessibility.getFullAXTree")) as {
            nodes?: RawAXNode[];
          };
          const nodes = Array.isArray(res?.nodes) ? res.nodes : [];
          const snapshotNodes = formatAriaSnapshot(nodes, limit);
          if (isIsolatedPage(page)) {
            const masked = maskAriaNodesFallback(snapshotNodes);
            state.unchecked = masked.some((node, idx) => node !== snapshotNodes[idx]);
            return masked;
          }
          return await maskAriaNodesViaCdp(send, snapshotNodes, { onUnchecked });
        },
      });
  return state.unchecked
    ? { nodes: formatted, note: "Field values were masked because this page could not be checked in time." }
    : { nodes: formatted };
}

export async function snapshotAiViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  timeoutMs?: number;
  maxChars?: number;
}): Promise<{ snapshot: string; truncated?: boolean; refs: RoleRefMap }> {
  const page = await getPageForTargetId({
    cdpUrl: opts.cdpUrl,
    targetId: opts.targetId,
  });
  ensurePageState(page);
  await ensureStickySecretFieldTracker(page);

  const snapshotTimeoutMs = Math.max(500, Math.min(60_000, Math.floor(opts.timeoutMs ?? 5000)));
  let snapshot = await withRendererDiagnosis({
    page,
    step: "ariaSnapshot",
    waitedMs: snapshotTimeoutMs,
    run: () => page.ariaSnapshot({ mode: "ai", timeout: snapshotTimeoutMs }),
  });
  const maxChars = opts.maxChars;
  const limit =
    typeof maxChars === "number" && Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : undefined;
  let truncated = false;
  if (limit && snapshot.length > limit) {
    snapshot = `${snapshot.slice(0, limit)}\n\n[...TRUNCATED - page too large]`;
    truncated = true;
  }

  const built = buildRoleSnapshotFromAiSnapshot(snapshot);
  storeRoleRefsForTarget({
    page,
    cdpUrl: opts.cdpUrl,
    targetId: opts.targetId,
    refs: built.refs,
    mode: "aria",
  });
  return truncated ? { snapshot, truncated, refs: built.refs } : { snapshot, refs: built.refs };
}

export async function snapshotRoleViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  selector?: string;
  frameSelector?: string;
  refsMode?: "role" | "aria";
  options?: RoleSnapshotOptions;
}): Promise<{
  snapshot: string;
  refs: Record<string, { role: string; name?: string; nth?: number }>;
  stats: { lines: number; chars: number; refs: number; interactive: number };
}> {
  const page = await getPageForTargetId({
    cdpUrl: opts.cdpUrl,
    targetId: opts.targetId,
  });
  ensurePageState(page);
  await ensureStickySecretFieldTracker(page);

  if (opts.refsMode === "aria") {
    // A frame needs no selector of its own: the whole-page snapshot already
    // descends into every frame and prefixes those refs with the frame they
    // came from (`(f2)e13`), so a frameSelector would be a second way of asking
    // for something already in the answer.
    if (opts.frameSelector?.trim()) {
      throw new Error(
        "refs=aria needs no frame selector: a snapshot already descends into every frame, and a ref inside one " +
          "carries its frame, such as (f2)e13. Snapshot the page and use those refs.",
      );
    }
    // A selector DOES something here, and refusing it cost a live run on
    // 2026-09-20: an agent working in the Google Cloud console could not ask
    // for one part of a very heavy page, so it fell back to reading the page
    // with small evaluate calls. Playwright will snapshot a locator's subtree
    // exactly as it snapshots a page, and the refs it hands back resolve
    // against the page the same way, so scoping is one locator away.
    const scope = opts.selector?.trim();
    const target = scope ? page.locator(scope) : page;
    const snapshot = await withRendererDiagnosis({
      page,
      step: "ariaSnapshot",
      waitedMs: 5000,
      run: () => target.ariaSnapshot({ mode: "ai", timeout: 5000 }),
    });
    const built = buildRoleSnapshotFromAiSnapshot(snapshot, opts.options);
    storeRoleRefsForTarget({
      page,
      cdpUrl: opts.cdpUrl,
      targetId: opts.targetId,
      refs: built.refs,
      mode: "aria",
    });
    // A filter that removes every element answers with why, not with nothing:
    // a blank snapshot reads as a page that cannot be seen.
    const explanation = emptyFilterExplanation(snapshot, built.refs, opts.options ?? {});
    return {
      snapshot: explanation ?? built.snapshot,
      refs: built.refs,
      stats: getRoleSnapshotStats(built.snapshot, built.refs),
    };
  }

  const frameSelector = opts.frameSelector?.trim() || "";
  const selector = opts.selector?.trim() || "";
  const locator = frameSelector
    ? selector
      ? page.frameLocator(frameSelector).locator(selector)
      : page.frameLocator(frameSelector).locator(":root")
    : selector
      ? page.locator(selector)
      : page.locator(":root");

  const ariaSnapshot = await locator.ariaSnapshot();
  const built = buildRoleSnapshotFromAriaSnapshot(ariaSnapshot ?? "", opts.options);
  storeRoleRefsForTarget({
    page,
    cdpUrl: opts.cdpUrl,
    targetId: opts.targetId,
    refs: built.refs,
    frameSelector: frameSelector || undefined,
    mode: "role",
  });
  return {
    snapshot: built.snapshot,
    refs: built.refs,
    stats: getRoleSnapshotStats(built.snapshot, built.refs),
  };
}

export async function navigateViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  url: string;
  timeoutMs?: number;
  ssrfPolicy?: SsrFPolicy;
}): Promise<{ url: string }> {
  const isRetryableNavigateError = (err: unknown): boolean => {
    const msg = typeof err === "string" ? err.toLowerCase() : err instanceof Error ? err.message.toLowerCase() : "";
    return msg.includes("frame has been detached") || msg.includes("target page, context or browser has been closed");
  };

  const url = (opts.url ?? "").trim();
  if (!url) {
    throw new Error("url is required");
  }
  await assertBrowserNavigationAllowed({
    url,
    ...withBrowserNavigationPolicy(opts.ssrfPolicy),
  });
  const timeout = Math.max(1000, Math.min(120_000, opts.timeoutMs ?? DEFAULT_BROWSER_OPERATION_TIMEOUT_MS));
  let page = await getPageForTargetId(opts);
  ensurePageState(page);
  await ensureStickySecretFieldTracker(page, { skipExistingFrames: true });
  const navigate = async () => await page.goto(url, { timeout });
  let response;
  try {
    response = await navigate();
  } catch (err) {
    if (!isRetryableNavigateError(err)) {
      throw err;
    }
    // Extension relays can briefly drop CDP during renderer swaps/navigation.
    // Force a clean reconnect, then retry once on the refreshed page handle.
    await forceDisconnectPlaywrightForTarget({
      cdpUrl: opts.cdpUrl,
      targetId: opts.targetId,
      reason: "retry navigate after detached frame",
    }).catch(() => {});
    page = await getPageForTargetId(opts);
    ensurePageState(page);
    await ensureStickySecretFieldTracker(page, { skipExistingFrames: true });
    response = await navigate();
  }
  await assertBrowserNavigationRedirectChainAllowed({
    request: response?.request(),
    ...withBrowserNavigationPolicy(opts.ssrfPolicy),
  });
  const finalUrl = page.url();
  await assertBrowserNavigationResultAllowed({
    url: finalUrl,
    ...withBrowserNavigationPolicy(opts.ssrfPolicy),
  });
  return { url: finalUrl };
}

export async function resizeViewportViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  width: number;
  height: number;
}): Promise<void> {
  const page = await getPageForTargetId(opts);
  ensurePageState(page);
  await page.setViewportSize({
    width: Math.max(1, Math.floor(opts.width)),
    height: Math.max(1, Math.floor(opts.height)),
  });
}

export async function closePageViaPlaywright(opts: { cdpUrl: string; targetId?: string }): Promise<void> {
  const page = await getPageForTargetId(opts);
  ensurePageState(page);
  await page.close();
}

export async function pdfViaPlaywright(opts: { cdpUrl: string; targetId?: string }): Promise<{ buffer: Buffer }> {
  const page = await getPageForTargetId(opts);
  ensurePageState(page);
  const buffer = await page.pdf({ printBackground: true });
  return { buffer };
}
