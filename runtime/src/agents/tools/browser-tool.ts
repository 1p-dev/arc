import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { withAgentBrowserExecution } from "../../browser/agent-activity.js";
import type { CdpRelayEndpoint } from "../../browser/cdp-relay/endpoint.js";
import { runWithReattach } from "../../browser/cdp-relay/reattach.js";
import {
  ensureCdpRelayEndpointForNode,
  getCdpRelayEndpointForNode,
  stopCdpRelayEndpointForNode,
  type CdpRelayNodeInvoke,
} from "../../browser/cdp-relay/registry.js";
import { isInsideManagedBrowserRoots } from "../../browser/chrome-mcp-orphans.js";
import { listChromeMcpSessions, type ChromeMcpSessionInfo } from "../../browser/chrome-mcp.js";
import {
  browserAct,
  browserArmDialog,
  browserArmFileChooser,
  browserNavigate,
  browserPdfSave,
  browserScreenshotAction,
} from "../../browser/client-actions.js";
import { fetchBrowserJson } from "../../browser/client-fetch.js";
import {
  browserCloseTab,
  browserCreateProfile,
  browserDeleteProfile,
  browserFocusTab,
  browserOpenTab,
  browserProfiles,
  browserStart,
  browserStatus,
  browserStop,
  browserTabs,
} from "../../browser/client.js";
import { resolveBrowserConfig, resolveProfile } from "../../browser/config.js";
import { DEFAULT_PLAYER_ONE_BROWSER_PROFILE_NAME } from "../../browser/constants.js";
import { createBrowserControlContext, getBrowserControlState } from "../../browser/control-service.js";
import { describeTabNotFound } from "../../browser/errors.js";
import {
  finishBrowserLogin,
  getBrowserLoginStatus,
  humanLoginSessionRecoveryHint,
  isBrowserLoginActive,
  startBrowserLogin,
  startBrowserObserve,
  touchBrowserObserve,
} from "../../browser/human-login.js";
import type { LocateContext } from "../../browser/locate/locate.runtime.js";
import { DEFAULT_UPLOAD_DIR, resolveExistingPathsWithinRoot } from "../../browser/paths.js";
import { getBrowserProfileCapabilities } from "../../browser/profile-capabilities.js";
import { applyBrowserProxyPaths, persistBrowserProxyFiles } from "../../browser/proxy-files.js";
import { cdpRelayProfileName } from "../../browser/relay-profiles.js";
import type { NativeBrowserRuntimeInfo } from "../../browser/server-context.js";
import {
  claimTrackedTargetForSession,
  trackSessionBrowserTab,
  untrackSessionBrowserTab,
} from "../../browser/session-tab-registry.js";
import {
  chatBelongsInPersonsBrowser,
  chatIsLiveInPersonsBrowser,
  chooseSidekickBrowserNodeForChat,
  noteChatWorkedInPersonsBrowser,
} from "../../browser/sidekick-browser-choice.js";
import { DEFAULT_BROWSER_TRANSPORT_TIMEOUT_MS, resolveBrowserTransportTimeoutMs } from "../../browser/timeouts.js";
import { normalizeLegacyBrowserProfileName, normalizeLegacySidekickErrorCode } from "../../canon/legacy-names.js";
import { resolvePlayerOneManagedBrowserRoots } from "../../canon/paths.js";
import { loadConfig } from "../../config/config.js";
import { NODE_BROWSER_CDP_COMMAND } from "../../infra/node-commands.js";
import { sidekickChatToken } from "../../infra/sidekick-chat-token.js";
import { isSidekickBrowserSurfaceNode, SIDEKICK_CAPTURE_SHAPE_CAP } from "../../infra/sidekick-contract.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  getProjectDefaultBrowserProfile,
  linkProjectBrowserProfile,
  listProjectBrowserProfiles,
  removeBrowserProfileBindings,
  setProjectDefaultBrowserProfile,
  unlinkProjectBrowserProfile,
} from "../../projects/browser-profiles.js";
import { getSessionProjectId } from "../../projects/store.js";
import { DEFAULT_IMAGE_MAX_DIMENSION_PX } from "../image-sanitization.js";
import { resolveImageSanitizationLimits } from "../model-image-limits.js";
import {
  executeActAction,
  executeConsoleAction,
  executeSnapshotAction,
  executeTabsAction,
} from "./browser-tool.actions.js";
import { executeGoalAct, isGoalRequest } from "./browser-tool.goal.js";
import { executeExpectedAct, executeLocateAct, isLocateRequest, readExpectation } from "./browser-tool.locate.js";
import { runOnBrowserNode } from "./browser-tool.node-queue.js";
import { executeRead, readQuestion } from "./browser-tool.read.js";
import { BrowserToolSchema } from "./browser-tool.schema.js";
import { browserScreenshotBody, browserScreenshotNote } from "./browser-tool.screenshot.js";
import { createSecretProbe } from "./browser-tool.secrets.js";
import { type AnyAgentTool, imageResultFromFile, jsonResult, readStringParam } from "./common.js";
import { callGatewayTool } from "./gateway.js";
import { listNodes, resolveNodeIdFromList, selectDefaultNodeFromList, type NodeListNode } from "./nodes-utils.js";
import { type OperatorDeviceTurn, resolveOperatorDeviceRefusal } from "./policy/operator-devices.js";
import { PlatformRefusalError } from "./tool-refusal.js";

function listNativeBrowserRuntimes(): NativeBrowserRuntimeInfo[] {
  // An inventory read never starts the browser control service or a browser.
  if (!getBrowserControlState()) {
    return [];
  }
  return createBrowserControlContext().listNativeRuntimes();
}

const browserToolDeps = {
  browserAct,
  browserArmDialog,
  browserArmFileChooser,
  browserCloseTab,
  browserCreateProfile,
  browserDeleteProfile,
  browserFocusTab,
  browserNavigate,
  browserOpenTab,
  browserPdfSave,
  browserProfiles,
  browserScreenshotAction,
  browserStart,
  browserStatus,
  browserStop,
  finishBrowserLogin,
  getBrowserLoginStatus,
  getProjectDefaultBrowserProfile,
  getSessionProjectId,
  imageResultFromFile,
  loadConfig,
  listChromeMcpSessions,
  listNativeBrowserRuntimes,
  listNodes,
  linkProjectBrowserProfile,
  listProjectBrowserProfiles,
  removeBrowserProfileBindings,
  setProjectDefaultBrowserProfile,
  startBrowserLogin,
  startBrowserObserve,
  touchBrowserObserve,
  unlinkProjectBrowserProfile,
  isBrowserLoginActive,
  callGatewayTool,
  browserTabs,
  claimTrackedTargetForSession,
  trackSessionBrowserTab,
  untrackSessionBrowserTab,
  // The relay's own transport: one browser route, run against the loopback CDP
  // endpoint this runtime serves for a person's browser.
  fetchBrowserJson,
  // The wait before a relay is attached again after the extension took the tab back.
  relayPause: (ms: number) => new Promise<void>((done) => setTimeout(done, ms)),
};

const log = createSubsystemLogger("browser").child("claim");

function toPublicBrowserSession(session: ChromeMcpSessionInfo) {
  const owned =
    typeof session.userDataDir === "string" &&
    isInsideManagedBrowserRoots(resolvePlayerOneManagedBrowserRoots(), session.userDataDir);
  return {
    kind: "chrome-mcp-session" as const,
    profile: session.profile,
    transportPid: session.transportPid,
    createdAtMs: session.createdAtMs,
    lastUsedAtMs: session.lastUsedAtMs,
    ageMs: session.ageMs,
    idleMs: session.idleMs,
    ready: session.ready,
    activeCalls: session.activeCalls,
    owned,
    held: null,
    stoppable: owned && session.ready && session.activeCalls === 0,
  };
}

/**
 * The managed profile's own browser, in the same inventory (#621). Before this
 * the list held chrome-mcp sessions only, so an agent asked to shed load read an
 * empty list and concluded, correctly by its own rules, that nothing was safe to
 * stop while an idle managed Chrome held the memory.
 */
function toPublicManagedBrowser(runtime: NativeBrowserRuntimeInfo, loginActive: boolean) {
  const owned = isInsideManagedBrowserRoots(resolvePlayerOneManagedBrowserRoots(), runtime.userDataDir);
  const held = runtime.visualBackend ? "visible-browser" : loginActive ? "human-login" : null;
  return {
    kind: "managed-browser" as const,
    profile: runtime.profile,
    transportPid: null,
    createdAtMs: runtime.startedAtMs,
    lastUsedAtMs: runtime.lastUsedAtMs,
    ageMs: runtime.ageMs,
    idleMs: runtime.idleMs,
    ready: true,
    activeCalls: runtime.activeCalls,
    owned,
    held,
    stoppable: owned && held === null && runtime.activeCalls === 0,
  };
}

