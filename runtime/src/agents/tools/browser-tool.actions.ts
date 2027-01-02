import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { maskAriaNodesFallback } from "../../browser/cdp.aria-mask.js";
import { browserAct, browserConsoleMessages } from "../../browser/client-actions.js";
import { browserSnapshot, browserTabs } from "../../browser/client.js";
import { resolveBrowserConfig, resolveProfile } from "../../browser/config.js";
import { DEFAULT_AI_SNAPSHOT_MAX_CHARS } from "../../browser/constants.js";
import { describeOpenTabs } from "../../browser/errors.js";
import { maskKeyShapes, maskNodeKeyShapes } from "../../browser/key-shapes.js";
import { getBrowserProfileCapabilities } from "../../browser/profile-capabilities.js";
import { maskSecretValues, type SecretFieldProbe } from "../../browser/secret-fields.js";
import { resolveBrowserActionTransportTimeoutMs } from "../../browser/timeouts.js";
import { loadConfig } from "../../config/config.js";
import { wrapExternalContent } from "../../security/external-content.js";
import { imageResultFromFile, jsonResult } from "./common.js";

const browserToolActionDeps = {
  browserAct,
  browserConsoleMessages,
  browserSnapshot,
  browserTabs,
  imageResultFromFile,
  loadConfig,
};

export const __testing = {
  setDepsForTest(
    overrides: Partial<{
      browserAct: typeof browserAct;
      browserConsoleMessages: typeof browserConsoleMessages;
      browserSnapshot: typeof browserSnapshot;
      browserTabs: typeof browserTabs;
      imageResultFromFile: typeof imageResultFromFile;
      loadConfig: typeof loadConfig;
    }> | null,
  ) {
    browserToolActionDeps.browserAct = overrides?.browserAct ?? browserAct;
    browserToolActionDeps.browserConsoleMessages = overrides?.browserConsoleMessages ?? browserConsoleMessages;
    browserToolActionDeps.browserSnapshot = overrides?.browserSnapshot ?? browserSnapshot;
    browserToolActionDeps.browserTabs = overrides?.browserTabs ?? browserTabs;
    browserToolActionDeps.imageResultFromFile = overrides?.imageResultFromFile ?? imageResultFromFile;
    browserToolActionDeps.loadConfig = overrides?.loadConfig ?? loadConfig;
  },
};

type BrowserProxyRequest = (opts: {
  method: string;
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  timeoutMs?: number;
  profile?: string;
  /** True only for full agent-visible snapshots whose refs the agent may later act on. */
  rememberRefs?: boolean;
  /** Do not escalate an unserved route to the whole protocol: the caller falls back itself. */
  holdToProxy?: boolean;
}) => Promise<unknown>;

function wrapBrowserExternalJson(params: {
  kind: "snapshot" | "console" | "tabs";
  payload: unknown;
  includeWarning?: boolean;
}): { wrappedText: string; safeDetails: Record<string, unknown> } {
  const extractedText = JSON.stringify(params.payload, null, 2);
  const wrappedText = wrapExternalContent(extractedText, {
    source: "browser",
    includeWarning: params.includeWarning ?? true,
  });
  return {
    wrappedText,
    safeDetails: {
      ok: true,
      externalContent: {
        untrusted: true,
        source: "browser",
        kind: params.kind,
        wrapped: true,
      },
    },
  };
}

/**
 * Leads a result with the runtime's note that this call relaunched the
 * profile's browser because its settings changed (#853). The note is the
 * runtime's own, so it stays outside the untrusted page-content wrapper.
 */
function withBrowserRelaunchNotice(result: AgentToolResult<unknown>, notice: unknown): AgentToolResult<unknown> {
  if (typeof notice !== "string" || !notice) {
    return result;
  }
  return { ...result, content: [{ type: "text", text: notice }, ...result.content] };
}

