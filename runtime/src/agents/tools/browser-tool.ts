import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { withAgentBrowserExecution } from "../../browser/agent-activity.js";
import { CDP_RELAY_DETACH_TIMEOUT_MS, type CdpRelayEndpoint } from "../../browser/cdp-relay/endpoint.js";
import { runWithReattach } from "../../browser/cdp-relay/reattach.js";
import {
  ensureCdpRelayEndpointForNode,
  failCdpRelayEndpointForNode,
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
import {
  DEFAULT_UPLOAD_DIR,
  resolveExistingPathsWithinRoot,
  resolveStrictExistingPathsWithinRoot,
} from "../../browser/paths.js";
import { getBrowserProfileCapabilities } from "../../browser/profile-capabilities.js";
import { applyBrowserProxyPaths, persistBrowserProxyFiles } from "../../browser/proxy-files.js";
import { cdpRelayProfileName, isCdpRelayProfileName } from "../../browser/relay-profiles.js";
import type { NativeBrowserRuntimeInfo } from "../../browser/server-context.js";
import {
  claimTrackedTargetForSession,
  trackSessionBrowserTab,
  untrackSessionBrowserTab,
} from "../../browser/session-tab-registry.js";
import { DEFAULT_BROWSER_TRANSPORT_TIMEOUT_MS, resolveBrowserTransportTimeoutMs } from "../../browser/timeouts.js";
import { normalizeLegacyBrowserProfileName } from "../../canon/legacy-names.js";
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
import { readActRequest, withActNote } from "./browser-tool.act-request.js";
import {
  executeActAction,
  executeConsoleAction,
  executeSnapshotAction,
  executeTabsAction,
  normalizeSidekickSnapshotSelector,
} from "./browser-tool.actions.js";
import { executeGoalAct, isGoalRequest } from "./browser-tool.goal.js";
import { executeExpectedAct, executeLocateAct, isLocateRequest, readExpectation } from "./browser-tool.locate.js";
import { runOnBrowserNode } from "./browser-tool.node-queue.js";
import { executeRead, readQuestion, readScope } from "./browser-tool.read.js";
import {
  clearRememberedTabSnapshots,
  forgetTabSnapshot,
  getRememberedTabSnapshot,
  remapActRequestRefs,
  rememberTabSnapshot,
} from "./browser-tool.ref-memory.js";
import { isPreActionReattachStaleError } from "./browser-tool.refusal.js";
import {
  clearRelaySnapshotRefs,
  hasLiveRelaySnapshotRefs,
  noteRelaySnapshotRefs,
  proxyRequestAttachesPage,
  requestUsesSnapshotRefs,
  shouldReuseLiveRelayForRequest,
} from "./browser-tool.relay-refs.js";
import { BrowserToolSchema } from "./browser-tool.schema.js";
import {
  browserScreenshotBody,
  browserScreenshotNote,
  readScreenshotTarget,
  refusePdfTargets,
  SCREENSHOT_FRAME_ON_EXTENSION_REFUSAL,
} from "./browser-tool.screenshot.js";
import { createSecretProbe } from "./browser-tool.secrets.js";
import {
  BROWSER_ACTIONS_ON_MANAGED_PROFILES_ONLY,
  BROWSER_ACTIONS_THAT_NAME_THEIR_BROWSER,
  type BrowserTargetChoices,
  browserNodeName,
  callNamesItsBrowser,
  describeUnnamedBrowserCall,
} from "./browser-tool.targets.js";
import { type AnyAgentTool, imageResultFromFile, jsonResult, readStringParam, ToolInputError } from "./common.js";
import { callGatewayTool } from "./gateway.js";
import { sidekickCodeInMessage, sidekickDetailInMessage } from "./nodes-screen-capture.js";
import { listNodes, resolveNodeIdFromList, type NodeListNode } from "./nodes-utils.js";
import { deviceTakeOverRefusal } from "./policy/device-take-over.js";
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
   * Which node a call that names one lands on. Exposed so the rule that a node
   * is reached only by its name is held directly, rather than inferred from
   * whichever action happens to route through it.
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

/**
 * Which file input an upload sets. `selector` is the input's CSS selector, sent on as
 * `element`: the flat schema accepts it on every action, and upload used to drop it,
 * arming a chooser nothing opened and answering ok. Ambiguous pairs are refused
 * rather than one side being dropped.
 *
 * `frame` (an iframe's CSS selector) is where that selector is looked for. A ref or
 * inputRef already belongs to the frame of the snapshot it came from, so `frame` beside
 * one is accepted and not sent; `frame` with nothing to find in it is refused.
 */
function readUploadTarget(params: Record<string, unknown>) {
  const ref = readStringParam(params, "ref");
  const inputRef = readStringParam(params, "inputRef");
  let element = readStringParam(params, "element");
  const selector = readStringParam(params, "selector");
  const frame = readStringParam(params, "frame");
  if (selector) {
    if (ref || inputRef) {
      throw new Error(
        `upload: selector names the file input, so it cannot be combined with ${ref ? "ref" : "inputRef"}`,
      );
    }
    if (element && element !== selector) {
      throw new Error("upload: selector and element name different file inputs; pass one");
    }
    element = selector;
  }
  if (frame && !ref && !inputRef && !element) {
    throw new Error("upload: frame needs selector, the file input to find inside that frame");
  }
  return { ref, inputRef, element, ...(frame && element && !ref && !inputRef ? { frame } : {}) };
}

/** The refusal for `frame` on the person's own browser, whose extension is not known to look inside a frame. */
const UPLOAD_FRAME_ON_EXTENSION_REFUSAL =
  "upload: frame is not supported in your own browser through the Sidekick extension; pass the file input's inputRef from a snapshot of that frame, or use a managed browser.";

/** An upload to a person's own browser sends files from this installation: a path on their computer names none. */
const UPLOAD_FILE_NOT_HERE_REFUSAL =
  "upload: paths name files on this installation, not on the computer the browser runs on, so nothing was attached. " +
  `Copy the file into ${DEFAULT_UPLOAD_DIR} here first and pass that path, or ask the user to pick the file themselves.`;

function readTargetUrlParam(params: Record<string, unknown>) {
  return readStringParam(params, "targetUrl") ?? readStringParam(params, "url", { required: true, label: "targetUrl" });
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
  /** Its name, as the standing line and `node` both have it. */
  label: string;
  /** The person's own browser through Sidekick, rather than a node-hosted one. */
  personal: boolean;
};

function isBrowserNode(node: NodeListNode) {
  const caps = Array.isArray(node.caps) ? node.caps : [];
  const commands = Array.isArray(node.commands) ? node.commands : [];
  return caps.includes("browser") || commands.includes("browser.proxy");
}

/**
 * The node a call names, or null for a call that names none.
 *
 * Only a name reaches a node: no presence, no configured
 * default and no "the one connected browser" stand in for it, so a call never
 * runs in a browser it did not name. The name resolves against every node this
 * instance knows, connected or not, so a name whose browser has gone answers
 * that it has gone instead of finding another device that calls itself the
 * same thing.
 */
async function resolveBrowserNodeTarget(params: {
  requestedNode?: string;
  target?: "sandbox" | "host" | "node";
  /** Which chat is asking, for whether it may reach the operator's devices. */
  agentSessionKey?: string;
  /**
   * Who the turn is, for whether it may work in the operator's own browser.
   * Absent, it is read from `agentSessionKey` alone.
   */
  operatorDeviceTurn?: OperatorDeviceTurn;
  /** The tool call's arguments, which a take-over confirms as one exact call (`device-take-over.ts`). */
  callArgs?: Record<string, unknown>;
}): Promise<BrowserNodeTarget | null> {
  const requested = params.requestedNode?.trim();
  if (params.target !== "node" && !requested) {
    return null;
  }
  // Every node here is a browser on one of the operator's paired devices. A
  // turn that is not theirs never gets one, and naming one is refused.
  // The operator's own browser on a paired device is PC reach: the inside rule decides (`insideTurnDrives`).
  const deviceTurn = { ...(params.operatorDeviceTurn ?? { sessionKey: params.agentSessionKey }), turnAct: true };
  const deviceRefusal = resolveOperatorDeviceRefusal(deviceTurn, "browser");
  // A turn refused for its outside label alone may take the one call over (`device-take-over.ts`).
  const refusal =
    deviceRefusal && params.callArgs
      ? await deviceTakeOverRefusal({
          refusal: deviceRefusal,
          turn: deviceTurn,
          tool: "browser",
          args: params.callArgs,
          surface: "browser",
          // The browser this call names, as the lines below resolve it.
          computerName: async () => {
            const nodes = await browserToolDeps.listNodes({});
            const nodeId = resolveNodeIdFromList(nodes, requested, false);
            const node = nodes.find((entry) => entry.nodeId === nodeId);
            return node ? browserNodeName(node) : undefined;
          },
        })
      : deviceRefusal;
  if (refusal) {
    throw new PlatformRefusalError(refusal);
  }
  if ((browserToolDeps.loadConfig().gateway?.nodes?.browser?.mode ?? "auto") === "off") {
    throw new Error("Node browser proxy is disabled (gateway.nodes.browser.mode=off).");
  }
  if (!requested) {
    throw new Error('target="node" names no browser: pass node=<name>.');
  }
  const nodes = await browserToolDeps.listNodes({});
  const nodeId = resolveNodeIdFromList(nodes, requested, false);
  const node = nodes.find((entry) => entry.nodeId === nodeId) ?? { nodeId };
  const label = browserNodeName(node);
  if (!node.connected) {
    // Name the browsers connected now, so a stale or copied name leads to the right one.
    const connected = nodes.filter((entry) => entry.connected && isBrowserNode(entry));
    const names = connected.map((entry) => JSON.stringify(browserNodeName(entry))).join(", ");
    throw new Error(
      `${JSON.stringify(label)} is paired but not connected right now. ${names ? `Connected browsers: ${names}.` : "No browser is connected."}`,
    );
  }
  if (!isBrowserNode(node)) {
    throw new Error(`${JSON.stringify(label)} is not a browser: it serves no browser calls.`);
  }
  return { nodeId, label, personal: isSidekickBrowserSurfaceNode(node) };
}

/**
 * Every browser this turn may name, for the refusal an unnamed call gets.
 *
 * Read when that refusal is written and never otherwise, so an ordinary named
 * call costs no node listing. A turn that may not reach the operator's devices
 * is shown none of them, and a sandboxed one only its Project's profiles.
 */
async function listBrowserTargets(params: {
  operatorDeviceTurn: OperatorDeviceTurn;
  sandboxBridgeUrl?: string;
  allowHostControl?: boolean;
  projectDefaultProfile?: string;
  projectProfileNames: readonly string[];
  isProjectProfile: (name: string) => boolean;
  managedOnly: boolean;
}): Promise<BrowserTargetChoices> {
  const cfg = browserToolDeps.loadConfig();
  const nodesConsidered =
    !params.managedOnly &&
    !resolveOperatorDeviceRefusal({ ...params.operatorDeviceTurn, turnAct: true }, "browser") &&
    (cfg.gateway?.nodes?.browser?.mode ?? "auto") !== "off";
  const nodes = nodesConsidered
    ? (await browserToolDeps.listNodes({}).catch(() => [])).filter((node) => node.connected && isBrowserNode(node))
    : [];
  const configured = resolveBrowserConfig(cfg.browser, cfg).profiles;
  const names = new Set(
    [DEFAULT_PLAYER_ONE_BROWSER_PROFILE_NAME, ...Object.keys(configured), ...params.projectProfileNames].filter(
      (name) => !isCdpRelayProfileName(name),
    ),
  );
  const profiles = [...names]
    .filter((name) => params.allowHostControl !== false || params.isProjectProfile(name))
    .map((name) => ({ name, attachesToRunningBrowser: configured[name]?.driver === "existing-session" }));
  return {
    nodes,
    nodesConsidered,
    profiles,
    ...(params.projectDefaultProfile ? { projectDefaultProfile: params.projectDefaultProfile } : {}),
    sandbox: !params.managedOnly && Boolean(params.sandboxBridgeUrl?.trim()),
  };
}

/**
 * Invoke `browser.proxy` on a Sidekick node. Per-node serialization lives in
 * `proxyRequest` so both proxy and CDP relay escalation share one queue slot.
 */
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
}): Promise<BrowserProxyResult> {
  const proxyTimeoutMs =
    typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs)
      ? Math.max(1, Math.floor(params.timeoutMs))
      : DEFAULT_BROWSER_PROXY_TIMEOUT_MS;
  // Give the gateway's node.invoke registry a matching budget above proxyTimeoutMs
  // so it does not fall back to its 30s default and cut off slower routes (navigate,
  // screenshot, heavy snapshots) before the extension can return its own answer.
  const nodeInvokeTimeoutMs = proxyTimeoutMs + Math.floor(BROWSER_PROXY_GATEWAY_TIMEOUT_SLACK_MS / 2);
  const gatewayTimeoutMs = proxyTimeoutMs + BROWSER_PROXY_GATEWAY_TIMEOUT_SLACK_MS;
  const payload = await browserToolDeps.callGatewayTool<{ payloadJSON?: string; payload?: string }>(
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
      timeoutMs: nodeInvokeTimeoutMs,
      idempotencyKey: crypto.randomUUID(),
    },
  );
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
 * Which node this call ran in, carried from where that is decided to the one
 * place every result passes through.
 *
 * On 2026-09-20 a transcript could not be read afterwards: the only thing
 * separating a run in the operator's own browser from one in this instance's
 * managed browser was the SHAPE of the targetId -- a tab id written out, or
 * thirty-two hex digits. Every call names its browser now, and the line is the
 * confirmation that it ran where it was named, in words a reader of the
 * transcript can check.
 *
 * `AsyncLocalStorage` rather than a variable in scope, because two tool calls
 * in one turn interleave and a shared variable would hand one call's answer to
 * the other. The label is the node's shown name, which is what the standing
 * line and `node` already call it, so all three agree.
 */