export const __testing = {
  setDepsForTest(
    overrides: Partial<{
      browserAct: typeof browserAct;
      browserArmDialog: typeof browserArmDialog;
      browserArmFileChooser: typeof browserArmFileChooser;
      browserCloseTab: typeof browserCloseTab;
      browserCreateProfile: typeof browserCreateProfile;
      browserDeleteProfile: typeof browserDeleteProfile;
      browserFocusTab: typeof browserFocusTab;
      browserNavigate: typeof browserNavigate;
      browserOpenTab: typeof browserOpenTab;
      browserPdfSave: typeof browserPdfSave;
      browserProfiles: typeof browserProfiles;
      browserScreenshotAction: typeof browserScreenshotAction;
      browserStart: typeof browserStart;
      browserStatus: typeof browserStatus;
      browserStop: typeof browserStop;
      finishBrowserLogin: typeof finishBrowserLogin;
      getBrowserLoginStatus: typeof getBrowserLoginStatus;
      getProjectDefaultBrowserProfile: typeof getProjectDefaultBrowserProfile;
      getSessionProjectId: typeof getSessionProjectId;
      imageResultFromFile: typeof imageResultFromFile;
      loadConfig: typeof loadConfig;
      listNodes: typeof listNodes;
      listChromeMcpSessions: typeof listChromeMcpSessions;
      listNativeBrowserRuntimes: typeof listNativeBrowserRuntimes;
      linkProjectBrowserProfile: typeof linkProjectBrowserProfile;
      listProjectBrowserProfiles: typeof listProjectBrowserProfiles;
      removeBrowserProfileBindings: typeof removeBrowserProfileBindings;
      setProjectDefaultBrowserProfile: typeof setProjectDefaultBrowserProfile;
      startBrowserLogin: typeof startBrowserLogin;
      startBrowserObserve: typeof startBrowserObserve;
      touchBrowserObserve: typeof touchBrowserObserve;
      unlinkProjectBrowserProfile: typeof unlinkProjectBrowserProfile;
      isBrowserLoginActive: typeof isBrowserLoginActive;
      callGatewayTool: typeof callGatewayTool;
      browserTabs: typeof browserTabs;
      claimTrackedTargetForSession: typeof claimTrackedTargetForSession;
      trackSessionBrowserTab: typeof trackSessionBrowserTab;
      untrackSessionBrowserTab: typeof untrackSessionBrowserTab;
      fetchBrowserJson: typeof fetchBrowserJson;
      relayPause: (ms: number) => Promise<void>;
    }> | null,
  ) {
    browserToolDeps.browserAct = overrides?.browserAct ?? browserAct;
    browserToolDeps.relayPause = overrides?.relayPause ?? ((ms) => new Promise<void>((done) => setTimeout(done, ms)));
    browserToolDeps.browserArmDialog = overrides?.browserArmDialog ?? browserArmDialog;
    browserToolDeps.browserArmFileChooser = overrides?.browserArmFileChooser ?? browserArmFileChooser;
    browserToolDeps.browserCloseTab = overrides?.browserCloseTab ?? browserCloseTab;
    browserToolDeps.browserCreateProfile = overrides?.browserCreateProfile ?? browserCreateProfile;
    browserToolDeps.browserDeleteProfile = overrides?.browserDeleteProfile ?? browserDeleteProfile;
    browserToolDeps.browserFocusTab = overrides?.browserFocusTab ?? browserFocusTab;
    browserToolDeps.browserNavigate = overrides?.browserNavigate ?? browserNavigate;
    browserToolDeps.browserOpenTab = overrides?.browserOpenTab ?? browserOpenTab;
    browserToolDeps.browserPdfSave = overrides?.browserPdfSave ?? browserPdfSave;
    browserToolDeps.browserProfiles = overrides?.browserProfiles ?? browserProfiles;
    browserToolDeps.browserScreenshotAction = overrides?.browserScreenshotAction ?? browserScreenshotAction;
    browserToolDeps.browserStart = overrides?.browserStart ?? browserStart;
    browserToolDeps.browserStatus = overrides?.browserStatus ?? browserStatus;
    browserToolDeps.browserStop = overrides?.browserStop ?? browserStop;
    browserToolDeps.finishBrowserLogin = overrides?.finishBrowserLogin ?? finishBrowserLogin;
    browserToolDeps.getBrowserLoginStatus = overrides?.getBrowserLoginStatus ?? getBrowserLoginStatus;
    browserToolDeps.getProjectDefaultBrowserProfile =
      overrides?.getProjectDefaultBrowserProfile ?? getProjectDefaultBrowserProfile;
    browserToolDeps.getSessionProjectId = overrides?.getSessionProjectId ?? getSessionProjectId;
    browserToolDeps.imageResultFromFile = overrides?.imageResultFromFile ?? imageResultFromFile;
    browserToolDeps.loadConfig = overrides?.loadConfig ?? loadConfig;
    browserToolDeps.listNodes = overrides?.listNodes ?? listNodes;
    browserToolDeps.listChromeMcpSessions = overrides?.listChromeMcpSessions ?? listChromeMcpSessions;
    browserToolDeps.listNativeBrowserRuntimes = overrides?.listNativeBrowserRuntimes ?? listNativeBrowserRuntimes;
    browserToolDeps.linkProjectBrowserProfile = overrides?.linkProjectBrowserProfile ?? linkProjectBrowserProfile;
    browserToolDeps.listProjectBrowserProfiles = overrides?.listProjectBrowserProfiles ?? listProjectBrowserProfiles;
    browserToolDeps.removeBrowserProfileBindings =
      overrides?.removeBrowserProfileBindings ?? removeBrowserProfileBindings;
    browserToolDeps.setProjectDefaultBrowserProfile =
      overrides?.setProjectDefaultBrowserProfile ?? setProjectDefaultBrowserProfile;
    browserToolDeps.startBrowserLogin = overrides?.startBrowserLogin ?? startBrowserLogin;
    browserToolDeps.startBrowserObserve = overrides?.startBrowserObserve ?? startBrowserObserve;
    browserToolDeps.touchBrowserObserve = overrides?.touchBrowserObserve ?? touchBrowserObserve;
    browserToolDeps.unlinkProjectBrowserProfile = overrides?.unlinkProjectBrowserProfile ?? unlinkProjectBrowserProfile;
    browserToolDeps.isBrowserLoginActive = overrides?.isBrowserLoginActive ?? isBrowserLoginActive;
    browserToolDeps.callGatewayTool = overrides?.callGatewayTool ?? callGatewayTool;
    browserToolDeps.browserTabs = overrides?.browserTabs ?? browserTabs;
    browserToolDeps.claimTrackedTargetForSession =
      overrides?.claimTrackedTargetForSession ?? claimTrackedTargetForSession;
    browserToolDeps.trackSessionBrowserTab = overrides?.trackSessionBrowserTab ?? trackSessionBrowserTab;
    browserToolDeps.untrackSessionBrowserTab = overrides?.untrackSessionBrowserTab ?? untrackSessionBrowserTab;
    browserToolDeps.fetchBrowserJson = overrides?.fetchBrowserJson ?? fetchBrowserJson;
  },
  /**
   * Which node an untargeted or targeted browser call lands on. Exposed so the
   * rule that a person's own browser is never the automatic choice can be held
   * against the same table as the gateway's copy of this resolver, rather than
   * inferred from whichever action happens to route through it.
   */
  resolveBrowserNodeTarget: (params: Parameters<typeof resolveBrowserNodeTarget>[0]) =>
    resolveBrowserNodeTarget(params),
};

function readOptionalTargetAndTimeout(params: Record<string, unknown>) {
  const targetId = typeof params.targetId === "string" ? params.targetId.trim() : undefined;
  const timeoutMs =
    typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs) ? params.timeoutMs : undefined;
  return { targetId, timeoutMs };
}

function readTargetUrlParam(params: Record<string, unknown>) {
  return readStringParam(params, "targetUrl") ?? readStringParam(params, "url", { required: true, label: "targetUrl" });
}

const LEGACY_BROWSER_ACT_REQUEST_KEYS = [
  "targetId",
  "ref",
  "doubleClick",
  "button",
  "modifiers",
  "text",
  "submit",
  "slowly",
  "key",
  "delayMs",
  "startRef",
  "endRef",
  "values",
  "fields",
  "width",
  "height",
  "timeMs",
  "textGone",
  "selector",
  "url",
  "loadState",
  "fn",
  "timeoutMs",
  "find",
  "steps",
  "expect",
  "goal",
  "doneWhen",
  "inputs",
  "sites",
] as const;

function readActRequestParam(params: Record<string, unknown>) {
  const requestParam = params.request;
  if (requestParam && typeof requestParam === "object") {
    return requestParam as Parameters<typeof browserAct>[1];
  }

  const kind = readStringParam(params, "kind");
  // A sequence carries its kinds per step, and a goal has none: both are acts without one.
  if (!kind && !Array.isArray(params.steps) && typeof params.goal !== "string") {
    return undefined;
  }

  const request: Record<string, unknown> = kind ? { kind } : {};
  for (const key of LEGACY_BROWSER_ACT_REQUEST_KEYS) {
    if (!Object.hasOwn(params, key)) {
      continue;
    }
    request[key] = params[key];
  }
  return request as Parameters<typeof browserAct>[1];
}

type BrowserProxyFile = {
  path: string;
  base64: string;
  mimeType?: string;
};

type BrowserProxyResult = {
  result: unknown;
  files?: BrowserProxyFile[];
};

const DEFAULT_BROWSER_PROXY_TIMEOUT_MS = DEFAULT_BROWSER_TRANSPORT_TIMEOUT_MS;
const BROWSER_PROXY_GATEWAY_TIMEOUT_SLACK_MS = 5_000;

type BrowserNodeTarget = {
  nodeId: string;
  label?: string;
};

function isBrowserNode(node: NodeListNode) {
  const caps = Array.isArray(node.caps) ? node.caps : [];
  const commands = Array.isArray(node.commands) ? node.commands : [];
  return caps.includes("browser") || commands.includes("browser.proxy");
}