function formatTabsToolResult(tabs: unknown[]): AgentToolResult<unknown> {
  const wrapped = wrapBrowserExternalJson({
    kind: "tabs",
    payload: { tabs },
    includeWarning: false,
  });
  const content: AgentToolResult<unknown>["content"] = [{ type: "text", text: wrapped.wrappedText }];
  return {
    content,
    details: { ...wrapped.safeDetails, tabCount: tabs.length },
  };
}

function formatConsoleToolResult(result: { targetId?: string; messages?: unknown[] }): AgentToolResult<unknown> {
  const wrapped = wrapBrowserExternalJson({
    kind: "console",
    payload: result,
    includeWarning: false,
  });
  return {
    content: [{ type: "text" as const, text: wrapped.wrappedText }],
    details: {
      ...wrapped.safeDetails,
      targetId: typeof result.targetId === "string" ? result.targetId : undefined,
      messageCount: Array.isArray(result.messages) ? result.messages.length : undefined,
    },
  };
}

function isChromeStaleTargetError(profile: string | undefined, err: unknown): boolean {
  if (!profile) {
    return false;
  }
  if (profile === "user") {
    const msg = String(err);
    return msg.includes("404:") && msg.includes("tab not found");
  }
  const cfg = browserToolActionDeps.loadConfig();
  const resolved = resolveBrowserConfig(cfg.browser, cfg);
  const browserProfile = resolveProfile(resolved, profile);
  if (!browserProfile || !getBrowserProfileCapabilities(browserProfile).usesChromeMcp) {
    return false;
  }
  const msg = String(err);
  return msg.includes("404:") && msg.includes("tab not found");
}

function stripTargetIdFromActRequest(
  request: Parameters<typeof browserAct>[1],
): Parameters<typeof browserAct>[1] | null {
  const targetId = typeof request.targetId === "string" ? request.targetId.trim() : undefined;
  if (!targetId) {
    return null;
  }
  const retryRequest = { ...request };
  delete retryRequest.targetId;
  return retryRequest as Parameters<typeof browserAct>[1];
}

function canRetryChromeActWithoutTargetId(request: Parameters<typeof browserAct>[1]): boolean {
  const typedRequest = request as Partial<Record<"kind" | "action", unknown>>;
  const kind =
    typeof typedRequest.kind === "string"
      ? typedRequest.kind
      : typeof typedRequest.action === "string"
        ? typedRequest.action
        : "";
  return kind === "hover" || kind === "scrollIntoView" || kind === "wait";
}

export async function executeTabsAction(params: {
  baseUrl?: string;
  profile?: string;
  proxyRequest: BrowserProxyRequest | null;
}): Promise<AgentToolResult<unknown>> {
  const { baseUrl, profile, proxyRequest } = params;
  if (proxyRequest) {
    const result = await proxyRequest({
      method: "GET",
      path: "/tabs",
      profile,
    });
    const tabs = (result as { tabs?: unknown[] }).tabs ?? [];
    return formatTabsToolResult(tabs);
  }
  const tabs = await browserToolActionDeps.browserTabs(baseUrl, { profile });
  return formatTabsToolResult(tabs);
}

const WHOLE_PAGE_SNAPSHOT_SELECTOR = /^(?:body|html|:root)$/i;

/** Treat whole-page CSS selectors as unscoped on Sidekick snapshots without a frame. */
export function normalizeSidekickSnapshotSelector(
  selector: string | undefined,
  frame: string | undefined,
): string | undefined {
  if (!selector || frame) {
    return selector;
  }
  return WHOLE_PAGE_SNAPSHOT_SELECTOR.test(selector) ? undefined : selector;
}