type RanIn = { label: string | null; personal: boolean };
const ranInStore = new AsyncLocalStorage<RanIn>();

/** The trusted half of the answer: a line of ours, outside anything a page wrote. */
function sayWhichBrowser(result: AgentToolResult<unknown>, where: RanIn): AgentToolResult<unknown> {
  if (!where.label) {
    return result;
  }
  const line = where.personal
    ? `This ran in ${where.label}, the person's own browser.`
    : `This ran in ${where.label}, a node-hosted browser.`;
  const details =
    result.details && typeof result.details === "object" && !Array.isArray(result.details)
      ? { ...(result.details as Record<string, unknown>), browser: where.label }
      : result.details;
  return {
    ...result,
    content: [...(result.content ?? []), { type: "text" as const, text: line }],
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
  return /^([A-Z][A-Z0-9_]{2,}):\s/.exec(message)?.[1] ?? sidekickCodeInMessage(message)?.[0] ?? "";
}

function withoutLeadingCode(message: string, code: string): string {
  const prefix = `${code}: `;
  if (code && message.startsWith(prefix)) {
    return message.slice(prefix.length);
  }
  if (code) {
    const match = sidekickCodeInMessage(message);
    if (match?.[0] === code) {
      return sidekickDetailInMessage(message, match) ?? message;
    }
  }
  return message;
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
      return {
        ok: false,
        error: { code, message: withoutLeadingCode(message, code) },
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
  const { nodeId, label } = params.nodeTarget;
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
  const hostHint =
    opts?.allowHostControl === false
      ? "Host access is limited to this Project's managed profiles."
      : "Host target allowed.";
  const tool: AnyAgentTool = {
    label: "Browser",
    name: "browser",
    description: [
      "Control persistent managed browsers, named profiles, human login handoffs, tabs, snapshots, screenshots, and actions.",
      `Name the browser on every call that touches a page or a tab, and on start and stop: profile=<name> for a managed browser on this instance, or node=<name> for the person's own browser (the name on its standing line, [Sidekick in <name>: ...]) or a node-hosted one${opts?.sandboxBridgeUrl ? ', or target="sandbox" for your own sandbox browser' : ""}. A call that names none is refused, and the refusal lists every browser you can name with this Project's default profile marked. status, profiles, sessions, login_status, and finish_login need no name.`,
      "Manage profiles with create_profile, link_profile, set_default_profile, and delete_profile; inspect warm host browsers with sessions and release one with stop (keeps logins). Ask the operator before using claim on another chat's tab. On a 'tab not found' or unresponsive-renderer error, reload or close the tab instead of retrying.",
      "Keep routine work unobserved. Load the browser-login skill before calling observe or start_login for a human handoff, and for multi-profile or local-host browser rules. Sidekick browsers: They are asked before it is touched, may refuse. Load sidekick-use before working there (stop releases it without closing it).",
      'Acting rules: keep the same tab by passing targetId from snapshots; use snapshotFormat="ai" with refs="aria" for actionable refs (snapshotFormat="aria" is inspection-only). Prefer act find for one obvious target, steps (up to 8) for a known form or flow (with find, or with refs you already hold; never send single ref acts after a snapshot), and goal with doneWhen (up to 16 actions; never presses pay, order, send, delete, or publish) for unfamiliar multi-page flows. If a click is refused as covered, dismiss the pop-up and click again; never bypass it with evaluate. Add expect to verify an act without a snapshot, use snapshot read to extract one answer, and avoid act:wait unless no reliable UI state exists.',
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
      // Before anything runs, and before a Project default can stand in for a
      // name: a call that touches a page names its browser.
      // `target="node"` with no node names none either, whatever the action.
      if (
        (BROWSER_ACTIONS_THAT_NAME_THEIR_BROWSER.has(action) &&
          !callNamesItsBrowser({ node: requestedNode, profile: explicitProfile, target })) ||
        (target === "node" && !requestedNode)
      ) {
        // A turn that may not reach the operator's devices hears that first,
        // when it asked for one.
        const deviceRefusal =
          target === "node"
            ? resolveOperatorDeviceRefusal({ ...operatorDeviceTurn, turnAct: true }, "browser")
            : undefined;
        throw new PlatformRefusalError(
          deviceRefusal ??
            describeUnnamedBrowserCall(
              action,
              await listBrowserTargets({
                operatorDeviceTurn,
                sandboxBridgeUrl: opts?.sandboxBridgeUrl,
                allowHostControl: opts?.allowHostControl,
                projectDefaultProfile,
                projectProfileNames: projectProfileBindings.map((entry) => entry.profileName),
                isProjectProfile,
                managedOnly: BROWSER_ACTIONS_ON_MANAGED_PROFILES_ONLY.has(action),
              }),
            ),
        );
      }

      // What remains unnamed reads an inventory, or follows a login handoff,
      // and the Project's default profile answers for it.
      let profile = explicitProfile;
      if (!profile && !requestedNode && target !== "sandbox" && target !== "node") {
        profile = projectDefaultProfile;
        if (profile && !target) {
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
      } else if (profile && !target && !requestedNode) {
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

      // A named node never carries the Project's default profile, which is a
      // managed browser's idea (the default above applies only without a node).
      const nodeTarget = await resolveBrowserNodeTarget({
        requestedNode: requestedNode ?? undefined,
        target,
        agentSessionKey: opts?.agentSessionKey,
        operatorDeviceTurn,
        callArgs: args as Record<string, unknown>,
      });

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
            "and this call names none. Name it with node=<name>.",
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
          browser: nodeTarget.label,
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
      // on that node means this whether or not they passed relay, and even
      // when only browser.proxy has been used (so POST /stop is never sent to
      // the extension and cannot escalate into opening a new CDP relay).
      if (nodeTarget && action === "stop" && (getCdpRelayEndpointForNode(nodeTarget.nodeId) || nodeTarget.personal)) {
        clearRelaySnapshotRefs(nodeTarget.nodeId);
        clearRememberedTabSnapshots(nodeTarget.nodeId);
        if (getCdpRelayEndpointForNode(nodeTarget.nodeId)) {
          await stopCdpRelayEndpointForNode(nodeTarget.nodeId, "the chat finished with this browser");
          return jsonResult({ ok: true, nodeId: nodeTarget.nodeId, detached: true });
        }
        const invoke = createBrowserNodeInvoke(nodeTarget.nodeId);
        const detached = await invoke({
          command: NODE_BROWSER_CDP_COMMAND,
          params: { action: "detach" },
          timeoutMs: CDP_RELAY_DETACH_TIMEOUT_MS,
          idempotencyKey: crypto.randomUUID(),
        });
        if (detached.ok) {
          return jsonResult({ ok: true, nodeId: nodeTarget.nodeId, detached: true });
        }
        return jsonResult({
          ok: true,
          nodeId: nodeTarget.nodeId,
          detached: false,
          ...(detached.error?.message ? { note: detached.error.message } : {}),
        });
      }

      const namedTabId = sidekickTabIdOf(typeof params.targetId === "string" ? params.targetId.trim() : undefined);
      let relay: BrowserRelaySession | null = null;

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
        const tabId = sidekickTabIdNamedBy(request) ?? namedTabId;
        if (relay && !relay.endpoint.closed && (tabId === undefined || relay.endpoint.tabId === tabId)) {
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
        whereItRan.label = nodeTarget.label;
        whereItRan.personal = nodeTarget.personal;
      }

      const runRequestOverRelay = async (target: BrowserNodeTarget, request: BrowserRouteRequest): Promise<unknown> => {
        const result = await runOverRelay(await relayFor(target, request), request);
        if (request.method.toUpperCase() === "GET" && request.path === "/snapshot") {
          const resultTarget =
            result && typeof result === "object" && !Array.isArray(result)
              ? (result as { targetId?: unknown }).targetId
              : undefined;
          const tab =
            (typeof resultTarget === "string" && resultTarget.trim() ? resultTarget.trim() : undefined) ||
            routeRequestTargetId(request) ||
            (relay?.endpoint.tabId !== undefined ? String(relay.endpoint.tabId) : undefined);
          forgetTabSnapshot({
            sessionKey: opts?.agentSessionKey,
            nodeId: target.nodeId,
            targetId: tab,
          });
          if (relay) {
            noteRelaySnapshotRefs({
              nodeId: target.nodeId,
              endpoint: relay.endpoint,
              sessionKey: opts?.agentSessionKey,
            });
          }
        }
        return result;
      };

      const asAiSnapshot = (
        value: unknown,
      ): { format: "ai"; url: string; snapshot: string; targetId?: string; truncated: boolean } | null => {
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          return null;
        }
        const record = value as Record<string, unknown>;
        if (record.format !== "ai" || typeof record.url !== "string" || typeof record.snapshot !== "string") {
          return null;
        }
        return {
          format: "ai",
          url: record.url,
          snapshot: record.snapshot,
          truncated: record.truncated === true,
          ...(typeof record.targetId === "string" && record.targetId.trim()
            ? { targetId: record.targetId.trim() }
            : {}),
        };
      };

      const recordPersonalSnapshot = (
        request: BrowserRouteRequest & { rememberRefs?: boolean },
        result: unknown,
      ): void => {
        if (!nodeTarget?.personal || request.method.toUpperCase() !== "GET" || request.path !== "/snapshot") {
          return;
        }
        const snap = asAiSnapshot(result);
        const tab = snap?.targetId || routeRequestTargetId(request) || "";
        if (!request.rememberRefs || !snap || !tab) {
          forgetTabSnapshot({
            sessionKey: opts?.agentSessionKey,
            nodeId: nodeTarget.nodeId,
            targetId: tab || undefined,
          });
          return;
        }
        rememberTabSnapshot({
          sessionKey: opts?.agentSessionKey,
          nodeId: nodeTarget.nodeId,
          targetId: tab,
          url: snap.url,
          snapshot: snap.snapshot,
          truncated: snap.truncated,
        });
      };

      const runProxyRequestOnce = nodeTarget
        ? async (request: {
            method: string;
            path: string;
            query?: Record<string, string | number | boolean | undefined>;
            body?: unknown;
            timeoutMs?: number;
            profile?: string;
            holdToProxy?: boolean;
            rememberRefs?: boolean;
          }) => {
            if (wantsRelay || relay) {
              return await runRequestOverRelay(nodeTarget, request);
            }
            // Element refs from a snapshot taken over the CDP relay (such as a
            // selector-scoped snapshot that escalated from `browser.proxy`) live
            // only in that relay's Playwright session. Sending follow-up ref
            // actions to `browser.proxy` forces the extension to re-attach and
            // immediately refuse them with `SIDEKICK_STALE_ELEMENT` (T-b9f0005e4819).
            if (
              !relayRefusal &&
              !holdToProxy &&
              !request.holdToProxy &&
              shouldReuseLiveRelayForRequest(request) &&
              hasLiveRelaySnapshotRefs({
                nodeId: nodeTarget.nodeId,
                tabId: sidekickTabIdNamedBy(request),
                requireTabId: !requestUsesSnapshotRefs(request),
                sessionKey: opts?.agentSessionKey,
              })
            ) {
              return await runRequestOverRelay(nodeTarget, request);
            }
            const sendProxy = async (next: typeof request) => {
              const proxy = await callBrowserProxy({
                nodeId: nodeTarget.nodeId,
                method: next.method,
                path: next.path,
                query: next.query,
                body: next.body,
                timeoutMs: next.timeoutMs,
                profile: next.profile,
                // So the browser keeps a tab per chat: a request that names no
                // tab is about the one THIS chat was in, or the one in front.
                chat: sidekickChatToken(opts?.agentSessionKey),
              });
              if (proxyRequestAttachesPage(next)) {
                clearRelaySnapshotRefs(nodeTarget.nodeId);
                // Any page-attaching browser.proxy call makes the extension's
                // Playwright reclaim Chrome's single debugger from the CDP relay,
                // leaving a gateway-side relay endpoint dead on the extension
                // side. Drop it locally (without sending detach) so the next
                // relayed call attaches cleanly instead of hitting
                // SIDEKICK_TARGET_NOT_FOUND. Non-attaching calls (tabs, status)
                // leave the warm relay untouched.
                if (getCdpRelayEndpointForNode(nodeTarget.nodeId)) {
                  await failCdpRelayEndpointForNode(nodeTarget.nodeId, "extension reclaimed the tab for browser.proxy");
                }
              }
              recordPersonalSnapshot(next, proxy.result);
              const mapping = await persistProxyFiles(proxy.files);
              applyProxyPaths(proxy.result, mapping);
              return proxy.result;
            };
            try {
              return await sendProxy(request);
            } catch (err) {
              // On a personal browser, switching tabs between snapshot and act
              // causes the extension's `requireRefsFromThisAttachment` to refuse
              // with a pre-action re-attach `SIDEKICK_STALE_ELEMENT` before any
              // Playwright command runs. Take one full fresh snapshot (without
              // overwriting the agent's remembered snapshot), verify same URL
              // and a single unique identity match in both snapshots for every
              // ref, and retry once; otherwise fail closed with the original
              // refusal.
              if (
                nodeTarget.personal &&
                request.method.toUpperCase() === "POST" &&
                request.path === "/act" &&
                requestUsesSnapshotRefs(request) &&
                isPreActionReattachStaleError(err)
              ) {
                const targetTab = routeRequestTargetId(request);
                let freshSnap: ReturnType<typeof asAiSnapshot> = null;
                let rememberedBeforeRefresh = targetTab
                  ? getRememberedTabSnapshot({
                      sessionKey: opts?.agentSessionKey,
                      nodeId: nodeTarget.nodeId,
                      targetId: targetTab,
                    })
                  : undefined;
                const canRemap =
                  !targetTab || (rememberedBeforeRefresh !== undefined && !rememberedBeforeRefresh.truncated);
                if (canRemap) {
                  try {
                    const snapProxy = await callBrowserProxy({
                      nodeId: nodeTarget.nodeId,
                      method: "GET",
                      path: "/snapshot",
                      query: {
                        format: "ai",
                        refs: "aria",
                        maxChars: 0,
                        ...(targetTab ? { targetId: targetTab } : {}),
                      },
                      profile: request.profile,
                      chat: sidekickChatToken(opts?.agentSessionKey),
                    });
                    freshSnap = asAiSnapshot(snapProxy.result);
                    if (freshSnap) {
                      const resolvedTab = freshSnap.targetId || targetTab || "";
                      rememberedBeforeRefresh ??= resolvedTab
                        ? getRememberedTabSnapshot({
                            sessionKey: opts?.agentSessionKey,
                            nodeId: nodeTarget.nodeId,
                            targetId: resolvedTab,
                          })
                        : undefined;
                    }
                  } catch {
                    // Fresh look failed: fail closed with the original stale refusal.
                    freshSnap = null;
                  }
                }
                const remapped =
                  freshSnap && rememberedBeforeRefresh
                    ? remapActRequestRefs({
                        body: request.body,
                        remembered: rememberedBeforeRefresh,
                        freshUrl: freshSnap.url,
                        freshSnapshot: freshSnap.snapshot,
                        freshTruncated: freshSnap.truncated,
                      })
                    : null;
                if (remapped) {
                  return await sendProxy({ ...request, body: remapped });
                }
                if (getCdpRelayEndpointForNode(nodeTarget.nodeId)) {
                  await failCdpRelayEndpointForNode(nodeTarget.nodeId, "extension reclaimed the tab for browser.proxy");
                }
                throw err;
              }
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
                readNodeErrorCode(err) !== SIDEKICK_UNKNOWN_COMMAND
              ) {
                if (
                  proxyRequestAttachesPage(request) &&
                  readNodeErrorCode(err) !== SIDEKICK_UNKNOWN_COMMAND &&
                  getCdpRelayEndpointForNode(nodeTarget.nodeId)
                ) {
                  await failCdpRelayEndpointForNode(nodeTarget.nodeId, "extension reclaimed the tab for browser.proxy");
                }
                throw err;
              }
              return await runRequestOverRelay(nodeTarget, request);
            }
          }
        : null;

      // Queue both proxy and CDP relay calls per Sidekick browser node so
      // parallel calls in one turn (such as reading five tabs at once) run one
      // tab at a time instead of ending each other's relay attachment.
      const proxyRequest =
        nodeTarget && runProxyRequestOnce
          ? async (request: Parameters<typeof runProxyRequestOnce>[0]) => {
              const run = () => runProxyRequestOnce(request);
              return (await isExtensionNode())
                ? await runOnBrowserNode(nodeTarget.nodeId, run, undefined, {
                    sessionKey: opts?.agentSessionKey,
                    clearsFailure: proxyRequestAttachesPage(request) || wantsRelay,
                  })
                : await run();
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
      const maskedByExtension = async (): Promise<boolean> =>
        !wantsRelay && relay === null && (await isExtensionNode());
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
              holdToProxy: true,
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
          const toExtension = nodeTarget ? await isExtensionNode() : false;
          const question = readQuestion(params);
          if (question) {
            const scope = readScope(params);
            return await executeRead({
              question,
              targetId: readStringParam(params, "targetId"),
              ...scope,
              selector: toExtension ? normalizeSidekickSnapshotSelector(scope.selector, scope.frame) : scope.selector,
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
            isExtensionNode: toExtension,
          });
        }
        case "screenshot": {
          const targetId = readStringParam(params, "targetId");
          const fullPage = Boolean(params.fullPage);
          const { ref, element, frame, note: targetNote } = readScreenshotTarget(params);
          if (frame && nodeTarget && (await isExtensionNode())) {
            throw new ToolInputError(SCREENSHOT_FRAME_ON_EXTENSION_REFUSAL);
          }
          const screenshotReusesLiveRelay = Boolean(
            nodeTarget &&
            !holdToProxy &&
            !relayRefusal &&
            hasLiveRelaySnapshotRefs({
              nodeId: nodeTarget.nodeId,
              tabId: namedTabId,
              requireTabId: !ref,
              sessionKey: opts?.agentSessionKey,
            }),
          );
          const shaped = browserScreenshotBody(
            params,
            { targetId, fullPage, ref, element, ...(frame ? { frame } : {}) },
            {
              shapes:
                proxyRequest !== null &&
                !wantsRelay &&
                relay === null &&
                !screenshotReusesLiveRelay &&
                (await extensionShapesCaptures()),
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
                frame,
                type,
                profile,
              });
          const extraText = [browserScreenshotNote(result), shaped.unshaped, targetNote].filter(Boolean).join("\n\n");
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
          refusePdfTargets(params);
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
          const { ref, inputRef, element, frame } = readUploadTarget(params);
          const toExtension = nodeTarget ? await isExtensionNode() : false;
          if (frame && toExtension) {
            throw new Error(UPLOAD_FRAME_ON_EXTENSION_REFUSAL);
          }
          const resolveUploadPaths = toExtension
            ? resolveStrictExistingPathsWithinRoot
            : resolveExistingPathsWithinRoot;
          const uploadPathsResult = await resolveUploadPaths({
            rootDir: DEFAULT_UPLOAD_DIR,
            requestedPaths: paths,
            scopeLabel: `uploads directory (${DEFAULT_UPLOAD_DIR})`,
          });
          if (!uploadPathsResult.ok) {
            throw new Error(toExtension ? UPLOAD_FILE_NOT_HERE_REFUSAL : uploadPathsResult.error);
          }
          const normalizedPaths = uploadPathsResult.paths;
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
                frame,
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
              frame,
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
          const { request, note } = readActRequest(params);
          if (!request) {
            throw new Error("request required");
          }
          if (isGoalRequest(request)) {
            const acted = await executeGoalAct({
              request,
              baseUrl,
              profile,
              proxyRequest,
              locate: opts?.locate ?? null,
              maskedByExtension,
              nodeId: nodeTarget?.nodeId,
              isUnknownCommand: (error) => readNodeErrorCode(error) === SIDEKICK_UNKNOWN_COMMAND,
            });
            return withActNote(acted, note);
          }
          if (isLocateRequest(request)) {
            const acted = await executeLocateAct({
              request,
              baseUrl,
              profile,
              proxyRequest,
              locate: opts?.locate ?? null,
              nodeId: nodeTarget?.nodeId,
              isUnknownCommand: (error) => readNodeErrorCode(error) === SIDEKICK_UNKNOWN_COMMAND,
              secretProbe,
            });
            return withActNote(acted, note);
          }
          const expect = readExpectation(request);
          if (expect) {
            const acted = await executeExpectedAct({
              request,
              expect,
              baseUrl,
              profile,
              proxyRequest,
              locate: opts?.locate ?? null,
              secretProbe,
            });
            return withActNote(acted, note);
          }
          const acted = await executeActAction({
            request,
            baseUrl,
            profile,
            proxyRequest,
          });
          return withActNote(acted, note);
        }
        default:
          throw new Error(`Unknown action: ${action}`);
      }
    },
  };
  const execute = tool.execute;
  tool.execute = async (...args) =>
    await withAgentBrowserExecution(opts?.agentSessionKey, async () => {
      const where: RanIn = { label: null, personal: false };
      const result = await ranInStore.run(where, async () => await execute(...args));
      return sayWhichBrowser(result, where);
    });
  return tool;
}