async function resolveBrowserNodeTarget(params: {
  requestedNode?: string;
  target?: "sandbox" | "host" | "node";
  sandboxBridgeUrl?: string;
  /** Which chat is asking, which is how the rule below knows whose browser. */
  agentSessionKey?: string;
  /**
   * Who the turn is, for whether it may work in the operator's own browser.
   * Absent, it is read from `agentSessionKey` alone.
   */
  operatorDeviceTurn?: OperatorDeviceTurn;
}): Promise<BrowserNodeTarget | null> {
  // Every node here is a browser on one of the operator's paired devices. A
  // turn that is not theirs never gets one: naming one is refused, and the
  // automatic choice stays on this instance's managed browsers.
  const deviceRefusal = resolveOperatorDeviceRefusal(
    params.operatorDeviceTurn ?? { sessionKey: params.agentSessionKey },
    "browser",
  );
  if (deviceRefusal) {
    if (params.target === "node" || params.requestedNode) {
      throw new PlatformRefusalError(deviceRefusal);
    }
    return null;
  }
  const cfg = browserToolDeps.loadConfig();
  const policy = cfg.gateway?.nodes?.browser;
  const mode = policy?.mode ?? "auto";
  if (mode === "off") {
    if (params.target === "node" || params.requestedNode) {
      throw new Error("Node browser proxy is disabled (gateway.nodes.browser.mode=off).");
    }
    return null;
  }
  if (params.sandboxBridgeUrl?.trim() && params.target !== "node" && !params.requestedNode) {
    return null;
  }
  if (params.target && params.target !== "node") {
    // Somebody asked for a managed browser by name. That is a legitimate
    // choice, but if the person is sitting in their own browser it is worth
    // saying which one this went to rather than letting them assume.
    if (chatIsLiveInPersonsBrowser(params.agentSessionKey)) {
      const store = ranInStore.getStore();
      if (store) {
        store.note =
          `This did NOT run in the person's own browser: the call asked for target="${params.target}", which is ` +
          "a managed browser on this instance. Leave target out to work in the browser they are sitting in front of.";
      }
    }
    return null;
  }
  if (mode === "manual" && params.target !== "node" && !params.requestedNode) {
    return null;
  }

  const nodes = await browserToolDeps.listNodes({});
  const browserNodes = nodes.filter((node) => node.connected && isBrowserNode(node));
  if (browserNodes.length === 0) {
    if (params.target === "node" || params.requestedNode) {
      throw new Error("No connected browser-capable nodes.");
    }
    // Nothing is connected -- but the panel may have opened a moment ago and
    // its extension may still be on its way. Live on mai, 2026-09-20: the
    // first call after opening the panel answered with a managed browser's
    // empty tab list and said nothing about why, and an empty answer that does
    // not explain itself is how an agent comes to tell somebody they have no
    // tabs open. This used to return before the question was even asked.
    if (chatIsLiveInPersonsBrowser(params.agentSessionKey)) {
      const store = ranInStore.getStore();
      if (store) {
        store.note =
          "This did NOT run in the person's own browser: this chat is open in its Sidekick panel, but that " +
          "browser's extension is not connected to this instance yet. It usually arrives within a few seconds of " +
          "the panel opening. Say what you were going to do and try once more rather than treating this answer " +
          "as theirs.";
      }
    }
    return null;
  }

  // Naming a node reaches it whatever surface it is, so the whole set answers
  // here: a person who writes `node=brave-on-windows`, or an operator who sets
  // `gateway.nodes.browser.node` to it, has asked for their own browser.
  const requested = params.requestedNode?.trim() || policy?.node?.trim();
  if (requested) {
    const nodeId = resolveNodeIdFromList(browserNodes, requested, false);
    const node = browserNodes.find((entry) => entry.nodeId === nodeId);
    return { nodeId, label: node?.displayName ?? node?.remoteIp ?? nodeId };
  }

  // Nobody named a node, so this is the automatic choice -- and the first
  // question it asks is whether the person is talking to us FROM a browser we
  // can reach. If they are, that browser is where their page work belongs: it
  // is the tab in front of them, already signed in as them, and they are there
  // to be asked. `browser/sidekick-browser-choice.ts` holds the rule, what ties a
  // panel to a node, and what it refuses to guess.
  const theirBrowser = chooseSidekickBrowserNodeForChat({
    sessionKey: params.agentSessionKey,
    browserNodes,
  });
  if (theirBrowser.node) {
    const node = theirBrowser.node;
    // Remembered, so the conversation goes on here when the panel moves to
    // another chat, and refreshed by each call so a long run is one run.
    noteChatWorkedInPersonsBrowser(params.agentSessionKey, node.nodeId);
    if (theirBrowser.continued) {
      const store = ranInStore.getStore();
      if (store) {
        store.note =
          "This chat is no longer the one open in that browser's Sidekick panel, so they may not be watching it: " +
          "the call went there because this conversation was already working in it.";
      }
    }
    return { nodeId: node.nodeId, label: node.displayName ?? node.remoteIp ?? node.nodeId };
  }

  // It declined, and WHY is worth saying out loud whenever a person's browser
  // was paired and did not get the work. Discarding it is how an agent came to
  // snapshot a managed browser on 2026-09-20 and only notice because the pages
  // in it were somebody else's. The rule is not changed by this; what changes
  // is that the caller can tell what happened and say so, or name the browser.
  const theirs = browserNodes.filter((node) => isSidekickBrowserSurfaceNode(node));
  if (theirs.length === 0 && theirBrowser.reason === "none-connected") {
    // They ARE in their browser -- the panel is open on this chat -- and its
    // extension has not finished connecting. Live on mai, 2026-09-20: the
    // first call after opening the panel went to a managed browser, answered
    // with an empty tab list, and said nothing about why. An empty answer that
    // explains itself is the difference between waiting a moment and
    // concluding the person has no tabs open.
    const store = ranInStore.getStore();
    if (store) {
      store.note =
        "This did NOT run in the person's own browser: this chat is open in its Sidekick panel, but that browser's " +
        "extension is not connected to this instance yet. It usually arrives within a few seconds of the panel " +
        "opening. Say what you were going to do and try once more rather than treating this answer as theirs.";
    }
  }
  if (theirs.length > 0) {
    const named = theirs.map((node) => node.displayName ?? node.nodeId).join(", ");
    const store = ranInStore.getStore();
    if (store) {
      store.note =
        theirBrowser.reason === "several-connected"
          ? `This did NOT run in the person's own browser: ${theirs.length} of their browsers are paired (${named}), ` +
            "so Player One did not guess which one they are sitting at. Name one with node=<id|name> to work in it."
          : `This did NOT run in the person's own browser, although ${named} is paired: this chat is not open in its ` +
            "Sidekick side panel, which is the only thing that says the person is in front of it. Ask them to open " +
            "this chat in the panel, or name the browser with node=<id|name>.";
    }
  }

  // They are not, so a person's own browser is not the automatic choice and
  // never was (`infra/sidekick-contract.ts`). `target="node"` still reaches one,
  // but only when no headless browser node could serve the call instead: an
  // instance that had a node host yesterday must keep being routed to it the
  // day somebody installs the extension.
  const candidates = browserNodes.filter((node) => !isSidekickBrowserSurfaceNode(node));
  const pool = candidates.length > 0 ? candidates : params.target === "node" ? browserNodes : [];

  const selected = selectDefaultNodeFromList(pool, {
    preferLocalMac: false,
    fallback: "none",
  });

  if (params.target === "node") {
    if (selected) {
      return {
        nodeId: selected.nodeId,
        label: selected.displayName ?? selected.remoteIp ?? selected.nodeId,
      };
    }
    // The count is the pool's, not every browser-capable node's: a refusal that
    // counted the browsers it would never have chosen would send the caller
    // looking for an ambiguity that is not there.
    throw new Error(
      `Multiple browser-capable nodes connected (${pool.length}). Set gateway.nodes.browser.node or pass node=<id>.`,
    );
  }

  if (mode === "manual") {
    return null;
  }

  if (selected) {
    return {
      nodeId: selected.nodeId,
      label: selected.displayName ?? selected.remoteIp ?? selected.nodeId,
    };
  }
  return null;
}

async function callBrowserProxy(params: {
  nodeId: string;
  method: string;
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  timeoutMs?: number;
  profile?: string;
  /** Which chat is asking (`sidekickChatToken`), for a person's own browser. */
  chat?: string;
  /** One call at a time to this node: the person's own browser serves one tab at a time (browser-tool.node-queue.ts). */
  serial?: boolean;
}): Promise<BrowserProxyResult> {
  const proxyTimeoutMs =
    typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs)
      ? Math.max(1, Math.floor(params.timeoutMs))
      : DEFAULT_BROWSER_PROXY_TIMEOUT_MS;
  const gatewayTimeoutMs = proxyTimeoutMs + BROWSER_PROXY_GATEWAY_TIMEOUT_SLACK_MS;
  const invoke = () =>
    browserToolDeps.callGatewayTool<{ payloadJSON?: string; payload?: string }>(
      "node.invoke",
      { timeoutMs: gatewayTimeoutMs },
      {
        nodeId: params.nodeId,
        command: "browser.proxy",
        params: {
          method: params.method,
          path: params.path,
          query: params.query,
          body: params.body,
          timeoutMs: proxyTimeoutMs,
          profile: params.profile,
          ...(params.chat ? { chat: params.chat } : {}),
        },
        idempotencyKey: crypto.randomUUID(),
      },
    );
  const payload = params.serial ? await runOnBrowserNode(params.nodeId, invoke) : await invoke();
  const parsed =
    payload?.payload ??
    (typeof payload?.payloadJSON === "string" && payload.payloadJSON
      ? (JSON.parse(payload.payloadJSON) as BrowserProxyResult)
      : null);
  if (!parsed || typeof parsed !== "object" || !("result" in parsed)) {
    throw new Error("browser proxy failed");
  }
  return parsed;
}

/**
 * The extension's own word for "I do not serve that route".
 *
 * It is the one refusal that names a gap the relay closes, and taking it from
 * the extension rather than keeping a list of routes here is deliberate: a list
 * drawn on this side is exactly the hole the ruling of 2026-09-20 warned about,
 * and it would go stale the first time either half grew a route.
 */
const SIDEKICK_UNKNOWN_COMMAND = "SIDEKICK_UNKNOWN_COMMAND";

/**
 * Which browser this call went to, carried from where that is decided to the
 * one place every result passes through.
 *
 * On 2026-09-20 a transcript could not be read afterwards: the only thing
 * separating a run in the operator's own browser from one in this instance's
 * managed browser was the SHAPE of the targetId -- a tab id written out, or
 * thirty-two hex digits -- and reading it wrong turned a run that never
 * touched their machine into a claim that it had. An agent has no better way
 * of knowing than a reader does, so it can say in good faith that it worked in
 * their browser when it did not.
 *
 * `AsyncLocalStorage` rather than a variable in scope, because two tool calls
 * in one turn interleave and a shared variable would hand one call's answer to
 * the other. The label is the node's display name, which is what the standing
 * line and every refusal already call it, so all three agree.
 */
type RanIn = { label: string | null; note: string | null };
const ranInStore = new AsyncLocalStorage<RanIn>();

/** The trusted half of the answer: a line of ours, outside anything a page wrote. */
function sayWhichBrowser(result: AgentToolResult<unknown>, where: RanIn): AgentToolResult<unknown> {
  const lines = [
    ...(where.label ? [`This ran in ${where.label}, the person's own browser.`] : []),
    ...(where.note ? [where.note] : []),
  ];
  if (lines.length === 0) {
    return result;
  }
  const details =
    result.details && typeof result.details === "object" && !Array.isArray(result.details)
      ? {
          ...(result.details as Record<string, unknown>),
          ...(where.label ? { browser: where.label } : {}),
          ...(where.note ? { routing: where.note } : {}),
        }
      : result.details;
  return {
    ...result,
    content: [...(result.content ?? []), { type: "text" as const, text: lines.join(" ") }],
    details,
  };
}

/**
 * A node error's own code, which is how a `SIDEKICK_` refusal travels.
 *
 * The gateway keeps the node's error whole under `details.nodeError` and also
 * renders it into the message as `CODE: sentence`; read the structured half
 * first and fall back to the rendered one, so a refusal is recognised either
 * way. Codes only, never the sentence: the sentence is the person's own words.
 */
function readNodeErrorCode(err: unknown): string {
  const details = err && typeof err === "object" ? (err as { details?: unknown }).details : undefined;
  const nodeError =
    details && typeof details === "object" ? (details as { nodeError?: { code?: unknown } }).nodeError : undefined;
  const structured = typeof nodeError?.code === "string" ? nodeError.code.trim() : "";
  if (structured) {
    return structured;
  }
  const message = err instanceof Error ? err.message : String(err);
  return /^([A-Z][A-Z0-9_]{2,}):\s/.exec(message)?.[1] ?? "";
}

function withoutLeadingCode(message: string, code: string): string {
  const prefix = `${code}: `;
  return code && message.startsWith(prefix) ? message.slice(prefix.length) : message;
}