export async function executeSnapshotAction(params: {
  input: Record<string, unknown>;
  baseUrl?: string;
  profile?: string;
  proxyRequest: BrowserProxyRequest | null;
  /** Masks the value of every secret field in the snapshot handed back (see browser-tool.secrets.ts). */
  secretProbe?: SecretFieldProbe;
  /** True when `proxyRequest` targets a person's browser through the Sidekick extension. */
  isExtensionNode?: boolean;
}): Promise<AgentToolResult<unknown>> {
  const { input, baseUrl, profile, proxyRequest } = params;
  const snapshotDefaults = browserToolActionDeps.loadConfig().browser?.snapshotDefaults;
  const requestedFormat: "ai" | "aria" | undefined =
    input.snapshotFormat === "ai" || input.snapshotFormat === "aria" ? input.snapshotFormat : undefined;
  const refs: "aria" | "role" | undefined = input.refs === "aria" || input.refs === "role" ? input.refs : undefined;
  // Raw ARIA snapshots contain inspection-only Chrome AX node ids (ax123).
  // Any request for action refs must use the AI snapshot contract, which
  // returns refs that the subsequent act call can resolve.
  const format: "ai" | "aria" | undefined = refs ? "ai" : requestedFormat;
  const mode: "efficient" | undefined =
    input.mode === "efficient"
      ? "efficient"
      : format !== "aria" && snapshotDefaults?.mode === "efficient"
        ? "efficient"
        : undefined;
  const labels = typeof input.labels === "boolean" ? input.labels : undefined;
  const hasMaxChars = Object.hasOwn(input, "maxChars");
  const targetId = typeof input.targetId === "string" ? input.targetId.trim() : undefined;
  const limit = typeof input.limit === "number" && Number.isFinite(input.limit) ? input.limit : undefined;
  const maxChars =
    typeof input.maxChars === "number" && Number.isFinite(input.maxChars) && input.maxChars > 0
      ? Math.floor(input.maxChars)
      : undefined;
  const interactive = typeof input.interactive === "boolean" ? input.interactive : undefined;
  const compact = typeof input.compact === "boolean" ? input.compact : undefined;
  const depth = typeof input.depth === "number" && Number.isFinite(input.depth) ? input.depth : undefined;
  const rawSelector = typeof input.selector === "string" ? input.selector.trim() : undefined;
  const frame = typeof input.frame === "string" ? input.frame.trim() : undefined;
  const selector = params.isExtensionNode ? normalizeSidekickSnapshotSelector(rawSelector, frame) : rawSelector;
  const resolvedMaxChars =
    format === "ai"
      ? hasMaxChars
        ? maxChars
        : mode === "efficient"
          ? undefined
          : DEFAULT_AI_SNAPSHOT_MAX_CHARS
      : hasMaxChars
        ? maxChars
        : undefined;
  const snapshotQuery = {
    ...(format ? { format } : {}),
    targetId,
    limit,
    ...(typeof resolvedMaxChars === "number" ? { maxChars: resolvedMaxChars } : {}),
    refs,
    interactive,
    compact,
    depth,
    selector,
    frame,
    labels,
    mode,
  };
  const snapshot = proxyRequest
    ? ((await proxyRequest({
        method: "GET",
        path: "/snapshot",
        profile,
        query: snapshotQuery,
        rememberRefs: !selector && !frame && depth === undefined && limit === undefined,
      })) as Awaited<ReturnType<typeof browserSnapshot>>)
    : await browserToolActionDeps.browserSnapshot(baseUrl, {
        ...snapshotQuery,
        profile,
      });
  if (snapshot.format === "ai") {
    const extractedText = params.secretProbe
      ? (await maskSecretValues(snapshot.snapshot ?? "", params.secretProbe, snapshot.targetId || targetId)).snapshot
      : (snapshot.snapshot ?? "");
    const safeUrl = params.secretProbe && snapshot.url ? maskKeyShapes(snapshot.url) : snapshot.url;
    const wrappedSnapshot = wrapExternalContent(extractedText, {
      source: "browser",
      includeWarning: true,
    });
    const safeDetails = {
      ok: true,
      format: snapshot.format,
      targetId: snapshot.targetId,
      url: safeUrl,
      truncated: snapshot.truncated,
      stats: snapshot.stats,
      refs: snapshot.refs ? Object.keys(snapshot.refs).length : undefined,
      labels: snapshot.labels,
      labelsCount: snapshot.labelsCount,
      labelsSkipped: snapshot.labelsSkipped,
      imagePath: snapshot.imagePath,
      imageType: snapshot.imageType,
      externalContent: {
        untrusted: true,
        source: "browser",
        kind: "snapshot",
        format: "ai",
        wrapped: true,
      },
    };
    if (labels && snapshot.imagePath) {
      return withBrowserRelaunchNotice(
        await browserToolActionDeps.imageResultFromFile({
          label: "browser:snapshot",
          path: snapshot.imagePath,
          extraText: wrappedSnapshot,
          details: safeDetails,
        }),
        snapshot.browserRelaunched,
      );
    }
    return withBrowserRelaunchNotice(
      {
        content: [{ type: "text" as const, text: wrappedSnapshot }],
        details: safeDetails,
      },
      snapshot.browserRelaunched,
    );
  }
  {
    const { browserRelaunched, ...rest } = snapshot;
    const safeUrl = params.secretProbe && rest.url ? maskKeyShapes(rest.url) : rest.url;
    // The raw accessibility nodes carry a field's value and have no actionable ref to ask the page about, so
    // where the browser does not mask its own snapshot every value-role node's value is masked.
    const payload = params.secretProbe
      ? {
          ...rest,
          ...(safeUrl !== undefined ? { url: safeUrl } : {}),
          nodes: maskNodeKeyShapes(maskAriaNodesFallback(rest.nodes)),
        }
      : rest;
    const wrapped = wrapBrowserExternalJson({
      kind: "snapshot",
      payload,
    });
    return withBrowserRelaunchNotice(
      {
        content: [{ type: "text" as const, text: wrapped.wrappedText }],
        details: {
          ...wrapped.safeDetails,
          format: "aria",
          targetId: snapshot.targetId,
          url: safeUrl,
          nodeCount: snapshot.nodes.length,
          externalContent: {
            untrusted: true,
            source: "browser",
            kind: "snapshot",
            format: "aria",
            wrapped: true,
          },
        },
      },
      browserRelaunched,
    );
  }
}