/**
 * `browser.cdp` over the gateway, in the shape the relay registry expects.
 *
 * `callGatewayTool` throws where `NodeRegistry.invoke` answers, so the throw is
 * turned back into the node's own `{ok: false, error}`: that is what carries a
 * `SIDEKICK_` code intact through the relay and out to the agent as itself,
 * instead of arriving as a broken socket.
 */
function createBrowserNodeInvoke(nodeId: string): CdpRelayNodeInvoke {
  return async ({ command, params, timeoutMs, idempotencyKey }) => {
    const nodeTimeoutMs = timeoutMs ?? DEFAULT_BROWSER_PROXY_TIMEOUT_MS;
    try {
      const payload = await browserToolDeps.callGatewayTool<{ payload?: unknown; payloadJSON?: string | null }>(
        "node.invoke",
        { timeoutMs: nodeTimeoutMs + BROWSER_PROXY_GATEWAY_TIMEOUT_SLACK_MS },
        {
          nodeId,
          command,
          params,
          timeoutMs: nodeTimeoutMs,
          idempotencyKey,
        },
      );
      return {
        ok: true,
        payload: payload?.payload,
        payloadJSON: payload?.payloadJSON ?? null,
      };
    } catch (err) {
      const code = readNodeErrorCode(err);
      const message = err instanceof Error ? err.message : String(err);
      // An Easy Rider build's refusal code reads as the Sidekick one it now is;
      // the message loses the code as the node wrote it.
      return {
        ok: false,
        error: { code: normalizeLegacySidekickErrorCode(code), message: withoutLeadingCode(message, code) },
      };
    }
  };
}

/** One attached browser, as the tool holds it for the length of a call. */
type BrowserRelaySession = {
  /** The runtime-owned profile that names the relay's endpoint. */
  profile: string;
  endpoint: CdpRelayEndpoint;
  /** What the person's browser is called, for anything they will read. */
  label: string;
};

/**
 * Refuse the routes a person's own browser has no answer for, by name.
 *
 * v1 works in the tab they attached and only there, so none of these is a
 * capability the relay is withholding: there is no second tab to focus and no
 * tab of ours to close. Refusing here rather than letting `/json/new` come back
 * 404 is the difference between a sentence and an HTTP status.
 */
const BROWSER_RELAY_REFUSED_ACTIONS = new Map<string, string>([
  ["open", "it works in the tab the person attached and opens none of its own"],
  ["focus", "it serves that one tab, which is already the one in front of them"],
  ["close", "the person's tabs are theirs to close"],
]);

/**
 * Is this node a person's own browser, and does it relay the protocol?
 *
 * Asked once per attachment rather than per call, and only when no endpoint is
 * up yet. A headless node host is refused here instead of being sent a verb it
 * does not serve, because "that is a headless browser host" is something the
 * caller can act on and `SIDEKICK_UNKNOWN_COMMAND` from a node host is not.
 */
async function assertNodeRelaysCdp(nodeId: string, label: string): Promise<void> {
  const nodes = await browserToolDeps.listNodes({});
  const node = nodes.find((entry) => entry.nodeId === nodeId);
  if (!node) {
    throw new Error(`Node "${label}" is no longer connected.`);
  }
  if (!isSidekickBrowserSurfaceNode(node)) {
    throw new Error(
      `relay drives a person's own browser, and "${label}" is a headless browser host. ` +
        "Drop relay, or name their browser with node=<id|name>.",
    );
  }
  const commands = Array.isArray(node.commands) ? node.commands : [];
  if (!commands.includes(NODE_BROWSER_CDP_COMMAND)) {
    throw new Error(
      `"${label}" does not relay the DevTools protocol. Update Sidekick in that browser, ` +
        "or drop relay to use the routes its extension serves itself.",
    );
  }
}

/**
 * Attach to the person's browser, or join the attachment that is already up.
 *
 * Attaching is what raises their prompt and puts the browser's debugging banner
 * up, so it happens once and the endpoint stays for the calls that follow: a
 * snapshot and the click that uses its refs are one piece of work to the person
 * watching, not two consents.
 */
async function openBrowserRelay(params: {
  nodeTarget: BrowserNodeTarget;
  agentSessionKey?: string;
  /** The person's tab the request names, as their extension's tab id; the node picks when absent. */
  tabId?: number;
}): Promise<BrowserRelaySession> {
  const { nodeId } = params.nodeTarget;
  const label = params.nodeTarget.label ?? nodeId;
  if (!getCdpRelayEndpointForNode(nodeId)) {
    await assertNodeRelaysCdp(nodeId, label);
  }
  const ownerSessionKey = params.agentSessionKey?.trim();
  const endpoint = await ensureCdpRelayEndpointForNode({
    nodeId,
    label,
    invoke: createBrowserNodeInvoke(nodeId),
    ...(ownerSessionKey ? { ownerSessionKey } : {}),
    ...(params.tabId === undefined ? {} : { tabId: params.tabId }),
  });
  return { profile: cdpRelayProfileName(nodeId), endpoint, label };
}

/**
 * One browser route, run against the relay's own loopback endpoint.
 *
 * Deliberately the SAME request shape the node proxy takes, because both are
 * the runtime's own route contract (`browser/routes/`): one carries it to the
 * extension and this one hands it to the dispatcher in this process, whose
 * profile happens to be a person's browser. That is what lets every action
 * below stay exactly as it is, and what lets a refused proxy call be reissued
 * over the relay without the caller knowing which path it took.
 */
async function callBrowserRelay(params: {
  profile: string;
  method: string;
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  timeoutMs?: number;
}): Promise<unknown> {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params.query ?? {})) {
    if (value === undefined || key === "profile") {
      continue;
    }
    search.set(key, String(value));
  }
  // Last, and never from the caller: the profile IS the attachment here, and a
  // query the caller composed must not be able to point this call at another
  // browser on this instance.
  search.set("profile", params.profile);
  return await browserToolDeps.fetchBrowserJson<unknown>(`${params.path}?${search.toString()}`, {
    method: params.method,
    ...(params.body === undefined ? {} : { body: JSON.stringify(params.body) }),
    timeoutMs:
      typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs)
        ? Math.max(1, Math.floor(params.timeoutMs))
        : DEFAULT_BROWSER_PROXY_TIMEOUT_MS,
  });
}

/** The route request shape both paths to a person's browser take. */
type BrowserRouteRequest = {
  method: string;
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  timeoutMs?: number;
};

/** The `targetId` a route request names, in its query or its body. */
function routeRequestTargetId(request: BrowserRouteRequest): string | undefined {
  const fromQuery = request.query?.targetId;
  if (typeof fromQuery === "string" && fromQuery.trim()) {
    return fromQuery.trim();
  }
  const body = request.body;
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const fromBody = (body as Record<string, unknown>).targetId;
    if (typeof fromBody === "string" && fromBody.trim()) {
      return fromBody.trim();
    }
  }
  return undefined;
}

/**
 * The person's tab a request names, as their extension's own tab id, or
 * undefined when it names none or names something else.
 *
 * Two namespaces meet on the relay. The extension's tab list names a tab by
 * its tab id written out (`"1234"`), and that is the `targetId` an agent holds;
 * the relay's Playwright knows the same tab only by its protocol target id,
 * thirty-two hex digits. Sent across as it stands, a live tab's id reads back
 * "tab not found" (reported from mai on 2026-10-02 as a scoped snapshot
 * rejecting a live tab id), so the relay attaches the tab by this id and the
 * request is rewritten to the target id before it reaches a route.
 */
function sidekickTabIdNamedBy(request: BrowserRouteRequest): number | undefined {
  return sidekickTabIdOf(routeRequestTargetId(request));
}

function sidekickTabIdOf(targetId: string | undefined): number | undefined {
  return targetId && /^\d+$/.test(targetId) ? Number(targetId) : undefined;
}

/** The request with its `targetId` replaced wherever it carried one. */
function withRouteTargetId(request: BrowserRouteRequest, targetId: string): BrowserRouteRequest {
  const body = request.body;
  const bodyNames =
    body && typeof body === "object" && !Array.isArray(body) && "targetId" in (body as Record<string, unknown>);
  return {
    ...request,
    ...(request.query && "targetId" in request.query ? { query: { ...request.query, targetId } } : {}),
    ...(bodyNames ? { body: { ...(body as Record<string, unknown>), targetId } } : {}),
  };
}

/** A route result naming the relay's target, renamed to the tab id the caller used. */
function withResultTargetId(result: unknown, from: string, to: string): unknown {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return result;
  }
  const record = result as Record<string, unknown>;
  return record.targetId === from ? { ...record, targetId: to } : result;
}

/**
 * A "tab not found" from a route on the relay, said as what was checked.
 *
 * The relay holds ONE of the person's tabs, so a route's "not an open tab in
 * this profile" only means the id is not that tab. Left as it is, it reads as
 * a closed tab and lists the relay's protocol id, which is no id the agent can
 * use anywhere else.
 */
function describeRelayTabMismatch(session: BrowserRelaySession, named: string): Error {
  const holding = session.endpoint.tabId === undefined ? "" : ` (tab ${session.endpoint.tabId})`;
  return new Error(
    `"${named}" is not the tab the DevTools relay to ${session.label} is attached to${holding}. ` +
      "That says nothing about whether it is open: list their tabs (action tabs) and pass a targetId from that list.",
  );
}

/**
 * A failure over a relay that has since ended, said as what it is.
 *
 * Playwright's own words for a browser that went are about targets and
 * contexts, and none of them names the person who pressed Stop. The endpoint
 * knows why it closed, so that reason is what the agent reads.
 */
function describeRelayFailure(session: BrowserRelaySession, err: unknown): Error {
  if (!session.endpoint.closed) {
    return err instanceof Error ? err : new Error(String(err));
  }
  return new Error(
    `The DevTools relay to ${session.label} ended: ${session.endpoint.closedReason ?? "closed"}. ` +
      "Ask again to reach that browser; the person is prompted before it attaches.",
    err instanceof Error ? { cause: err } : undefined,
  );
}

async function persistProxyFiles(files: BrowserProxyFile[] | undefined) {
  return await persistBrowserProxyFiles(files);
}

function applyProxyPaths(result: unknown, mapping: Map<string, string>) {
  applyBrowserProxyPaths(result, mapping);
}

function resolveBrowserBaseUrl(params: {
  target?: "sandbox" | "host";
  sandboxBridgeUrl?: string;
  allowHostControl?: boolean;
  allowProjectHostControl?: boolean;
}): string | undefined {
  const cfg = loadConfig();
  const resolved = resolveBrowserConfig(cfg.browser, cfg);
  const normalizedSandbox = params.sandboxBridgeUrl?.trim() ?? "";
  const target = params.target ?? (normalizedSandbox ? "sandbox" : "host");

  if (target === "sandbox") {
    if (!normalizedSandbox) {
      throw new Error(
        'Sandbox browser is unavailable. Enable agents.defaults.sandbox.browser.enabled or use target="host" if allowed.',
      );
    }
    return normalizedSandbox.replace(/\/$/, "");
  }

  if (params.allowHostControl === false && params.allowProjectHostControl !== true) {
    throw new Error("Host browser control is disabled by sandbox policy.");
  }
  if (!resolved.enabled) {
    throw new Error("Browser control is disabled. Set browser.enabled=true in ~/.1p/1p.json.");
  }
  return undefined;
}

/**
 * The profile a call names, with the default profile's pre-rename names
 * (`openclaw`, `easy`) read as `player-one`: a skill, note or scheduled task
 * written before the rename names it so, and this instance's config already
 * reads those profiles under the new name. A node keeps its own profile
 * names and may run an older build, so a call bound for one is left alone.
 */
function readProfileParam(
  profile: string | undefined,
  node: string | undefined,
  target: string | undefined,
): string | undefined {
  if (!profile || node || target === "node") {
    return profile;
  }
  const current = normalizeLegacyBrowserProfileName(profile);
  if (current !== profile) {
    createSubsystemLogger("browser").debug("a call named the default profile by a pre-rename name; read as player-one");
  }
  return current;
}

function resolveConfiguredHostProfileRoute(profileName: string | undefined) {
  if (!profileName) {
    return null;
  }
  const cfg = browserToolDeps.loadConfig();
  const resolved = resolveBrowserConfig(cfg.browser, cfg);
  const profile = resolveProfile(resolved, profileName);
  if (!profile) {
    return null;
  }
  const capabilities = getBrowserProfileCapabilities(profile);
  return { requiresLocalHost: capabilities.usesChromeMcp };
}

const BROWSER_PROFILE_ADMIN_ACTIONS = new Set([
  "create_profile",
  "delete_profile",
  "link_profile",
  "unlink_profile",
  "set_default_profile",
  "observe",
  "start_login",
  "login_status",
  "finish_login",
]);

const BROWSER_HUMAN_CONTROL_INSPECTION_ACTIONS = new Set([
  "status",
  "profiles",
  "tabs",
  "snapshot",
  "screenshot",
  "console",
]);

function requireProfileName(profile: string | undefined): string {
  if (!profile) {
    throw new Error("profile required");
  }
  return profile.toLowerCase();
}

async function assertHostBrowserProfile(profile: string): Promise<void> {
  const cfg = browserToolDeps.loadConfig();
  const resolved = resolveBrowserConfig(cfg.browser, cfg);
  if (resolveProfile(resolved, profile)) {
    return;
  }
  const profiles = await browserToolDeps.browserProfiles(undefined);
  if (!profiles.some((entry) => entry.name === profile)) {
    throw new Error(`browser profile "${profile}" was not found`);
  }
}