export async function executeConsoleAction(params: {
  input: Record<string, unknown>;
  baseUrl?: string;
  profile?: string;
  proxyRequest: BrowserProxyRequest | null;
}): Promise<AgentToolResult<unknown>> {
  const { input, baseUrl, profile, proxyRequest } = params;
  const level = typeof input.level === "string" ? input.level.trim() : undefined;
  const targetId = typeof input.targetId === "string" ? input.targetId.trim() : undefined;
  if (proxyRequest) {
    const result = (await proxyRequest({
      method: "GET",
      path: "/console",
      profile,
      query: {
        level,
        targetId,
      },
    })) as { ok?: boolean; targetId?: string; messages?: unknown[] };
    return formatConsoleToolResult(result);
  }
  const result = await browserToolActionDeps.browserConsoleMessages(baseUrl, {
    level,
    targetId,
    profile,
  });
  return formatConsoleToolResult(result);
}

function textGoneOnlyWait(request: Parameters<typeof browserAct>[1]): string | null {
  const typed = request as Partial<
    Record<"kind" | "text" | "textGone" | "selector" | "url" | "loadState" | "fn", unknown>
  >;
  if (typed.kind !== "wait" || typeof typed.textGone !== "string") {
    return null;
  }
  const textGone = typed.textGone.trim();
  if (!textGone) {
    return null;
  }
  if (typed.text || typed.selector || typed.url || typed.loadState || typed.fn) {
    return null;
  }
  return textGone;
}

/**
 * Older Sidekick extension builds (before the `to be hidden` branch in
 * `toAIFriendlyError`) misclassified a timed-out `waitFor({ state: "hidden" })`
 * whose call log said `locator resolved to ...` as a hidden, covered or
 * unreachable element. Translate that misleading sentence back to a clear
 * `textGone` timeout without touching real refusals (paused, consent, etc.).
 */