export function createBrowserTool(opts?: {
  sandboxBridgeUrl?: string;
  allowHostControl?: boolean;
  agentSessionKey?: string;
  /**
   * Who the run is (`tools/policy/operator-devices.ts`). Absent, it is read
   * from the session key alone, with no owner verdict.
   */
  operatorDeviceTurn?: OperatorDeviceTurn;
  /** The turn act's find and steps run their locator for (private-repo/1p/plans/browser-locate/). */
  locate?: LocateContext;
}): AnyAgentTool {
  const operatorDeviceTurn: OperatorDeviceTurn = opts?.operatorDeviceTurn ?? { sessionKey: opts?.agentSessionKey };
  // Screenshots are held to the turn's model's image limits, and the extension is asked for that size.
  const imageSanitization = resolveImageSanitizationLimits(opts?.locate?.config, {
    provider: opts?.locate?.modelProvider,
    id: opts?.locate?.modelId,
  });
  const targetDefault = opts?.sandboxBridgeUrl ? "sandbox" : "host";
  const hostHint =
    opts?.allowHostControl === false
      ? "Host access is limited to this Project's managed profiles."
      : "Host target allowed.";
  const tool: AnyAgentTool = {
    label: "Browser",
    name: "browser",
    description: [
      "Control persistent managed browsers, named profiles, human login handoffs, tabs, snapshots, screenshots and actions.",
      "Omit profile to use this Project's default browser profile, falling back to `player-one`.",
      "Profiles are instance-wide and may be linked to several Projects; agents sharing one profile also share its browser window, though not each other's tabs.",
      "Tabs belong to the chat that opened them, and to the sub-agents it spawned: addressing another chat's tab is refused, and omitting targetId gives you one of your own tabs (a new one when you have none). Tabs a person opened, or tabs left by an earlier gateway run, belong to nobody and stay usable by anyone.",
      "Use claim with a targetId to take a tab over from another chat when the operator wants this chat to continue on that page. Ask them before claiming and say which page it is: the other chat loses the tab, and if it is mid-task there it will find its page gone. Claiming a tab nobody owns needs no permission. A tab your own chat or one of its sub-agents already holds is yours already, so claiming it changes nothing and takenFromAnotherChat comes back false.",
      "When several Projects run browser work at the same time and the operator wants their windows kept apart as well as their tabs, give each Project its own profile with create_profile + link_profile + set_default_profile. Say first that each extra profile is a separate Chromium and costs roughly 200 MB of memory while it runs, so this suits a few busy Projects rather than every Project.",
      "Use sessions to inspect the warm host browsers without starting one: the managed profile's running browser and any cached chrome-mcp session, each with idleMs, activeCalls, owned and stoppable. Release one with stop and its profile; a stopped managed browser keeps its logins and relaunches on the next call. Idle browsers are also stopped automatically after the idle limit, sooner under memory pressure.",
      'A "tab not found" refusal names the cause (the id is not open, the browser stopped answering and was restarted, or the page stopped answering and was closed by the browser\'s recovery) and lists the open tabs; a page whose renderer is not answering fails a snapshot or screenshot within seconds with that diagnosis. Reload or close that tab instead of retrying the same call.',
      "Sandboxed agents may use `player-one` and profiles linked to this Project without broad host-browser access.",
      "Use create_profile, link_profile, set_default_profile and delete_profile to manage them.",
      "Routine browser work should stay unobserved. Use observe only when a person asks to watch, giving them a view-only noVNC link while automation continues on that same visible browser. Use start_login when they need mouse and keyboard control. During human control, status, tabs, snapshots, screenshots and console inspection remain available, but actions that could change the page are blocked. Player One's Hand back signal says the person is finished, releases the interaction lock and wakes this session; use finish_login when the person confirms through chat instead.",
      'For a new human-input handoff, load the browser-login skill before calling start_login. In Player One webchat, make panels available first (tools_load({ tools: ["panels"] }) if needed); after a new start_login returns, call panels({ action: "open", kind: "browser", title: "Browser", url: "<returned url>" }) before saying the browser is ready. A text reply or ordinary link does not open a tab. Exception: when a browser-control-request asks you to upgrade an already-open View only browser tab, call only start_login and do not open another tab; the existing tab upgrades automatically.',
      "start_login, observe and login_status return the persistent downloadDir and completed downloads with exact sourcePath values. Use login_status after a remote-browser download when the file must be inspected, processed or copied into a workspace.",
      'For the logged-in user browser on the local host, use profile="user". A supported Chromium-based browser (v144+) must be running. Use only when existing logins/cookies matter and the user is present.',
      'When a node-hosted browser proxy is available, the tool may auto-route to it. Pin a node with node=<id|name> or target="node".',
      "When the person is talking to you from their own browser (Sidekick in their Chrome, Brave or Edge), page work goes there on its own: the tab in front of them, signed in as them. They are asked before it is touched, may refuse, and see their browser's debugging banner while it is held. Every result from their browser carries browser=<its name>, so say which browser you worked in rather than assuming. Load sidekick-use before working there; tabs lists all of their tabs and a targetId from it works in another one, open, focus and close need a tick of their own, and stop lets go of their browser rather than stopping it.",
      "When using refs from snapshot (e.g. e12), keep the same tab: prefer passing targetId from the snapshot response into subsequent actions (act/click/type/etc).",
      'For actionable, self-resolving refs, use snapshotFormat="ai" with refs="aria" (Playwright aria-ref ids such as e12). snapshotFormat="aria" is inspection-only and returns raw Chrome AX node ids such as ax12, which cannot be passed to act. Requests containing refs are automatically normalised to snapshotFormat="ai".',
      'To click, type into or choose something, name it with act find instead of a ref ({kind:"click", find:"the Continue button under the delivery address"}), and use act steps for a login or a form (up to 8 steps in one call). Another model picks the element from the page, so you need no snapshot first; the result says what was pressed, and when it is not sure it presses nothing and lists the closest elements to pass as ref. Pick the mode by what you know: one obvious target, so act find with no snapshot first; a known flow or form, so steps with find, or steps with a ref for each when you already hold the refs (they run as one batch: never take a snapshot and then send single ref acts); an unfamiliar flow over several pages, so act goal and doneWhen (a decision model does a short task on one site in one call, at most 16 actions, never presses pay, order, send, delete or publish, hands those back with the snapshot, and reports every step). A click refused as covered means a pop-up or a prompt from the browser itself sits on it: dismiss what covers it (find and steps already try its dismiss control once) and click again; never get past it with evaluate. To confirm an act worked, add expect: what the page should then show ({kind:"click", find:"Add to cart", expect:"the cart shows 1 item"}); the result says yes, no or not sure without a snapshot. To read one thing from a page, ask it: {action:"snapshot", read:"the item total"} returns the passage that answers it, copied from the page, instead of the whole page. Take a full snapshot to read widely, and use ref when you already hold one. Avoid act:wait by default; use only in exceptional cases when no reliable UI state exists.',
      `target selects browser location (sandbox|host|node). Default: ${targetDefault}.`,
      hostHint,
    ].join(" "),
    parameters: BrowserToolSchema,
    execute: async (_toolCallId, args) => {
      const params = args as Record<string, unknown>;
      const action = readStringParam(params, "action", { required: true });
      const requestedNode = readStringParam(params, "node");
      let target = readStringParam(params, "target") as "sandbox" | "host" | "node" | undefined;
      const explicitProfile = readProfileParam(readStringParam(params, "profile"), requestedNode, target);
      const projectId = browserToolDeps.getSessionProjectId(opts?.agentSessionKey ?? "");
      const projectDefaultProfile = browserToolDeps.getProjectDefaultBrowserProfile(projectId) ?? undefined;
      const projectProfileBindings = browserToolDeps.listProjectBrowserProfiles(projectId);
      const projectProfileNames = new Set([
        DEFAULT_PLAYER_ONE_BROWSER_PROFILE_NAME,
        ...projectProfileBindings.map((entry) => entry.profileName.toLowerCase()),
      ]);
      const isProjectProfile = (profileName: string | undefined) =>
        Boolean(profileName && projectProfileNames.has(profileName.toLowerCase()));

      if (action === "sessions") {
        if (requestedNode || target === "node" || target === "sandbox") {
          throw new Error("sessions only supports the host browser.");
        }
        const sessions = browserToolDeps.listChromeMcpSessions();
        const managedBrowsers = browserToolDeps.listNativeBrowserRuntimes();
        const restrictToProject = opts?.allowHostControl === false;
        const visibleSessions = restrictToProject
          ? sessions.filter((entry) => isProjectProfile(entry.profile))
          : sessions;
        const visibleManagedBrowsers = restrictToProject
          ? managedBrowsers.filter((entry) => isProjectProfile(entry.profile))
          : managedBrowsers;
        return jsonResult({
          sessions: [
            ...visibleManagedBrowsers.map((runtime) =>
              toPublicManagedBrowser(runtime, browserToolDeps.isBrowserLoginActive(runtime.profile)),
            ),
            ...visibleSessions.map(toPublicBrowserSession),
          ],
          project: {
            id: projectId,
            defaultProfile: projectDefaultProfile ?? null,
            profiles: projectProfileBindings,
          },
        });
      }
      /**
       * Is the person sitting in a browser we can reach, for this chat?
       *
       * Asked HERE, before a profile is chosen, because a project's default
       * browser profile used to decide the question by accident: it set
       * `target = "host"`, and `resolveBrowserNodeTarget` returns at the first
       * sight of a target that is not "node" -- before it ever asks whose
       * browser this is. So on any project with a default profile, page work
       * went silently to a managed browser while the person sat in front of
       * their own, and the only way out was the `node=` nobody should have to
       * type. Found on mai, 2026-09-20, from an agent that had worked it out
       * for itself: "an oc_browser call with no node does not land on the
       * Sidekick-paired browser even when the standing line shows Sidekick".
       *
       * A profile the caller ASKED for still wins -- that is somebody naming a
       * managed browser on purpose. It is only the default, which nobody typed,
       * that yields to the person who is actually there.
       */
      // "Here" includes a conversation that was working in their browser a
      // moment ago: the panel follows their tabs, so presence on this chat
      // comes and goes, and a project default must not send a run that began
      // in their browser to a managed one halfway through (2026-09-21).
      const theirBrowserIsHere = chatBelongsInPersonsBrowser(opts?.agentSessionKey);
      let profile = explicitProfile;
      if (!profile && !requestedNode && target !== "sandbox" && target !== "node") {
        profile = projectDefaultProfile;
        if (profile && !target && !theirBrowserIsHere) {
          target = "host";
        }
      }

      if (requestedNode && target && target !== "node") {
        throw new Error('node is only supported with target="node".');
      }
      if (BROWSER_PROFILE_ADMIN_ACTIONS.has(action)) {
        if (requestedNode || target === "node" || target === "sandbox") {
          throw new Error(`${action} only supports the host browser.`);
        }
        if (opts?.allowHostControl === false) {
          throw new Error("Host browser control is disabled by sandbox policy.");
        }
        target = "host";
      }

      if (action === "profiles" && !target && !requestedNode) {
        target = "host";
      }

      if (action === "create_profile") {
        const name = requireProfileName(explicitProfile);
        const result = await browserToolDeps.browserCreateProfile(undefined, {
          name,
          color: readStringParam(params, "color"),
          cdpUrl: readStringParam(params, "cdpUrl"),
          userDataDir: readStringParam(params, "userDataDir"),
          driver:
            params.driver === "existing-session"
              ? "existing-session"
              : params.driver === "player-one"
                ? "player-one"
                : undefined,
        });
        const binding = browserToolDeps.linkProjectBrowserProfile({
          projectId,
          profileName: name,
          makeDefault: params.makeDefault === true,
        });
        return jsonResult({ ...result, projectId, binding });
      }
      if (action === "delete_profile") {
        const name = requireProfileName(explicitProfile);
        if (browserToolDeps.isBrowserLoginActive(name)) {
          throw new Error(`finish the human login session for profile "${name}" before deleting it`);
        }
        const result = await browserToolDeps.browserDeleteProfile(undefined, name);
        const bindingsRemoved = browserToolDeps.removeBrowserProfileBindings(name);
        return jsonResult({ ...result, bindingsRemoved });
      }
      if (action === "link_profile" || action === "set_default_profile") {
        const name = requireProfileName(explicitProfile);
        await assertHostBrowserProfile(name);
        const binding =
          action === "set_default_profile"
            ? browserToolDeps.setProjectDefaultBrowserProfile(projectId, name)
            : browserToolDeps.linkProjectBrowserProfile({
                projectId,
                profileName: name,
                makeDefault: params.makeDefault === true,
              });
        return jsonResult({ ok: true, projectId, binding });
      }
      if (action === "unlink_profile") {
        const name = requireProfileName(explicitProfile);
        return jsonResult({
          ok: true,
          projectId,
          profile: name,
          unlinked: browserToolDeps.unlinkProjectBrowserProfile(projectId, name),
        });
      }
      if (action === "start_login") {
        const name = requireProfileName(profile ?? DEFAULT_PLAYER_ONE_BROWSER_PROFILE_NAME);
        await assertHostBrowserProfile(name);
        return jsonResult(
          await browserToolDeps.startBrowserLogin({
            profile: name,
            startUrl:
              readStringParam(params, "startUrl") ??
              readStringParam(params, "targetUrl") ??
              readStringParam(params, "url"),
            agentSessionKey: opts?.agentSessionKey,
          }),
        );
      }
      if (action === "observe") {
        const name = requireProfileName(profile ?? DEFAULT_PLAYER_ONE_BROWSER_PROFILE_NAME);
        await assertHostBrowserProfile(name);
        return jsonResult(
          await browserToolDeps.startBrowserObserve({
            profile: name,
            startUrl:
              readStringParam(params, "startUrl") ??
              readStringParam(params, "targetUrl") ??
              readStringParam(params, "url"),
            agentSessionKey: opts?.agentSessionKey,
          }),
        );
      }
      if (action === "login_status") {
        const name = requireProfileName(profile ?? DEFAULT_PLAYER_ONE_BROWSER_PROFILE_NAME);
        return jsonResult(browserToolDeps.getBrowserLoginStatus(name) ?? { active: false, profile: name });
      }
      if (action === "finish_login") {
        const name = requireProfileName(profile ?? DEFAULT_PLAYER_ONE_BROWSER_PROFILE_NAME);
        return jsonResult(
          await browserToolDeps.finishBrowserLogin({
            profile: name,
            resumeAutomation: params.resumeAutomation !== false,
          }),
        );
      }

      if (
        profile &&
        browserToolDeps.isBrowserLoginActive(profile) &&
        !BROWSER_HUMAN_CONTROL_INSPECTION_ACTIONS.has(action)
      ) {
        throw new Error(
          `profile "${profile}" is in a human login session; inspection remains available. ${humanLoginSessionRecoveryHint(profile)}`,
        );
      }
      if (profile) {
        browserToolDeps.touchBrowserObserve(profile);
      }
      // Configured managed profiles default to the runtime host. A caller can
      // still select its sandbox explicitly for ordinary CDP profiles, while
      // existing-session profiles must remain on this local host.
      const configuredHostProfile = resolveConfiguredHostProfileRoute(profile);
      if (configuredHostProfile?.requiresLocalHost) {
        if (requestedNode || target === "node") {
          throw new Error(`profile="${profile}" only supports the local host browser.`);
        }
        if (target === "sandbox") {
          throw new Error(`profile="${profile}" cannot use the sandbox browser; use target="host" or omit target.`);
        }
        if (!target && !requestedNode) {
          target = "host";
        }
      } else if (profile && !target && !requestedNode && !(theirBrowserIsHere && !explicitProfile)) {
        // Same rule as above: a profile nobody typed does not get to decide
        // that the person in front of their own browser is not there.
        target = "host";
      }

      const effectiveHostProfile = profile ?? DEFAULT_PLAYER_ONE_BROWSER_PROFILE_NAME;
      if (
        target === "host" &&
        opts?.allowHostControl === false &&
        action !== "profiles" &&
        !isProjectProfile(effectiveHostProfile)
      ) {
        throw new Error(`browser profile "${effectiveHostProfile}" is not linked to this Project`);
      }

      const nodeTarget = await resolveBrowserNodeTarget({
        requestedNode: requestedNode ?? undefined,
        target,
        sandboxBridgeUrl: opts?.sandboxBridgeUrl,
        agentSessionKey: opts?.agentSessionKey,
        operatorDeviceTurn,
      });

      /**
       * A managed browser's profile is not a thing a person's browser has.
       *
       * The project default was still riding along after the routing picked
       * their browser, and the extension refused it by name:
       * `SIDEKICK_INVALID_PARAMS: This browser has one profile, "sidekick-browser"`.
       * The agent then did as that message said, passed `sidekick-browser`, and
       * got a MANAGED browser's error listing profiles that were not theirs --
       * two confusing messages for one wrong argument. Live on mai,
       * 2026-09-20, immediately after the routing itself was fixed.
       *
       * A profile the caller ASKED for is left alone, so naming one still
       * fails loudly rather than being silently dropped; it is only the
       * default, which nobody typed, that does not travel.
       */
      if (nodeTarget && !explicitProfile) {
        profile = undefined;
      }

      // Which path a call to a person's browser takes is decided per request,
      // not per caller. The extension answers what it serves in one round trip,
      // which is what Observe only can serve and what keeps the masking on, so
      // that is where every call starts; the one refusal that names a gap
      // (`SIDEKICK_UNKNOWN_COMMAND`) escalates to the whole protocol below. `relay`
      // survives only as an override for somebody debugging a browser: true
      // attaches from the first call, false holds to the extension's own routes
      // and lets its refusal through as itself. Ordinary work passes neither.
      const relayOverride = typeof params.relay === "boolean" ? params.relay : undefined;
      const wantsRelay = relayOverride === true;
      const holdToProxy = relayOverride === false;
      const relayRefusal = BROWSER_RELAY_REFUSED_ACTIONS.get(action);
      if (wantsRelay && !nodeTarget) {
        throw new Error(
          "relay drives a person's own browser (Sidekick in their Chrome, Brave or Edge), " +
            "and this chat is not reaching one. Name it with node=<id|name>.",
        );
      }
      if (wantsRelay && relayRefusal) {
        throw new Error(`${action} is not served over a person's own browser: ${relayRefusal}.`);
      }
      if (wantsRelay && explicitProfile) {
        throw new Error("profile names a browser on this instance, and relay drives the person's own. Drop one.");
      }

      // Asking what the state is must not seize a person's browser: a status
      // read that attached would put their debugging banner up to answer a
      // question about whether it is up. The attachment itself is the honest
      // answer and needs no round trip at all.
      if (nodeTarget && action === "status" && (wantsRelay || getCdpRelayEndpointForNode(nodeTarget.nodeId))) {
        const attached = getCdpRelayEndpointForNode(nodeTarget.nodeId);
        return jsonResult({
          ok: true,
          nodeId: nodeTarget.nodeId,
          browser: nodeTarget.label ?? nodeTarget.nodeId,
          attached: Boolean(attached),
          ...(attached
            ? {
                targetId: attached.targetId,
                product: attached.browser.product,
                driving: attached.clientConnected,
              }
            : {}),
        });
      }

      // Letting go is not stopping: a person's browser keeps running, and what
      // ends is our attachment to it, banner and all. Whoever asks for a stop
      // on that node means this whether or not they passed relay.
      if (nodeTarget && action === "stop" && getCdpRelayEndpointForNode(nodeTarget.nodeId)) {
        await stopCdpRelayEndpointForNode(nodeTarget.nodeId, "the chat finished with this browser");
        return jsonResult({ ok: true, nodeId: nodeTarget.nodeId, detached: true });
      }

      const namedTabId = sidekickTabIdOf(typeof params.targetId === "string" ? params.targetId.trim() : undefined);
      let relay: BrowserRelaySession | null =
        nodeTarget && wantsRelay
          ? await openBrowserRelay({
              nodeTarget,
              ...(opts?.agentSessionKey ? { agentSessionKey: opts.agentSessionKey } : {}),
              ...(namedTabId === undefined ? {} : { tabId: namedTabId }),
            })
          : null;

      const resolvedTarget = target === "node" ? undefined : target;
      const baseUrl = nodeTarget
        ? undefined
        : resolveBrowserBaseUrl({
            target: resolvedTarget,
            sandboxBridgeUrl: opts?.sandboxBridgeUrl,
            allowHostControl: opts?.allowHostControl,
            allowProjectHostControl:
              resolvedTarget === "host" &&
              (action === "profiles" || isProjectProfile(profile ?? DEFAULT_PLAYER_ONE_BROWSER_PROFILE_NAME)),
          });

      const runOverRelayOnce = async (session: BrowserRelaySession, request: BrowserRouteRequest) => {
        // A request that names the person's tab by its extension id runs
        // against it under its protocol id, and the answer names it by the
        // extension id again (`sidekickTabIdNamedBy`); `relayFor` has already put
        // the attachment on that tab.
        const attachedTab = session.endpoint.tabId;
        const routed =
          attachedTab !== undefined && sidekickTabIdNamedBy(request) === attachedTab
            ? withRouteTargetId(request, session.endpoint.targetId)
            : request;
        try {
          // The profile goes last: the request carries the caller's own, which
          // is undefined on this path and would otherwise blank the attachment.
          const result = await callBrowserRelay({ ...routed, profile: session.profile });
          return attachedTab === undefined
            ? result
            : withResultTargetId(result, session.endpoint.targetId, String(attachedTab));
        } catch (err) {
          const named = routeRequestTargetId(request);
          const message = err instanceof Error ? err.message : String(err);
          if (named && !session.endpoint.closed && /^tab not found\b/i.test(message)) {
            throw describeRelayTabMismatch(session, named);
          }
          throw describeRelayFailure(session, err);
        }
      };

      // The extension's Playwright and the relay take turns on the tab's one debugger, and a `browser.proxy`
      // call takes it back, which ends the relay under the next call. That call is run again over a fresh
      // attachment to the same tab (the person's Allow stands, so there is no prompt), up to three times:
      // `browser/cdp-relay/reattach.ts`. Their own refusals are not retried.
      const runOverRelay = async (session: BrowserRelaySession, request: BrowserRouteRequest) => {
        if (!nodeTarget) {
          return await runOverRelayOnce(session, request);
        }
        return await runWithReattach({
          session,
          run: (current) => runOverRelayOnce(current, request),
          attach: (previous) =>
            openBrowserRelay({
              nodeTarget,
              ...(opts?.agentSessionKey ? { agentSessionKey: opts.agentSessionKey } : {}),
              ...(previous.endpoint.tabId === undefined ? {} : { tabId: previous.endpoint.tabId }),
            }),
          discard: () => stopCdpRelayEndpointForNode(nodeTarget.nodeId, "attached to another tab than the call's"),
          sleep: (ms) => browserToolDeps.relayPause(ms),
          onSession: (current) => {
            relay = current;
          },
        });
      };

      // The attachment a request runs on: the one up already, unless the
      // request names another of the person's tabs, which moves it there.
      const relayFor = async (target: BrowserNodeTarget, request: BrowserRouteRequest) => {
        const tabId = sidekickTabIdNamedBy(request);
        if (relay && (tabId === undefined || relay.endpoint.tabId === tabId)) {
          return relay;
        }
        relay = await openBrowserRelay({
          nodeTarget: target,
          ...(opts?.agentSessionKey ? { agentSessionKey: opts.agentSessionKey } : {}),
          ...(tabId === undefined ? {} : { tabId }),
        });
        return relay;
      };

      // Which browser this call went to, told to whoever reads the result.
      // The store is read by the wrapper at the end of `createBrowserTool`,
      // which is the one place every action's result passes through.
      const whereItRan = ranInStore.getStore();
      if (whereItRan && nodeTarget) {
        whereItRan.label = nodeTarget.label ?? nodeTarget.nodeId;
      }

      const proxyRequest = nodeTarget
        ? async (request: {
            method: string;
            path: string;
            query?: Record<string, string | number | boolean | undefined>;
            body?: unknown;
            timeoutMs?: number;
            profile?: string;
            holdToProxy?: boolean;
          }) => {
            if (relay) {
              return await runOverRelay(await relayFor(nodeTarget, request), request);
            }
            try {
              const proxy = await callBrowserProxy({
                nodeId: nodeTarget.nodeId,
                method: request.method,
                path: request.path,
                query: request.query,
                body: request.body,
                timeoutMs: request.timeoutMs,
                profile: request.profile,
                // So the browser keeps a tab per chat: a request that names no
                // tab is about the one THIS chat was in, or the one in front.
                chat: sidekickChatToken(opts?.agentSessionKey),
                serial: await isExtensionNode(),
              });
              const mapping = await persistProxyFiles(proxy.files);
              applyProxyPaths(proxy.result, mapping);
              return proxy.result;
            } catch (err) {
              // The extension answers what it serves itself in one round trip,
              // and says so by name when it serves none. That refusal is the
              // only honest signal that this call needs the whole protocol, so
              // it is what escalates -- and the person's own gate still decides
              // whether the attachment happens, exactly as if relay was asked
              // for. Anything else is their refusal or a real failure and is
              // passed straight up, as is everything when a caller debugging
              // this browser asked to be held to the extension's own routes.
              if (
                relayRefusal ||
                holdToProxy ||
                request.holdToProxy ||
                normalizeLegacySidekickErrorCode(readNodeErrorCode(err)) !== SIDEKICK_UNKNOWN_COMMAND
              ) {
                throw err;
              }
              return await runOverRelay(await relayFor(nodeTarget, request), request);
            }
          }
        : null;

      // Whether the browser behind this call masks secret fields in its own snapshot: the person's browser
      // through the extension does (`[masked]`); over the relay, or on a headless node host or the managed
      // browser, nothing does, and a snapshot handed back is masked here by asking the page.
      let sidekickNode: Promise<NodeListNode | undefined> | undefined;
      const browserNodeRecord = async (): Promise<NodeListNode | undefined> => {
        if (!nodeTarget) {
          return undefined;
        }
        sidekickNode ??= browserToolDeps
          .listNodes({})
          .then((nodes) => nodes.find((node) => node.nodeId === nodeTarget.nodeId));
        try {
          return await sidekickNode;
        } catch {
          // A failed lookup is not remembered as "not the extension": the next question asks again. Meanwhile
          // the browser is asked, and a snapshot it cannot answer for is masked whole.
          sidekickNode = undefined;
          return undefined;
        }
      };
      const isExtensionNode = async (): Promise<boolean> => isSidekickBrowserSurfaceNode(await browserNodeRecord());
      // The extension shapes a screenshot as asked only when it says so (`browser-tool.screenshot.ts`).
      const extensionShapesCaptures = async (): Promise<boolean> => {
        const node = await browserNodeRecord();
        return isSidekickBrowserSurfaceNode(node) && (node?.caps ?? []).includes(SIDEKICK_CAPTURE_SHAPE_CAP);
      };
      const maskedByExtension = async (): Promise<boolean> => relay === null && (await isExtensionNode());
      const secretProbe = createSecretProbe({ baseUrl, profile, proxyRequest, maskedByExtension });

      switch (action) {
        case "status":
          if (proxyRequest) {
            return jsonResult(
              await proxyRequest({
                method: "GET",
                path: "/",
                profile,
              }),
            );
          }
          return jsonResult(await browserToolDeps.browserStatus(baseUrl, { profile }));
        case "start": {
          // The start's own answer says whether it relaunched the browser for a
          // settings change (#853); the status read after it cannot know.
          const withStartNotice = (started: unknown, status: unknown) => {
            const notice = (started as { browserRelaunched?: unknown } | null | undefined)?.browserRelaunched;
            return typeof notice === "string" && status && typeof status === "object"
              ? { ...(status as Record<string, unknown>), browserRelaunched: notice }
              : status;
          };
          if (proxyRequest) {
            const started = await proxyRequest({
              method: "POST",
              path: "/start",
              profile,
            });
            return jsonResult(
              withStartNotice(
                started,
                await proxyRequest({
                  method: "GET",
                  path: "/",
                  profile,
                }),
              ),
            );
          }
          const started = await browserToolDeps.browserStart(baseUrl, { profile });
          return jsonResult(withStartNotice(started, await browserToolDeps.browserStatus(baseUrl, { profile })));
        }
        case "stop":
          if (proxyRequest) {
            await proxyRequest({
              method: "POST",
              path: "/stop",
              profile,
            });
            return jsonResult(
              await proxyRequest({
                method: "GET",
                path: "/",
                profile,
              }),
            );
          }
          await browserToolDeps.browserStop(baseUrl, { profile });
          return jsonResult(await browserToolDeps.browserStatus(baseUrl, { profile }));
        case "profiles": {
          if (proxyRequest) {
            const result = await proxyRequest({
              method: "GET",
              path: "/profiles",
            });
            return jsonResult(result);
          }
          const availableProfiles = await browserToolDeps.browserProfiles(baseUrl);
          return jsonResult({
            profiles:
              opts?.allowHostControl === false && resolvedTarget === "host"
                ? availableProfiles.filter((entry) => typeof entry.name === "string" && isProjectProfile(entry.name))
                : availableProfiles,
            project: {
              id: projectId,
              defaultProfile: projectDefaultProfile ?? null,
              profiles: projectProfileBindings,
            },
          });
        }
        case "tabs":
          return await executeTabsAction({ baseUrl, profile, proxyRequest });
        case "open": {
          const targetUrl = readTargetUrlParam(params);
          if (proxyRequest) {
            const result = await proxyRequest({
              method: "POST",
              path: "/tabs/open",
              profile,
              body: { url: targetUrl },
            });
            return jsonResult(result);
          }
          const opened = await browserToolDeps.browserOpenTab(baseUrl, targetUrl, { profile });
          browserToolDeps.trackSessionBrowserTab({
            sessionKey: opts?.agentSessionKey,
            targetId: opened.targetId,
            baseUrl,
            profile,
          });
          return jsonResult(opened);
        }
        case "claim": {
          const targetId = readStringParam(params, "targetId", { required: true });
          if (proxyRequest) {
            throw new Error(
              "claim applies to this instance's own managed browser; a node-hosted browser has no per-chat tabs to hand over.",
            );
          }
          const sessionKey = opts?.agentSessionKey?.trim();
          if (!sessionKey) {
            throw new Error("claim needs a chat to hand the tab to.");
          }
          const tabs = await browserToolDeps.browserTabs(baseUrl, { profile });
          const match = tabs.find((tab) => tab.targetId === targetId);
          if (!match) {
            throw new Error(describeTabNotFound({ targetId, tabs }));
          }
          const { previousOwner } = browserToolDeps.claimTrackedTargetForSession({
            sessionKey,
            targetId: match.targetId,
            baseUrl,
            profile,
          });
          if (previousOwner) {
            // A tab changing hands is exactly what someone reads the log for
            // after a chat reports its page was taken.
            log.warn(`${sessionKey} claimed target ${match.targetId} from ${previousOwner}`);
          }
          return jsonResult({
            ok: true,
            targetId: match.targetId,
            url: match.url,
            takenFromAnotherChat: Boolean(previousOwner),
          });
        }
        case "focus": {
          const targetId = readStringParam(params, "targetId", {
            required: true,
          });
          if (proxyRequest) {
            const result = await proxyRequest({
              method: "POST",
              path: "/tabs/focus",
              profile,
              body: { targetId },
            });
            return jsonResult(result);
          }
          await browserToolDeps.browserFocusTab(baseUrl, targetId, { profile });
          return jsonResult({ ok: true });
        }
        case "close": {
          const targetId = readStringParam(params, "targetId");
          if (proxyRequest) {
            const result = targetId
              ? await proxyRequest({
                  method: "DELETE",
                  path: `/tabs/${encodeURIComponent(targetId)}`,
                  profile,
                })
              : await proxyRequest({
                  method: "POST",
                  path: "/act",
                  profile,
                  body: { kind: "close" },
                });
            return jsonResult(result);
          }
          if (targetId) {
            await browserToolDeps.browserCloseTab(baseUrl, targetId, { profile });
            browserToolDeps.untrackSessionBrowserTab({
              sessionKey: opts?.agentSessionKey,
              targetId,
              baseUrl,
              profile,
            });
          } else {
            await browserToolDeps.browserAct(baseUrl, { kind: "close" }, { profile });
          }
          return jsonResult({ ok: true });
        }
        case "snapshot": {
          const question = readQuestion(params);
          if (question) {
            return await executeRead({
              question,
              targetId: readStringParam(params, "targetId"),
              baseUrl,
              profile,
              proxyRequest,
              locate: opts?.locate ?? null,
              secretProbe,
            });
          }
          return await executeSnapshotAction({
            input: params,
            baseUrl,
            profile,
            proxyRequest,
            secretProbe,
          });
        }
        case "screenshot": {
          const targetId = readStringParam(params, "targetId");
          const fullPage = Boolean(params.fullPage);
          const ref = readStringParam(params, "ref");
          const element = readStringParam(params, "element");
          const shaped = browserScreenshotBody(
            params,
            { targetId, fullPage, ref, element },
            {
              shapes: proxyRequest !== null && relay === null && (await extensionShapesCaptures()),
              modelMaxLongEdge: imageSanitization.maxDimensionPx ?? DEFAULT_IMAGE_MAX_DIMENSION_PX,
            },
          );
          const type = shaped.body.type === "jpeg" ? "jpeg" : "png";
          const result = proxyRequest
            ? ((await proxyRequest({
                method: "POST",
                path: "/screenshot",
                profile,
                body: shaped.body,
              })) as Awaited<ReturnType<typeof browserScreenshotAction>>)
            : await browserToolDeps.browserScreenshotAction(baseUrl, {
                targetId,
                fullPage,
                ref,
                element,
                type,
                profile,
              });
          const extraText = [browserScreenshotNote(result), shaped.unshaped].filter(Boolean).join("\n\n");
          return await browserToolDeps.imageResultFromFile({
            label: "browser:screenshot",
            path: result.path,
            details: result,
            ...(extraText ? { extraText } : {}),
            imageSanitization,
          });
        }
        case "navigate": {
          const targetUrl = readTargetUrlParam(params);
          const { targetId, timeoutMs } = readOptionalTargetAndTimeout(params);
          if (proxyRequest) {
            const result = await proxyRequest({
              method: "POST",
              path: "/navigate",
              profile,
              timeoutMs: resolveBrowserTransportTimeoutMs(timeoutMs),
              body: {
                url: targetUrl,
                targetId,
                timeoutMs,
              },
            });
            return jsonResult(result);
          }
          return jsonResult(
            await browserToolDeps.browserNavigate(baseUrl, {
              url: targetUrl,
              targetId,
              profile,
              timeoutMs,
            }),
          );
        }
        case "console":
          return await executeConsoleAction({
            input: params,
            baseUrl,
            profile,
            proxyRequest,
          });
        case "pdf": {
          const targetId = typeof params.targetId === "string" ? params.targetId.trim() : undefined;
          const result = proxyRequest
            ? ((await proxyRequest({
                method: "POST",
                path: "/pdf",
                profile,
                body: { targetId },
              })) as Awaited<ReturnType<typeof browserPdfSave>>)
            : await browserToolDeps.browserPdfSave(baseUrl, { targetId, profile });
          return {
            content: [{ type: "text" as const, text: `FILE:${result.path}` }],
            details: result,
          };
        }
        case "upload": {
          const paths = Array.isArray(params.paths) ? params.paths.map((p) => String(p)) : [];
          if (paths.length === 0) {
            throw new Error("paths required");
          }
          const uploadPathsResult = await resolveExistingPathsWithinRoot({
            rootDir: DEFAULT_UPLOAD_DIR,
            requestedPaths: paths,
            scopeLabel: `uploads directory (${DEFAULT_UPLOAD_DIR})`,
          });
          if (!uploadPathsResult.ok) {
            throw new Error(uploadPathsResult.error);
          }
          const normalizedPaths = uploadPathsResult.paths;
          const ref = readStringParam(params, "ref");
          const inputRef = readStringParam(params, "inputRef");
          const element = readStringParam(params, "element");
          const { targetId, timeoutMs } = readOptionalTargetAndTimeout(params);
          if (proxyRequest) {
            const result = await proxyRequest({
              method: "POST",
              path: "/hooks/file-chooser",
              profile,
              body: {
                paths: normalizedPaths,
                ref,
                inputRef,
                element,
                targetId,
                timeoutMs,
              },
            });
            return jsonResult(result);
          }
          return jsonResult(
            await browserToolDeps.browserArmFileChooser(baseUrl, {
              paths: normalizedPaths,
              ref,
              inputRef,
              element,
              targetId,
              timeoutMs,
              profile,
            }),
          );
        }
        case "dialog": {
          const accept = Boolean(params.accept);
          const promptText = typeof params.promptText === "string" ? params.promptText : undefined;
          const { targetId, timeoutMs } = readOptionalTargetAndTimeout(params);
          if (proxyRequest) {
            const result = await proxyRequest({
              method: "POST",
              path: "/hooks/dialog",
              profile,
              body: {
                accept,
                promptText,
                targetId,
                timeoutMs,
              },
            });
            return jsonResult(result);
          }
          return jsonResult(
            await browserToolDeps.browserArmDialog(baseUrl, {
              accept,
              promptText,
              targetId,
              timeoutMs,
              profile,
            }),
          );
        }
        case "act": {
          const request = readActRequestParam(params);
          if (!request) {
            throw new Error("request required");
          }
          if (isGoalRequest(request)) {
            return await executeGoalAct({
              request,
              baseUrl,
              profile,
              proxyRequest,
              locate: opts?.locate ?? null,
              maskedByExtension,
              nodeId: nodeTarget?.nodeId,
              isUnknownCommand: (error) =>
                normalizeLegacySidekickErrorCode(readNodeErrorCode(error)) === SIDEKICK_UNKNOWN_COMMAND,
            });
          }
          if (isLocateRequest(request)) {
            return await executeLocateAct({
              request,
              baseUrl,
              profile,
              proxyRequest,
              locate: opts?.locate ?? null,
              nodeId: nodeTarget?.nodeId,
              isUnknownCommand: (error) =>
                normalizeLegacySidekickErrorCode(readNodeErrorCode(error)) === SIDEKICK_UNKNOWN_COMMAND,
              secretProbe,
            });
          }
          const expect = readExpectation(request);
          if (expect) {
            return await executeExpectedAct({
              request,
              expect,
              baseUrl,
              profile,
              proxyRequest,
              locate: opts?.locate ?? null,
              secretProbe,
            });
          }
          return await executeActAction({
            request,
            baseUrl,
            profile,
            proxyRequest,
          });
        }
        default:
          throw new Error(`Unknown action: ${action}`);
      }
    },
  };
  const execute = tool.execute;
  tool.execute = async (...args) =>
    await withAgentBrowserExecution(opts?.agentSessionKey, async () => {
      const where: RanIn = { label: null, note: null };
      const result = await ranInStore.run(where, async () => await execute(...args));
      return sayWhichBrowser(result, where);
    });
  return tool;
}