function rewriteMisleadingTextGoneError(request: Parameters<typeof browserAct>[1], err: unknown): Error | null {
  const textGone = textGoneOnlyWait(request);
  if (!textGone) {
    return null;
  }
  const message = err instanceof Error ? err.message : String(err);
  if (!/is on the page(?:,?\s*but\s+(?:hidden|cannot be acted on))/i.test(message)) {
    return null;
  }
  return new Error(
    `Timed out waiting for "${textGone}" to disappear: it is still visible on the page. ` +
      `Take a snapshot to see where it still appears.`,
    err instanceof Error ? { cause: err } : undefined,
  );
}

export async function executeActAction(params: {
  request: Parameters<typeof browserAct>[1];
  baseUrl?: string;
  profile?: string;
  proxyRequest: BrowserProxyRequest | null;
  /** Toward a person's browser: hold the relay off for this act, as `relay: false` does for a call. */
  holdToProxy?: boolean;
}): Promise<AgentToolResult<unknown>> {
  const { request, baseUrl, profile, proxyRequest } = params;
  try {
    const result = proxyRequest
      ? await proxyRequest({
          method: "POST",
          path: "/act",
          profile,
          body: request,
          timeoutMs: resolveBrowserActionTransportTimeoutMs(request),
          ...(params.holdToProxy ? { holdToProxy: true } : {}),
        })
      : await browserToolActionDeps.browserAct(baseUrl, request, {
          profile,
        });
    return jsonResult(result);
  } catch (err) {
    const rewrittenTextGone = rewriteMisleadingTextGoneError(request, err);
    if (rewrittenTextGone) {
      throw rewrittenTextGone;
    }
    if (isChromeStaleTargetError(profile, err)) {
      const retryRequest = stripTargetIdFromActRequest(request);
      const tabs = proxyRequest
        ? ((
            (await proxyRequest({
              method: "GET",
              path: "/tabs",
              profile,
            })) as { tabs?: unknown[] }
          ).tabs ?? [])
        : await browserToolActionDeps.browserTabs(baseUrl, { profile }).catch(() => []);
      // Some user-browser targetIds can go stale between snapshots and actions.
      // Only retry safe read-only actions, and only when exactly one tab remains attached.
      if (retryRequest && canRetryChromeActWithoutTargetId(request) && tabs.length === 1) {
        try {
          const retryResult = proxyRequest
            ? await proxyRequest({
                method: "POST",
                path: "/act",
                profile,
                body: retryRequest,
                timeoutMs: resolveBrowserActionTransportTimeoutMs(retryRequest),
              })
            : await browserToolActionDeps.browserAct(baseUrl, retryRequest, {
                profile,
              });
          return jsonResult(retryResult);
        } catch {
          // Fall through to explicit stale-target guidance.
        }
      }
      if (!tabs.length) {
        throw new Error(
          `No browser tabs found for profile="${profile}". Make sure the configured Chromium-based browser (v144+) is running and has open tabs, then retry.`,
          { cause: err },
        );
      }
      const staleId = typeof request.targetId === "string" ? request.targetId.trim() : "";
      const openTabs = (tabs as Array<{ targetId?: unknown; url?: unknown } | null>)
        .filter((tab): tab is { targetId: string; url?: unknown } => typeof tab?.targetId === "string")
        .map((tab) => ({ targetId: tab.targetId, url: typeof tab.url === "string" ? tab.url : undefined }));
      throw new Error(
        `tab not found: ${staleId ? `"${staleId}" is` : "the tab this act used is"} not an open tab in profile "${profile}" ` +
          `(its tab ids can go stale between snapshots). ${describeOpenTabs(openTabs)} ` +
          `Run action=tabs profile="${profile}" and use one of the returned targetIds.`,
        { cause: err },
      );
    }
    throw err;
  }
}
